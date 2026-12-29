// What happens when a lock is busy, for everything that can need one, and the locks of merges.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic, sleep } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";

/** A server on which the task HOLDER has the lock deploy until the file `go` is there. */
async function held(script = () => anthropic({ text: "ok" }), project = {}) {
  const s = await setup((body) => {
    if (!told(body).includes("HOLDER")) return script(body);
    return [use("lock_acquire", { name: "deploy" }), use("shell", { script: "while ! test -e go; do sleep 0.05; done" })][answers(body)] ?? anthropic({ text: "end" });
  }, project);
  const locks = () => s.get("/api/locks");
  const hold = async () => { const id = await s.task("HOLDER"); await wait("the lock", async () => (await locks()).some((u) => u.task === id)); return id; };
  const free = async () => { writeFileSync(s.file("go"), ""); await wait("the lock to be free", async () => !(await locks()).some((u) => u.title === "HOLDER")); };
  const tasks = async (origin) => (await s.get("/api/chats")).filter((t) => t.origin.startsWith(origin));
  const news = async (kind) => (await s.get("/api/notifications")).history.filter((n) => n.kind === kind);
  const at = async () => (await s.get("/api/automation")).find((p) => p.id === "p");
  const ok = async (to, body) => { const r = await s.post(to, body); assert.ok(r.status < 300, `${to}: ${r.error}`); return r; };
  const runs = async (name, kind = "trigger") => Object.values(await s.post("/api/automation/runs", { project: "p", kind, name })).filter((x) => x?.output !== undefined);
  const trigger = (name, def) => ok("/api/triggers", { project: "p", name, def: { every: "1h", title: "T", prompt: "FROM-TRIGGER", locks: ["deploy"], ...def } });
  return { ...s, locks, hold, free, tasks, news, at, ok, runs, trigger };
}

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();

