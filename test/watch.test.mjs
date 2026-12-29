// Triggers that watch, and moving triggers and services between pleico and the repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic, cleanups, sleep } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";

const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
/** Prints each line that is appended to the file `feed`. */
const WATCH = `echo "$$ $PPID" > pids; touch feed; exec ${process.execPath} -e 'const fs = require("fs"); let at = 0; setInterval(() => { const t = fs.readFileSync("feed", "utf8"); if (t.length > at) { process.stdout.write(t.slice(at)); at = t.length; } }, 20)'`;

async function site(script, project) {
  const s = await setup(script, project);
  const one = (name) => s.db("SELECT * FROM triggers WHERE name = ?", name)[0];
  const save = (name, def) => s.post("/api/triggers", { project: "p", name, def: { mode: "watch", title: "T {{key}}", prompt: "look", ...def } });
  const act = (action, name = "w", more = {}) => s.post("/api/triggers/action", { project: "p", name, action, ...more });
  const runs = async (name = "w") => Object.values(await s.post("/api/automation/runs", { project: "p", kind: "trigger", name })).filter((x) => x?.output !== undefined);
  const tasks = async (name = "w") => (await s.get("/api/chats")).filter((t) => t.origin === `trigger:p/${name}`);
  const feed = (text) => writeFileSync(s.file("feed"), text, { flag: "a" });
  const pids = () => s.read("pids").trim().split(" ");
  const up = async (not) => { await wait("the script", () => s.read("pids").trim() && existsSync(s.file("feed")) && pids()[0] !== not); return pids(); };
  return { ...s, one, save, act, runs, tasks, feed, pids, up };
}

