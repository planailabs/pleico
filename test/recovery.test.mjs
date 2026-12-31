// What happens to a task's calls and commands when its turn, their runners, or all of pleico dies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sdkClient } from "../claude-service/fakes.mjs";
import { anthropic, bin, cleanups, fakeProvider, pleico, isReview, sleep, start, startService, verdict } from "./helpers.mjs";

const use = (name, input, id = "call-1") => anthropic({ tool: { id, name, input } });
const answers = (body) => body.messages.filter((m) => m.role === "assistant").length;

async function setup(script, review = () => verdict("allow"), service = {}, change, program) {
  const p = await fakeProvider((body, n) => (isReview(body) ? review(body) : script(body, n)));
  const env = { ANTHROPIC_BASE_URL: p.url, ...service };
  let s = await start(env, change, false, program);
  const root = s.root, state = s.state, workspace = s.workspace;
  const file = (name) => path.join(workspace, name);
  const read = (name) => { try { return readFileSync(file(name), "utf8"); } catch { return ""; } };
  const wait = async (what, f) => { for (let i = 0; i < 400; i++) { const r = await f(); if (r) return r; await sleep(50); } assert.fail(`timed out waiting for ${what}`); };
  const task = async (id) => await s.get(`/api/chats/${id}/events/0`);
  const until = (id, wanted) => wait(`${id} to be ${wanted}`, async () => { const r = await task(id); return r.task.state === wanted && r; });
  const db = (sql, ...values) => { const d = new DatabaseSync(path.join(state, "pleico.db"), { timeout: 5000 }); try { return d.prepare(sql).all(...values); } finally { d.close(); } };
  const group = (id) => { try { process.kill(-Number(readFileSync(path.join(state, "run", `${id}.pid`), "utf8")), "SIGKILL"); } catch {} };
  const jobs = (id) => db("SELECT id, background, ended FROM jobs WHERE task = ?", id);
  /** Kills the runner of a job, found by its command line. pgrep isn't everywhere, and neither is /proc. */
  const runner = (job) => {
    const pids = existsSync("/proc/self/cmdline")
      ? readdirSync("/proc").filter((d) => { try { return /^\d+$/.test(d) && readFileSync(`/proc/${d}/cmdline`, "utf8").endsWith(`\0job\0${job}\0`); } catch { return false; } })
      : execFileSync("pgrep", ["-f", `job ${job}$`], { encoding: "utf8" }).trim().split("\n");
    assert.ok(pids.length, `no runner of ${job}`);
    for (const pid of pids) try { process.kill(Number(pid), "SIGKILL"); } catch {}
  };
  const down = async () => { const gone = new Promise((r) => s.child.once("exit", r)); s.child.kill("SIGKILL"); await gone; };
  const up = async () => { s = await start({ ...env, PLEICO_DATA: state }); };
  const go = async () => (await s.post("/api/chats", { workspace, prompt: "go" })).id;
  return { p, root, state, wait, task, until, db, group, jobs, runner, down, up, go, file, read, post: (...a) => s.post(...a) };
}
const results = (r) => r.events.filter((e) => e.kind === "tool_result");