test("a busy lock", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a task waits, isn't started, or fails; by what was asked for, its template, or the project", async () => {
      const s = await held((body) => {
        if (!told(body).includes("PARENT")) return anthropic({ text: "ok" });
        return [use("task_spawn", { prompt: "x", locks: ["deploy"], on_busy: "skip" }), use("task_spawn", { prompt: "x", locks: ["deploy"], on_busy: "fail" })][answers(body)] ?? anthropic({ text: "end" });
      });
      const holder = await s.hold(), before = (await s.get("/api/chats")).length;
      const start = (more) => s.post("/api/chats", { project: "p", prompt: "go", locks: ["deploy"], ...more });
      const skipped = await start({ on_busy: "skip" });
      assert.equal(skipped.status, 400);
      assert.match(skipped.error, new RegExp(`^skipped: it needs a lock that is busy: deploy, held by "HOLDER" \\(${holder}\\)`));
      assert.equal((await s.get("/api/chats")).length, before, "nothing is left of it");
      const failed = await start({ on_busy: "fail" });
      const t1 = await s.get(`/api/chats/${failed.id}/events/0`);
      assert.equal(t1.task.state, "failed");
      assert.match(t1.events.at(-1).text, /busy: deploy, held by "HOLDER"/);
      assert.ok((await s.news("failed")).some((n) => n.task === failed.id));
      assert.match((await start({ on_busy: "maybe" })).error, /wait, skip or fail/);
      // The template and the project's rule say what isn't said.
      await s.ok("/api/templates/save", { id: 0, project: "", name: "dep", text: "---\nlocks: [deploy]\non_busy: skip\n---\nDeploy it" });
      assert.match((await s.post("/api/chats", { project: "p", template: "dep" })).error, /^skipped:/);
      const [project] = await s.get("/api/projects");
      const rules = (locking) => s.post("/api/projects", { ...project, locking });
      assert.match((await rules({ on_busy: { person: "no" } })).error, /wait, skip or fail/);
      assert.match((await rules({ known: [{ name: "two words" }] })).error, /is not a lock/);
      assert.equal((await rules({ on_busy: { person: "fail" } })).status, 200);
      assert.equal((await s.state((await start({})).id)).state, "failed");
      const queued = (await start({ on_busy: "wait" })).id;
      await s.ends(queued, "queued");
      // A task is told at once, and no message follows.
      const parent = await s.task("PARENT");
      await s.ends(parent);
      const [one, two] = await s.results(parent);
      assert.match(one, /skipped: it needs a lock/);
      assert.match(two, /ended before it began.*busy: deploy/);
      assert.equal((await s.get(`/api/chats/${parent}/events/0`)).events.filter((e) => e.kind === "user").length, 1);
      // Started after all, a failed one waits like any other.
      await s.post(`/api/chats/${failed.id}/retry`);
      await s.ends(failed.id, "queued");
      await s.free();
      for (const id of [queued, failed.id]) await s.ends(id);
      assert.ok((await s.get(`/api/chats/${failed.id}/events/0`)).events.some((e) => e.kind === "user" && e.text === "go"), "its prompt was kept");
    }),

    t.test("skip and fail take the lock at once, so two that start together don't both get it", async () => {
      const s = await held((body) => (answers(body) ? anthropic({ text: "end" }) : use("shell", { script: "while ! test -e go; do sleep 0.05; done" })));
      const start = () => s.post("/api/chats", { project: "p", prompt: "go", locks: ["deploy"], on_busy: "skip" });
      const all = await Promise.all([start(), start(), start()]);
      assert.deepEqual(all.map((r) => r.status).sort(), [201, 400, 400]);
      writeFileSync(s.file("go"), "");
    }),

    t.test("cron entries", async () => {
      const s = await held();
      await s.hold();
      const add = async (more) => (await s.ok("/api/crons", { project: "p", id: "", def: { expr: "0 3 * * *", title: "N", prompt: "x", locks: ["deploy"], ...more } })).id;
      assert.match((await s.post("/api/crons", { project: "p", def: { expr: "0 3 * * *", title: "N", prompt: "x", locks: ["a b"] } })).error, /is not a lock/);
      const [skip, fail, waits] = [await add({}), await add({ on_busy: "fail" }), await add({ on_busy: "wait" })];
      s.db("UPDATE crons SET next_run = 1");
      const of = async (id) => (await s.tasks(`cron:${id}`))[0];
      await wait("all three", async () => (await of(fail)) && (await of(waits)) && (await s.at()).crons.find((c) => c.id === skip).problem);
      assert.match((await s.at()).crons.find((c) => c.id === skip).problem, /was skipped, because it needs a lock that is busy: deploy/);
      assert.equal(await of(skip), undefined);
      assert.deepEqual(await s.news("cron"), []);
      assert.equal((await of(fail)).state, "failed");
      await s.ends((await of(waits)).id, "queued");
      await s.free();
      await s.ends((await of(waits)).id);
    }),

    t.test("a trigger's script holds its locks while it runs, and its tasks after it", async () => {
      const s = await held();
      const run = (name) => s.ok("/api/triggers/action", { project: "p", name, action: "run" });
      await s.trigger("own", { script: "touch running; while ! test -e done; do sleep 0.05; done; echo '{\"key\":\"1\"}'" });
      await wait("the script", () => existsSync(s.file("running")));
      const [use1] = await s.locks();
      assert.deepEqual([use1.name, use1.task, use1.title, use1.waits], ["deploy", "", "the trigger own in p", false]);
      const queued = await s.task("LATER", { locks: ["deploy"] });
      await s.ends(queued, "queued");
      assert.match((await s.state(queued)).why, /deploy, held by the trigger own in p/);
      // The one of its own event comes to skip or not by who is first, but never because of its own script.
      await s.post(`/api/chats/${queued}/cancel`);
      writeFileSync(s.file("done"), "");
      const [made] = await wait("its task", async () => { const r = await s.tasks("trigger:p/own"); return r.length && r; });
      await s.ends(made.id);
      await wait("no lock to be left", async () => (await s.locks()).length === 0);

      await s.hold();
      const next = (name) => s.db("SELECT * FROM triggers WHERE name = ?", name)[0];
      await s.trigger("skips", { script: "touch skipped-ran" });
      const [skipped] = await wait("the skip", async () => { const r = await s.runs("skips"); return r[0]?.ended && r; });
      assert.deepEqual([skipped.error, existsSync(s.file("skipped-ran"))], ["", false]);
      assert.match(skipped.output, /Skipped, because it needs a lock that is busy: deploy, held by "HOLDER"/);
      assert.ok(next("skips").next_run > Date.now() + 3000000 && next("skips").failures === 0);
      await s.trigger("fails", { script: "true", on_busy: "fail" });
      await wait("the failure", () => next("fails").failures === 1);
      assert.match(next("fails").problem, /busy: deploy/);
      assert.match((await s.news("trigger"))[0].title, /the trigger fails in p did not run/);
      await s.trigger("waits", { script: "echo waited", on_busy: "wait" });
      await wait("the wait", async () => (await s.locks()).some((u) => u.waits && u.title === "the trigger waits in p"));
      assert.equal((await s.runs("waits"))[0].waits, "deploy");
      // Switched off, it no longer waits.
      await s.ok("/api/triggers/action", { project: "p", name: "waits", action: "off" });
      assert.deepEqual(await s.runs("waits"), []);
      await s.ok("/api/triggers/action", { project: "p", name: "waits", action: "on" });
      await wait("it to wait again", async () => (await s.runs("waits"))[0]?.waits);
      await s.free();
      await wait("it to run", async () => /waited/.test((await s.runs("waits"))[0].output));
      await run("skips");
      await wait("the other to run", () => existsSync(s.file("skipped-ran")));
    }),

    t.test("a webhook waits for ten minutes; an event whose task is skipped may come again", async () => {
      const s = await held();
      await s.hold();
      await s.trigger("hook", { mode: "webhook", every: "", script: "touch hooked", on_busy: "wait" });
      const { secret } = await s.post("/api/triggers/action", { project: "p", name: "hook", action: "secret" });
      await fetch(`${s.base}/hook/p/hook`, { method: "POST", headers: { authorization: `Bearer ${secret}` }, body: "{}" });
      await wait("it to wait", async () => (await s.runs("hook"))[0]?.waits === "deploy");
      s.db("UPDATE automation_runs SET waits_since = ? WHERE name = 'hook'", Date.now() - 601000);
      await wait("it to give up", async () => /waited 10 minutes, but .* deploy/.test((await s.runs("hook"))[0].error));
      assert.equal(existsSync(s.file("hooked")), false);
      // Without a script nothing is guarded but the task.
      await s.trigger("plain", { mode: "webhook", every: "", script: "" });
      const plain = (await s.post("/api/triggers/action", { project: "p", name: "plain", action: "secret" })).secret;
      const call = () => fetch(`${s.base}/hook/p/plain`, { method: "POST", headers: { authorization: `Bearer ${plain}`, "x-request-id": "r1" }, body: "{}" });
      await call();
      const [first] = await wait("the call", async () => { const r = await s.runs("plain"); return r[0]?.ended && r; });
      assert.match(first.output, /r1: skipped: it needs a lock.*it may come again/);
      assert.equal(first.error, "");
      await s.free();
      await call();
      await wait("the second call", async () => /r1: started task/.test((await s.runs("plain"))[0].output));
    }),

    t.test("a lock is freed when the process that holds it dies, and when its trigger is removed", async () => {
      const s = await held();
      await s.trigger("dies", { script: "touch one; sleep 60" });
      await wait("the script", () => existsSync(s.file("one")));
      const run = path.join(s.root, "state/run"), group = (what) => Number(readFileSync(path.join(run, readdirSync(run).find((f) => f.startsWith("u") && f.endsWith(what))), "utf8"));
      process.kill(-group(".pid"), "SIGKILL");
      s.db("UPDATE automation_runs SET started = 1 WHERE ended = 0");
      await wait("the lock to be free", async () => (await s.locks()).length === 0);
      await s.trigger("goes", { script: "touch two; sleep 60" });
      await wait("the script", () => existsSync(s.file("two")));
      const child = group(".child");
      await s.ok("/api/triggers/action", { project: "p", name: "goes", action: "remove" });
      // Killed already, but somebody has to collect it.
      await wait("its script to be gone", () => { try { process.kill(-child, 0); return false; } catch { return true; } });
      await wait("the lock to be free", async () => (await s.locks()).length === 0);
      // The user can take one from a script, too.
      await s.trigger("broken", { script: "touch three; sleep 60" });
      await wait("the script", () => existsSync(s.file("three")));
      await s.ok("/api/locks/release", { project: "p", name: "deploy" });
      assert.deepEqual(await s.locks(), []);
    }),

    t.test("a round of git sync", async () => {
      const s = await held();
      git(s.root, "init", "-q", "--bare", "-b", "main", "remote.git");
      git(s.workspace, "init", "-q", "-b", "main");
      mkdirSync(s.file(".agents"));
      writeFileSync(s.file(".agents/sync.md"), "---\nlocks: deploy\n---\n");
      writeFileSync(s.file(".gitignore"), "go\n");
      git(s.workspace, "add", ".");
      git(s.workspace, "commit", "-q", "-m", "one");
      git(s.workspace, "remote", "add", "origin", path.join(s.root, "remote.git"));
      // It doesn't work in the folder, or the sync would be skipped for that.
      const holder = await s.post("/api/chats", { workspace: s.root, prompt: "ANY" });
      await s.ends(holder.id);
      // Paused first: what a finished task holds is freed at once.
      s.db("UPDATE tasks SET state = 'paused' WHERE id = ?", holder.id);
      s.db("INSERT INTO locks (project, name, holder, shared, since) VALUES ('p', 'deploy', ?, 0, 5)", holder.id);
      const sync = async () => (await s.at()).syncs[0].settings;
      const set = (more) => s.ok("/api/syncs", { project: "p", place: "", enabled: true, every: "15m", ...more });
      assert.match((await s.post("/api/syncs", { project: "p", place: "", enabled: true, on_busy: "x" })).error, /wait, skip or fail/);
      await set({});
      const skipped = await wait("the skip", async () => { const x = await sync(); return x.status === "skipped" && x; });
      assert.match(skipped.message, /it needs a lock that is busy: deploy/);
      await set({ on_busy: "fail" });
      await s.ok("/api/syncs/run", { project: "p", place: "" });
      await wait("the failure", async () => (await sync()).status === "error");
      assert.equal((await s.news("sync")).length, 1);
      await set({ on_busy: "wait" });
      await s.ok("/api/syncs/run", { project: "p", place: "" });
      await wait("the wait", async () => (await sync()).status === "waiting");
      assert.ok((await s.locks()).some((u) => u.waits && u.title === "the sync of the folder in p"));
      // Switched off, nothing waits any more, and it doesn't say so either.
      await set({ on_busy: "wait", enabled: false });
      assert.deepEqual([(await sync()).status, (await s.locks()).some((u) => u.waits)], ["", false]);
      await set({ on_busy: "wait" });
      await s.ok("/api/syncs/run", { project: "p", place: "" }).catch(() => {});
      await wait("the wait", async () => (await sync()).status === "waiting");
      await s.ok("/api/locks/release", { project: "p", name: "deploy" });
      const done = await wait("the round", async () => { const x = await sync(); return x.status === "ok" && x; });
      assert.match(done.message, /Pushed main/);
      await wait("no lock to be left", async () => (await s.locks()).length === 0);
    }),
  ]);
});