test("a trigger that watches", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("delivers each line as it comes, and ends when it is changed, switched off or removed", async () => {
      const s = await site();
      await s.post("/api/secrets", { project: "p", name: "TOKEN", value: "hush-4711" });
      assert.equal((await s.save("w", { script: `echo "log $TOKEN" >&2; ${WATCH}`, overlap: "parallel" })).status, 200);
      const [first] = await s.up();
      s.feed('starting\n{"key":"a","vars":{}}\n{"key":"b"');
      await wait("the first task", async () => (await s.tasks()).length === 1);
      const [a] = await s.tasks();
      assert.equal(a.title, "T a");
      s.feed(',"message":"hush-4711"}\n{"key":"a"}\n{broken\n');
      await wait("the second", async () => (await s.tasks()).length === 2);
      const [b] = await s.tasks();
      await s.ends(b.id);
      assert.ok((await s.get(`/api/chats/${b.id}/events/0`)).events.some((e) => e.by === "trigger:p/w" && e.text.includes("***") && !e.text.includes("hush")));
      // What it prints can be read while it runs. A bad line is told, and is no reason to end.
      const [run] = await wait("its log", async () => { const r = await s.runs(); return /a: seen before/.test(r[0].output) && /not an event/.test(r[0].output) && r; });
      assert.match(run.output, /log \*\*\*[^]*starting\n[^]*a: started task/);
      assert.equal(run.ended, 0);
      assert.match(s.one("w").problem, /not an event/);
      assert.deepEqual([s.one("w").failures, alive(first), s.pids()[0]], [0, true, first]);
      assert.match((await s.act("run")).error, /running already/);

      await s.save("w", { script: WATCH, title: "Other {{key}}" });
      await wait("the old one to end", () => !alive(first));
      const [second] = await s.up(first);
      s.feed('{"key":"c"}\n');
      await wait("the changed trigger's task", async () => (await s.tasks()).some((t) => t.title === "Other c"));
      await s.act("off");
      await wait("it to end", () => !alive(second));
      await sleep(700);
      assert.equal(s.pids()[0], second, "and it isn't started again");
      assert.match((await s.runs())[0].output, /changed, switched off or removed/);
      await s.act("on");
      const [third] = await s.up(second);
      await s.act("remove");
      await wait("it to end", () => !alive(third));
      assert.deepEqual(await s.runs(), []);
      await wait("nothing to be left", () => !readdirSync(path.join(s.root, "state/run")).some((f) => f.startsWith("u")));
    }),

    t.test("outlives the server, but not whoever looks after it", async () => {
      const s = await site();
      await s.save("w", { script: WATCH });
      const [pid, keeper] = await s.up();
      const env = { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: path.join(s.root, "state"), PLEICO_SHARE: path.resolve(import.meta.dirname, ".."), PLEICO_PORT: new URL(s.base).port };
      s.child.kill("SIGKILL");
      await new Promise((r) => (s.child.exitCode ?? s.child.signalCode) === null ? s.child.once("exit", r) : r());
      s.feed('{"key":"while-away"}\n');
      const again = spawn(process.env.PLEICO_BIN, ["serve"], { env, stdio: "ignore" });
      cleanups.push(() => again.kill("SIGKILL"));
      await wait("the server", () => fetch(`${s.base}/healthz`).then((r) => r.ok, () => false));
      await wait("the event", async () => (await s.tasks()).length === 1);
      await sleep(600);
      assert.deepEqual([s.pids()[0], alive(pid), (await s.runs()).length], [pid, true, 1]);
      process.kill(Number(keeper), "SIGKILL");
      await wait("the script to be ended", () => !alive(pid));
      s.db("UPDATE automation_runs SET started = 1 WHERE ended = 0");
      await wait("the note", () => /ended unexpectedly/.test(s.one("w").problem));
      s.db("UPDATE triggers SET next_run = 1");
      const [next] = await s.up(pid);
      // A project takes its scripts along.
      await s.post("/api/projects/remove", { id: "p" });
      await wait("it to end", () => !alive(next));
    }),

    t.test("starts again after pauses that grow, and is repaired when it keeps failing", async () => {
      const s = await site();
      await s.save("w", { script: "(sleep 60) & echo $! > left; echo '{\"key\":\"x\"}'; printf '{\"key\":\"last\"}'; exit 0", every: "10s", overlap: "parallel" });
      for (let n = 1; n <= 3; n++) {
        const now = await wait(`end ${n}`, () => { const t = s.one("w"); return t.ends === n && t; });
        assert.ok(Math.abs(now.next_run - now.last_run - 10000 * 2 ** (n - 1)) < 50, `${now.next_run - now.last_run}`);
        assert.equal(now.failures, 0);
        await wait("what it left in the background to be ended", () => !alive(s.read("left").trim()));
        s.db("UPDATE triggers SET next_run = 1");
      }
      // The last line counts, also without a line break.
      assert.deepEqual((await s.tasks()).map((t) => t.title).sort(), ["T last", "T x"]);
      await s.save("w", { script: "echo oops >&2; exit 3" });
      await wait("the failure", () => s.one("w").failures === 1);
      assert.deepEqual([s.one("w").problem, JSON.parse(s.one("w").def).every], ["exit status 3", "5s"]);
      s.db("UPDATE triggers SET failures = 4, ends = 20, next_run = 1");
      const failed = await wait("the fifth", () => { const t = s.one("w"); return t.failures === 5 && t.repair && t; });
      assert.equal(failed.next_run - failed.last_run, 3600000);
      const first = await wait("its message", async () => (await s.get(`/api/chats/${failed.repair}/events/0`)).events.find((e) => e.kind === "user"));
      assert.match(first.text, /failed 5 times in a row[^]*oops/);
      await s.save("w", { script: "head -c 1100000 /dev/zero; sleep 60" });
      await wait("the endless line", () => /line longer than 1 MB/.test(s.one("w").problem));
    }),

    t.test("takes no place away from others, holds no lock, and needs to be allowed", async () => {
      const s = await site((body) => (answers(body) || !told(body).includes("ADD") ? anthropic({ text: "ok" }) : use("trigger_add", { name: "w", mode: "watch", script: "touch mine-ran; sleep 60", title: "T", prompt: "P" })));
      for (let i = 0; i < 9; i++) await s.save(`w${i}`, { script: `touch ran-${i}; exec sleep 60`, locks: ["deploy"] });
      await wait("all nine", () => [...Array(9).keys()].every((i) => existsSync(s.file(`ran-${i}`))));
      assert.deepEqual(await s.get("/api/locks"), []);
      await s.save("poll", { mode: "poll", every: "1h", script: "echo polled" });
      await wait("the poll", async () => /polled/.test((await s.runs("poll"))[0]?.output));
      await s.ends(await s.task("ADD"));
      const mine = await wait("the task's", () => s.one("w"));
      assert.equal(mine.waits, 1);
      await sleep(700);
      assert.equal(existsSync(s.file("mine-ran")), false);
      const { triggers } = (await s.get("/api/automation"))[0];
      await s.act("allow", "w", { hash: triggers.find((t) => t.name === "w").hash });
      await wait("it to run", () => existsSync(s.file("mine-ran")));
    }),
  ]);
});