test("a task goes on where its turn died", { concurrency: true }, async (t) => {
  await Promise.all([
    // As with `blood run`, which deletes the program it has made when it ends. Only Linux still knows what was in it.
    t.test("commands start although the program's file is gone since a restart", { skip: !existsSync("/proc/self/exe") }, async () => {
      const program = `${bin}-gone-${process.pid}`;
      copyFileSync(bin, program); cleanups.push(() => rmSync(program, { force: true }));
      const steps = [use("shell", { script: "touch begun; while ! test -e go; do sleep 0.05; done" }), use("shell", { script: "echo STILL-HERE" }, "call-2"), use("job_start", { name: "alive", script: "echo hi > alive" }, "call-3"), use("search", { pattern: "hi" }, "call-4")];
      const s = await setup((b) => steps[answers(b)] ?? anthropic({ text: "end" }), undefined, {}, undefined, program);
      const id = await s.go();
      await s.wait("the first command", () => existsSync(s.file("begun")));
      // The turn goes on, a new server comes, and the old program is no more.
      await s.down(); rmSync(program); await s.up();
      writeFileSync(s.file("go"), "");
      await s.wait("the job", () => s.read("alive") === "hi\n");
      const r = await s.until(id, "done");
      assert.match(results(r)[1].text, /^STILL-HERE/);
      assert.doesNotMatch(JSON.stringify(r.events), /interrupted/i);
    }),

    t.test("the command it waited for isn't touched, and its result arrives", async () => {
      const s = await setup((b) => (answers(b) ? anthropic({ text: "end" }) : use("shell", { script: "echo begun >> runs; while ! test -e go; do sleep 0.05; done; echo THE-RESULT" })));
      const id = await s.go();
      await s.wait("the command", () => s.read("runs"));
      s.group(id);
      await s.wait("another turn", async () => (await s.task(id)).events.some((e) => e.name === "revived"));
      // Also without a server meanwhile.
      await s.down();
      s.group(id);
      await sleep(200);
      writeFileSync(s.file("go"), "");
      await s.wait("its end", () => s.jobs(id)[0].ended);
      await s.up();
      const r = await s.until(id, "done");
      assert.deepEqual(results(r).map((e) => [!!e.error, e.text.replace(/, [\d.]+ s\]$/, "]")]), [[false, "THE-RESULT\n\n[exit status 0]"]]);
      assert.equal(s.read("runs"), "begun\n");
      assert.deepEqual([s.jobs(id), s.db("SELECT running_call FROM tasks")[0].running_call], [[], ""]);
    }),

    t.test("after a reboot the model hears that its command was interrupted, and that a job is gone", async () => {
      const s = await setup((b) => [use("job_start", { script: "echo serving; sleep 60", name: "server" }, "a"), use("shell", { script: "echo half; echo x >> runs; sleep 60" }, "b")][answers(b)] ?? anthropic({ text: "end" }));
      const id = await s.go();
      await s.wait("the command", () => s.read("runs"));
      await s.down();
      const jobs = s.jobs(id);
      assert.equal(jobs.length, 2);
      s.group(id);
      for (const j of jobs) { s.runner(j.id); s.group(j.id); }
      // Nothing counts as just starting any more.
      s.db("UPDATE jobs SET created = created - 60000");
      await s.up();
      const r = await s.wait("the end", async () => { const r = await s.task(id); return r.task.state === "done" && r.events.some((e) => e.by?.startsWith("job:")) && r; });
      assert.match(results(r)[1].text, /^half\n\n\[Command interrupted: .*Look what it has done before you run it again\.\]$/);
      assert.equal(results(r)[1].error, true);
      const told = r.events.filter((e) => e.by?.startsWith("job:"));
      assert.equal(told.length, 1);
      assert.match(told[0].text, /^Job "server" \(\S+\): Command interrupted: [^]*serving/);
      assert.equal(s.read("runs"), "x\n");
    }),

    t.test("a call that waited for approval is asked about again, and runs once", async () => {
      const s = await setup((b) => (answers(b) ? anthropic({ text: "end" }) : use("shell", { script: "echo x >> runs" })), () => verdict("ask"));
      const id = await s.go();
      await s.until(id, "waiting");
      s.group(id);
      const requests = async () => (await s.task(id)).events.filter((e) => e.kind === "approval_request");
      await s.wait("the second request", async () => (await requests()).length === 2);
      await s.until(id, "waiting");
      // Nobody would hear an answer to the first one.
      const open = JSON.parse((await pleico(s.state, ["api", "task_get", JSON.stringify({ task: id })])).out).requests;
      assert.deepEqual(open.map((r) => r.id), [(await requests())[1].id]);
      await s.post(`/api/chats/${id}/decisions`, { id: (await requests())[1].id, decision: "allow", reason: "" });
      const r = await s.until(id, "done");
      assert.deepEqual([s.read("runs"), results(r).length, !!results(r)[0].error], ["x\n", 1, false]);
    }),

    t.test("a question still stands", async () => {
      const s = await setup((b) => (answers(b) ? anthropic({ text: "end" }) : use("ask", { question: "Red?" })));
      const id = await s.go();
      await s.until(id, "waiting");
      s.group(id);
      await s.wait("another turn", async () => (await s.task(id)).events.some((e) => e.name === "revived"));
      const asked = (await s.until(id, "waiting")).events.filter((e) => e.kind === "question");
      assert.equal(asked.length, 1);
      await s.post(`/api/chats/${id}/answer`, { id: asked[0].id, text: "yes" });
      assert.equal(results(await s.until(id, "done"))[0].text, "The user answered: yes");
    }),

    t.test("what may have had an effect isn't repeated, and a message comes after the results", async () => {
      const s = await setup((b) => (answers(b) ? anthropic({ text: "end" }) : use("write_file", { path: ".envrc", content: "x" })), () => verdict("ask"));
      const id = await s.go();
      await s.until(id, "waiting");
      await s.down();
      s.group(id);
      // As if it had died while it wrote.
      s.db("UPDATE tasks SET running_call = 'call-1' WHERE id = ?", id);
      s.db("INSERT INTO messages (id, task, text, sender, at) VALUES ('m1', ?, 'hello', '', 1)", id);
      await s.up();
      const r = await s.until(id, "done");
      assert.match(results(r)[0].text, /^Command interrupted: /);
      assert.ok(!existsSync(s.file(".envrc")));
      assert.deepEqual(r.events.filter((e) => ["tool_result", "user"].includes(e.kind)).map((e) => e.kind), ["user", "tool_result", "user"]);
    }),

    t.test("a turn that keeps dying is given up, with its command", async () => {
      const s = await setup((b) => (answers(b) ? anthropic({ text: "end" }) : use("shell", { script: "echo x >> runs; sleep 60" })));
      const id = await s.go();
      await s.wait("the command", () => s.read("runs"));
      for (let i = 1; i <= 4; i++) {
        s.group(id);
        if (i < 4) { await s.wait("another turn", async () => (await s.task(id)).events.filter((e) => e.name === "revived").length === i); await s.wait("it to work", () => s.db("SELECT active FROM tasks WHERE id = ?", id)[0].active === 1); }
      }
      const r = await s.until(id, "failed");
      assert.equal(r.events.at(-1).text, "The turn ended unexpectedly.");
      await s.wait("the command's end", () => s.jobs(id).every((j) => j.ended));
      assert.equal(s.read("runs"), "x\n");
    }),

    t.test("a Claude session gets the result that it was waiting for", async () => {
      const prompts = [];
      const query = async function* ({ prompt, options }) {
        prompts.push([options.resume, prompt]);
        yield { type: "system", subtype: "init", session_id: "s1" };
        if (prompts.length === 1) await (await sdkClient(options)).callTool({ name: "shell", arguments: { script: "echo x >> runs; sleep 1; echo LATE" } });
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "end" } } };
        yield { type: "result", subtype: "success", result: "end" };
      };
      const s = await setup(null, undefined, await startService(query), (c) => { c.default_profile = "claude"; c.auto_approve = false; });
      await s.post("/api/projects", { id: "p", folder: s.root, default_action: "allow" });
      const { id } = await s.post("/api/chats", { project: "p", prompt: "go" });
      await s.wait("the command", () => { try { return readFileSync(path.join(s.root, "runs"), "utf8"); } catch { return ""; } });
      s.group(id);
      await s.until(id, "done");
      assert.equal(prompts.length, 2);
      assert.equal(prompts[1][0], "s1");
      assert.match(prompts[1][1], /^<result_of_interrupted_call name="shell">\nLATE\n[^]*exit status 0/);
      assert.equal(readFileSync(path.join(s.root, "runs"), "utf8"), "x\n");
    }),
  ]);
});