test("locks of merges", { concurrency: true }, async (t) => {
  async function repo(locking, script) {
    const s = await held(script, { merge: "auto", locking });
    git(s.workspace, "init", "-q", "-b", "main");
    writeFileSync(s.file(".gitignore"), "go\n");
    git(s.workspace, "add", ".");
    git(s.workspace, "commit", "-q", "-m", "one");
    git(s.workspace, "config", "user.name", "t");
    git(s.workspace, "config", "user.email", "t@t");
    return s;
  }
  const merges = (body) => (told(body).includes("MERGE") ? [use("worktree_start", {}), use("shell", { script: "echo x > new && git add new && git commit -q -m new" }), use("worktree_merge", { message: "new" })][answers(body)] ?? anthropic({ text: "end" }) : anthropic({ text: "ok" }));

  await Promise.all([
    t.test("a task's merge waits for them, holds them, and lets go", async () => {
      const s = await repo({ merge_locks: ["deploy"] }, merges);
      await s.hold();
      const id = await s.task("MERGE");
      await wait("it to wait", async () => (await s.locks()).some((u) => u.waits && u.task === id));
      assert.equal(existsSync(s.file("new")), false);
      // Seen from inside: while git merges, the lock is the task's.
      writeFileSync(s.file(".git/hooks/post-merge"), `#!/bin/sh\ntouch merging; while ! test -e seen; do sleep 0.05; done\n`, { mode: 0o755 });
      await s.free();
      await wait("the merge", () => existsSync(s.file("merging")));
      assert.deepEqual((await s.locks()).map((u) => [u.name, u.task]), [["deploy", id]]);
      writeFileSync(s.file("seen"), "");
      await s.ends(id);
      assert.match((await s.results(id)).at(-1), /Merged into main/);
      assert.deepEqual(await s.locks(), []);
    }),

    t.test("or doesn't merge, if the project says so", async () => {
      const s = await repo({ merge_locks: ["deploy"], merge_on_busy: "fail" }, merges);
      await s.hold();
      const id = await s.task("MERGE");
      await s.ends(id, "done");
      assert.match((await s.results(id))[2], /not merged, because merging here needs a lock\. It is busy: deploy, held by "HOLDER"/);
      assert.equal(existsSync(s.file("new")), false);
      await s.free();
    }),

    t.test("a persistent worktree is merged by itself once the lock is free, and the server goes on meanwhile", async () => {
      const s = await repo({ merge_locks: ["deploy"] });
      const act = (what, more) => s.post(`/api/worktrees${what}`, { project: "p", ...more });
      const change = (name) => { const [w] = s.db("SELECT path FROM worktrees WHERE name = 'side'"); writeFileSync(path.join(w.path, name), "x"); git(w.path, "add", name); git(w.path, "commit", "-q", "-m", name); };
      assert.equal((await act("/add", { name: "side" })).status, 200);
      assert.match((await act("/merge", { name: "side" })).error, /nothing to merge/);
      change("a");
      const free = await act("/merge", { name: "side" });
      assert.match(free.commit, /^[0-9a-f]{7,}$/);
      assert.deepEqual([free.waits, await s.locks()], ["", []]);
      await s.hold();
      change("b");
      const waits = await act("/merge", { name: "side" });
      assert.deepEqual([waits.status, waits.commit], [200, ""]);
      assert.match(waits.waits, /it needs a lock: deploy, held by "HOLDER"/);
      assert.match((await act("/merge", { name: "side" })).error, /waits for a lock/);
      assert.match((await act("")).worktrees[0].merge, /once the lock is free: deploy/);
      await sleep(700);
      assert.equal(existsSync(s.file("b")), false);
      await s.free();
      await wait("the merge", () => existsSync(s.file("b")));
      await wait("the lock to be free", async () => (await s.locks()).length === 0);
      // One that fails after a wait is told, because nobody is looking any more.
      const again = await s.task("AGAIN");
      await s.ends(again);
      s.db("UPDATE tasks SET state = 'paused' WHERE id = ?", again);
      s.db("INSERT INTO locks (project, name, holder, shared, since) VALUES ('p', 'deploy', ?, 0, 5)", again);
      change("c");
      assert.match((await act("/merge", { name: "side" })).waits, /AGAIN/);
      const [w] = s.db("SELECT path FROM worktrees WHERE name = 'side'");
      writeFileSync(path.join(w.path, "junk"), "x");
      await s.ok("/api/locks/release", { project: "p", name: "deploy" });
      assert.match((await wait("the news", async () => (await s.news("merge"))[0])).body, /uncommitted changes/);
      assert.match((await act("")).worktrees[0].merge, /the last merge failed/);
      // And if the project doesn't want to wait, it is refused at once.
      const [project] = await s.get("/api/projects");
      await s.ok("/api/projects", { ...project, locking: { merge_locks: ["deploy"], merge_on_busy: "fail" } });
      git(w.path, "clean", "-fq");
      s.db("INSERT INTO locks (project, name, holder, shared, since) VALUES ('p', 'deploy', ?, 0, 5)", again);
      assert.match((await act("/merge", { name: "side" })).error, /not merged, because merging here needs a lock that is busy: deploy/);
    }),
  ]);
});

test("tasks are told which locks the project knows", async () => {
  const s = await setup(undefined, { locking: { known: [{ name: "deploy", about: "the live site" }, { name: "global:staging" }] } });
  const id = await s.task("hello");
  await s.ends(id);
  assert.match(JSON.stringify(s.requests[0].body.messages), /Locks of this project[^]*- deploy: the live site[^]*- global:staging/);
});
