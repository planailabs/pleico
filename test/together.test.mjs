// Where the parts meet: secrets stay hidden in what services and triggers print, and the user hears
// of what waits for them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { anthropic, sleep } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";

const SECRET = 'hush-"quoted"-4711';
const keep = async (s) => { const r = await s.post("/api/secrets", { project: "p", name: "TOKEN", value: SECRET }); assert.equal(r.status, 200, r.error); };
const news = async (s, kind) => (await s.get("/api/notifications")).history.filter((n) => n.kind === kind);
/** Neither as it is nor as JSON has it. */
const hidden = (value, what) => { const text = typeof value === "string" ? value : JSON.stringify(value); for (const part of ["hush-", "4711"]) assert.ok(!text.includes(part), `${what} shows the secret: ${text}`); };

test("the parts together", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a service's output and its failing check hide secrets", async () => {
      const s = await setup();
      await keep(s);
      await s.save({ name: "web", script: 'echo "key: $TOKEN"; printf %s "$TOKEN" > got; sleep 60', health: 'echo "refused $TOKEN"; false', ready_timeout: 1, interval: 1 });
      const d = await s.reach("web", "backoff");
      assert.equal(s.read("got"), SECRET);
      assert.match(d.last_error, /refused \*\*\*/);
      const logs = await s.post("/api/services/logs", { project: "p", name: "web" });
      assert.match(logs.text, /key: \*\*\*/);
      hidden(await s.list(), "the list");
      hidden(logs, "the log");
      await s.act("web", "stop");
    }),

    t.test("a trigger's events, errors and log hide secrets, from its tasks too", async () => {
      const s = await setup();
      await keep(s);
      const script = `node -e 'console.log(JSON.stringify({ key: "a", vars: { url: process.env.TOKEN } }))'; echo "oops $TOKEN" >&2; exit 3`;
      const r = await s.post("/api/triggers", { project: "p", name: "t", def: { every: "1h", title: "T {{key}}", prompt: "look at {{vars.url}}", script } });
      assert.equal(r.status, 200, r.error);
      const all = () => s.post("/api/automation/runs", { project: "p", kind: "trigger", name: "t" });
      const run = await wait("the run", async () => { const [x] = Object.values(await all()).filter((x) => x?.ended); return x; });
      assert.match(run.output, /oops \*\*\*/);
      hidden(run, "the run");
      const asked = await wait("the task", () => s.requests.find((q) => told(q.body).includes("The event that started this task")));
      assert.match(told(asked.body), /\{\{vars\.url\}\}: \*\*\*/);
      hidden(asked.body, "the request");
    }),

    t.test("the user hears once of what a repository wants to run", async () => {
      const s = await setup();
      for (const [dir, about] of [["services/web", "SERVICE.md"], ["triggers/look", "TRIGGER.md"]]) {
        mkdirSync(s.file(`.agents/${dir}`), { recursive: true });
        writeFileSync(s.file(`.agents/${dir}/run`), "touch ran");
        writeFileSync(s.file(`.agents/${dir}/${about}`), about === "SERVICE.md" ? "---\ndescription: a server\n---\n" : "---\nevery: 1h\ntitle: T\n---\nLook.");
      }
      await wait("both", async () => (await news(s, "service")).length && (await news(s, "trigger")).length);
      await sleep(1500);
      assert.deepEqual((await news(s, "service")).map((n) => n.title), ["The service web waits for you"]);
      assert.deepEqual((await news(s, "trigger")).map((n) => n.title), ["The trigger look waits for you"]);
      assert.equal(s.read("ran"), "");
    }),

    t.test("the MCP API hides secrets; webhooks need no login", async () => {
      const plan = [use("shell", { script: 'echo "key: $TOKEN"' }), use("job_start", { name: "later", script: 'echo "key: $TOKEN"; sleep 60' }), use("secret_get", { name: "TOKEN" })];
      const s = await setup((body) => plan[answers(body)] ?? anthropic({ text: `It is ${SECRET}` }));
      await keep(s);
      await s.post("/api/triggers", { project: "p", name: "hook", def: { mode: "webhook", title: "Called", prompt: "look" } });
      const { secret } = await s.post("/api/triggers/action", { project: "p", name: "hook", action: "secret" });
      const cli = (args, input = "") => execFileSync(process.env.PLEICO_BIN, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: path.join(s.root, "state") } }).trim();
      const token = cli(["token", "add", "laptop"]);
      cli(["passwd"], "correct horse");
      assert.equal((await fetch(`${s.base}/api/chats`)).status, 401);
      const call = async (name, args) => {
        const r = await fetch(`${s.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
        const { result } = await r.json();
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      const { task } = await call("task_start", { project: "p", prompt: "go" });
      const done = await call("task_wait", { task, timeout_s: 15 });
      assert.deepEqual([done.state, done.report], ["done", "It is ***"]);
      const log = await call("task_transcript", { task });
      assert.ok(log.events.some((e) => e.text.includes("key: ***")));
      hidden(log, "the transcript");
      const [job] = await call("job_list", { task });
      hidden(job, "the job");
      await wait("its output", async () => /key: \*\*\*/.test((await call("job_output", { job: job.id })).output));

      const hook = (bearer) => fetch(`${s.base}/hook/p/hook`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: '{"a":1}' });
      assert.equal((await hook("wrong")).status, 403);
      assert.equal((await hook(secret)).status, 202);
      await wait("its task", async () => (await call("task_list", { project: "p" })).some((t) => t.title === "Called"));
    }),
  ]);
});

test("the user's own instructions reach the approver and the reviewer of a merge", async () => {
  const { fakeProvider, verdict, isReview, start } = await import("./helpers.mjs");
  const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { cwd: dir });
  const p = await fakeProvider((b) => {
    if (isReview(b)) return verdict("allow");
    if (told(b).includes("Decide whether this branch")) return anthropic({ text: '{"decision":"allow","reason":"ok"}' });
    return [use("worktree_start", {}), use("shell", { script: "echo x > x && git add x && git -c user.name=a -c user.email=a@b commit -qm x" }), use("worktree_merge", { message: "m" })][answers(b)] ?? anthropic({ text: "END" });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url }, (c) => { c.approver_prompt = "NEVER-ANYWHERE"; c.reviewer_prompt = "TEST-EVERYTHING"; });
  git(s.workspace, "init", "-q", "-b", "main"); git(s.workspace, "commit", "-q", "--allow-empty", "-m", "a");
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", approver_prompt: "NEVER-HERE", reviewer_prompt: "DOCUMENT-HERE" })).status, 200);
  const { id } = await s.post("/api/chats", { project: "p", prompt: "go" });
  await wait("the merge", async () => (await s.get("/api/chats")).find((c) => c.id === id).state === "done");
  const asked = p.requests.find((r) => isReview(r.body)).body.system[0].text, review = p.requests.map((r) => told(r.body)).find((t) => t.includes("Decide whether this branch"));
  assert.match(asked, /for every project:\nNEVER-ANYWHERE\n\nThe user adds, for this project:\nNEVER-HERE/);
  assert.match(review, /TEST-EVERYTHING[^]*DOCUMENT-HERE[^]*Change nothing/);
});