test("moving", { concurrency: true }, async (t) => {
  const PROMPT = "  Look at {{vars.url}}\n---\n\"quoted\" ünd ${so} \\n on\n\n", TITLE = "it's: \"{{key}}\" # 1";
  await Promise.all([
    t.test("a trigger there and back, with its approval, its secret and what it has seen", async () => {
      const s = await site();
      const def = { mode: "webhook", script: "cat > /dev/null; echo '{\"key\":\"1\"}'", title: TITLE, prompt: PROMPT, skills: [], budget: { tokens: 5, cost: 0.1, minutes: 0 }, locks: ["db:shared"], on_busy: "wait" };
      await s.save("hook", def);
      const before = s.one("hook"), dir = s.file(".agents/triggers/hook");
      const call = () => fetch(`${s.base}/hook/p/hook`, { method: "POST", headers: { authorization: `Bearer ${before.secret}` }, body: "{}" });
      assert.equal((await call()).status, 202);
      await wait("the run", async () => /1: started/.test((await s.runs("hook"))[0]?.output));
      // Neither a file that is there nor a link is written over, and nothing half done is left.
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "notes.txt"), "mine");
      writeFileSync(path.join(dir, "TRIGGER.md.bak"), "mine");
      symlinkSync("/nowhere", path.join(dir, "run"));
      assert.match((await s.act("repo", "hook")).error, /there is .*run already, which is not overwritten/);
      rmSync(path.join(dir, "run"));
      assert.deepEqual([readdirSync(dir).sort(), s.one("hook").source], [["TRIGGER.md.bak", "notes.txt"], "db"]);
      assert.equal((await s.act("repo", "hook")).status, 200);
      assert.deepEqual(readdirSync(dir).sort(), ["TRIGGER.md", "TRIGGER.md.bak", "notes.txt", "run"]);
      assert.equal(readFileSync(path.join(dir, "run"), "utf8"), def.script);
      await sleep(1100);
      const there = s.one("hook");
      assert.deepEqual([there.source, there.waits, there.def, there.secret, there.approved], ["repo", 0, before.def, before.secret, before.approved]);
      assert.deepEqual((await s.get("/api/automation"))[0].problems, []);
      assert.equal((await call()).status, 202);
      await wait("the second run", async () => /1: seen before/.test((await s.runs("hook"))[0]?.output));
      assert.match((await s.act("repo", "hook")).error, /in the repository already/);

      assert.equal((await s.act("db", "hook")).status, 200);
      assert.deepEqual(readdirSync(dir).sort(), ["TRIGGER.md.bak", "notes.txt"], "only its own files go");
      await sleep(1100);
      const back = s.one("hook");
      assert.deepEqual([back.source, back.made_by, back.waits, back.def, back.secret], ["db", "", 0, before.def, before.secret]);
      assert.equal((await call()).status, 202);
      rmSync(path.join(dir, "notes.txt")); rmSync(path.join(dir, "TRIGGER.md.bak"));
      await s.act("repo", "hook"); await s.act("db", "hook");
      assert.ok(!existsSync(dir), "a folder with nothing else in it goes, too");
      assert.match((await s.act("db", "hook")).error, /keeps hook already/);
    }),

    t.test("nothing outside of the project is touched", async () => {
      const s = await site();
      const outside = path.join(s.root, "outside");
      mkdirSync(path.join(outside, "theirs"), { recursive: true });
      mkdirSync(s.file(".agents"));
      symlinkSync(outside, s.file(".agents/triggers"));
      await s.save("t", { mode: "poll", every: "1h", script: "true" });
      assert.match((await s.act("repo", "t")).error, /is a link, or in one/);
      assert.deepEqual(readdirSync(outside), ["theirs"]);
      writeFileSync(path.join(outside, "theirs/TRIGGER.md"), "---\nevery: 1h\ntitle: T\n---\nDo");
      writeFileSync(path.join(outside, "theirs/run"), "true");
      await wait("the linked one", () => s.one("theirs"));
      assert.match((await s.act("db", "theirs")).error, /is a link, or in one/);
      assert.ok(existsSync(path.join(outside, "theirs/run")) && s.one("theirs").source === "repo");
    }),

    t.test("one that runs goes on: a service and a watching script", async () => {
      const s = await site();
      await s.save("w", { script: WATCH });
      const [pid] = await s.up();
      const health = "test -e feed # \"it's\"";
      await s.post("/api/services", { project: "p", service: { name: "web", script: "echo $$ > web-pid; exec sleep 60", health, notes: " Mind\n---\nthe gap ", description: "a: b", interval: 1, stop_timeout: 3 } });
      const up = await s.reach("web", "up"), web = s.read("web-pid").trim();
      const dir = s.file(".agents/services/web");
      for (const [to, source] of [["repo", "repo"], ["db", "db"]]) {
        assert.equal((await s.act(to)).status, 200);
        const r = await s.post("/api/services/action", { project: "p", name: "web", action: to });
        assert.equal(r.status, 200, r.error);
        assert.equal(existsSync(path.join(dir, "SERVICE.md")), to === "repo");
        await sleep(1200);
        const now = await s.service("web");
        assert.deepEqual([now.source, now.status, now.digest, now.approved, now.notes, now.health, now.interval, now.run], [source, "up", up.digest, up.digest, " Mind\n---\nthe gap ", health, 1, up.run]);
        assert.deepEqual([s.read("web-pid").trim(), alive(web), s.pids()[0], alive(pid), s.one("w").source], [web, true, pid, true, source]);
      }
      assert.ok(!existsSync(dir));
      assert.deepEqual((await s.list()).problems, []);
      await s.post("/api/services/action", { project: "p", name: "web", action: "remove" });
    }),

    t.test("a task's move needs approval, and what wasn't allowed still isn't", async () => {
      const calls = [use("trigger_add", { name: "mine", every: "1h", script: "touch ran", title: "T", prompt: "P" }), use("trigger_move", { name: "mine", to: "repo" }), use("service_add", { name: "srv", script: "touch ran; sleep 60" }), use("service_move", { name: "srv", to: "repo" }), use("service_move", { name: "srv", to: "db" }), use("trigger_move", { name: "mine", to: "elsewhere" })];
      const s = await site((body) => calls[answers(body)] ?? anthropic({ text: "end" }));
      const id = await s.task("go");
      await s.ends(id);
      const results = await s.results(id);
      assert.match(results[1], /in \.agents\/triggers\/mine/);
      assert.match(results[4], /pleico keeps it now/);
      assert.match(results[5], /moves to repo or to db/);
      const { events } = await s.get(`/api/chats/${id}/events/0`);
      assert.equal(events.filter((e) => e.kind === "approval" && /_move$/.test(e.name)).length, 4);
      const srv = await s.reach("srv", "approval");
      assert.deepEqual([srv.source, srv.made_by, srv.status], ["db", `task:${id}`, "approval"]);
      assert.deepEqual([s.one("mine").source, s.one("mine").waits], ["repo", 1]);
      await sleep(600);
      assert.equal(existsSync(s.file("ran")), false);
    }),
  ]);
});
