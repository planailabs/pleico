// Secrets, notifications and project-only MCP servers, end to end. Nothing here leaves the machine:
// the push service and the `apprise` program are fakes.
import { test } from "node:test";
import vm from "node:vm";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeMcp, fakePush } from "../claude-service/fakes.mjs";
import { cleanups, sleep, fakeProvider, anthropic, verdict, isReview, start, startService } from "./helpers.mjs";

const VALUE = "tok-5up3r-s3cret";

/** Answers with these calls one after the other, then with "ok". */
const calls = (...tools) => (body) => {
  if (isReview(body)) return verdict("allow");
  const n = body.messages.filter((m) => m.role === "assistant").length;
  return tools[n] ? anthropic({ tool: { id: `t${n}`, ...tools[n] } }) : anthropic({ text: "ok" });
};
const shell = (script) => ({ name: "shell", input: { script } });

/** A server with a project "site" in its workspace, and a chat in it. */
async function withProject(env) {
  const s = await start(env);
  assert.equal((await s.post("/api/projects", { id: "site", name: "Site", folder: s.workspace, devshell: "off" })).status, 200);
  s.state = env.PLEICO_DATA ?? path.join(s.root, "state");
  s.chat = async (prompt, more = {}) => {
    const { id, error } = await s.post("/api/chats", { project: "site", title: "Work", prompt, ...more });
    assert.ok(id, error);
    return id;
  };
  s.wait = async (id, what, ok) => {
    for (let i = 0; i < 300; i++) {
      const r = await s.get(`/api/chats/${id}/events/0`);
      if (ok(r)) return r.events;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(await s.get(`/api/chats/${id}/events/0`), null, 1)}`);
  };
  s.done = (id) => s.wait(id, "the end", (r) => !r.running && r.events.length > 1 && r.events.at(-1).kind === "assistant");
  s.secret = async (body) => { const r = await s.post("/api/secrets", body); assert.equal(r.status, 200, r.error); };
  return s;
}

const results = (events) => events.filter((e) => e.kind === "tool_result").map((e) => e.text);

/** Every file of the state folder as text, the database with its journal included. */
function everything(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(path.join(f.parentPath, f.name), "latin1")).join("\n");
}

test("secrets", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("commands get them, results and the state folder never show them", async () => {
      const p = await fakeProvider(calls(
        shell("echo \"is $API_TOKEN and $SHARED\"; printf %s \"$API_TOKEN\" > copy; base64 copy"),
        { name: "read_file", input: { path: "copy" } },
        shell("for i in $(seq 4000); do echo \"line $i $API_TOKEN\"; done"),
        { name: "job_start", input: { script: "echo job has $API_TOKEN; sleep 0.3" } },
        { name: "job_wait", input: { job: "?" } },
        { name: "secret_list", input: {} },
      ));
      const s = await withProject({ ANTHROPIC_BASE_URL: p.url });
      await s.secret({ name: "API_TOKEN", value: "everyones-value" });
      await s.secret({ name: "SHARED", value: "shared-value" });
      await s.secret({ project: "site", name: "API_TOKEN", value: `${VALUE}\n` });
      const id = await s.chat("go");
      const events = await s.done(id);
      const r = results(events);
      assert.match(r[0], new RegExp(`is \\*\\*\\* and \\*\\*\\*\n${Buffer.from(VALUE).toString("base64")}`));
      assert.match(r[1], /\*\*\*/);
      assert.match(r[2], /line 4000 \*\*\*[^]*read_result/);
      assert.deepEqual(r[5].split("\n"), ["API_TOKEN (this project's)", "SHARED (every project's)"]);
      assert.match(events.find((e) => e.kind === "context" && e.name === "Secrets").text, /API_TOKEN, SHARED/);
      const sent = JSON.stringify(p.requests.map((x) => x.body));
      for (const v of [VALUE, "everyones-value", "shared-value"]) assert.ok(!sent.includes(v) && !JSON.stringify(events).includes(v));
      // The end of the job came as a message.
      await s.wait(id, "the job's end", (x) => JSON.stringify(x.events).includes("job has ***"));
      const job = (await s.get(`/api/chats/${id}/jobs`)).find((j) => j.background);
      assert.match((await s.get(`/api/jobs/${job.id}`)).text, /^job has \*\*\*/);
      // Only the raw output of a job on disk has them, never the database.
      const db = readdirSync(s.state).filter((f) => f.startsWith("pleico.db")).map((f) => readFileSync(path.join(s.state, f), "latin1")).join("");
      assert.ok(!db.includes(VALUE) && !db.includes("shared-value"));
      assert.equal(statSync(path.join(s.state, "secret.key")).mode & 0o777, 0o600);
    }),

    t.test("a chat without a project gets every project's, a terminal hides them too", async () => {
      const s = await start({ PS1: "$ " });
      await s.post("/api/secrets", { name: "API_TOKEN", value: VALUE });
      const { id } = await s.post(`/api/chats/${s.id}/terminal`);
      await s.post(`/api/jobs/${id}/input`, { text: "echo \"<$API_TOKEN>\"\r" });
      let screen;
      for (let i = 0; i < 100 && !/<\*\*\*>/.test(screen); i++) { await sleep(50); screen = (await s.get(`/api/jobs/${id}`)).text; }
      assert.match(screen, /<\*\*\*>/);
      assert.ok(!screen.includes(VALUE));
    }),

    t.test("a task sets one: the approver, the log and later requests see no value", async () => {
      const make = calls({ name: "secret_set", input: { name: "MADE", value: VALUE } }, shell("echo \"$MADE\" | wc -c; echo $MADE"), { name: "secret_get", input: { name: "MADE" } });
      const remove = calls({ name: "secret_list", input: {} }, { name: "secret_remove", input: { name: "MADE" } });
      const p = await fakeProvider((body) => (JSON.stringify(body.messages).includes("clean up") ? remove : make)(body));
      const decide = p.requests;
      const s = await withProject({ ANTHROPIC_BASE_URL: p.url });
      const { config } = await s.get("/api/config");
      await s.post("/api/config", { ...config, auto_approve: false });
      const id = await s.chat("make a token");
      const asked = (await s.wait(id, "the question", (r) => r.events.at(-1)?.kind === "approval_request")).at(-1);
      assert.deepEqual(JSON.parse(asked.input), { name: "MADE", value: "***" });
      assert.ok(!everything(s.state).includes(VALUE), "the value is somewhere in the state folder");
      await s.post("/api/config", config);
      await s.post(`/api/chats/${id}/decisions`, { id: asked.id, decision: "allow" });
      const events = await s.done(id);
      const r = results(events);
      assert.match(r[0], /^kept/);
      assert.match(r[1], new RegExp(`^${VALUE.length + 1}\n\\*\\*\\*`));
      // The model gets to read it when it asks; the page still doesn't show it.
      assert.equal(r[2], "***");
      assert.equal(decide.at(-1).body.messages.at(-1).content[0].content, VALUE);
      const second = decide.filter((x) => !isReview(x.body))[1].body;
      assert.deepEqual(second.messages[1].content[0].input, { name: "MADE", value: "***" });
      assert.equal(second.messages[1].content[0].id, "t0");
      assert.deepEqual((await s.get("/api/notifications")).history.filter((n) => n.kind === "secret").map((n) => n.title), ["Work set the secret MADE"]);
      assert.equal((await s.post("/api/secrets/show", { project: "site", name: "MADE" })).value, VALUE);
      await s.done(await s.chat("clean up"));
      const { history } = await s.get("/api/notifications");
      assert.deepEqual(history.filter((n) => n.kind === "secret").map((n) => n.title), ["Work removed the secret MADE", "Work set the secret MADE"]);
      assert.ok(!JSON.stringify(history).includes(VALUE));
    }),

    t.test("a task can't touch every project's, nor steer programs", async () => {
      const p = await fakeProvider(calls({ name: "secret_list", input: {} }, { name: "secret_remove", input: { name: "SHARED" } }, { name: "secret_set", input: { name: "LD_PRELOAD", value: "/tmp/evil.so" } }, { name: "secret_get", input: { name: "NOPE" } }));
      const s = await withProject({ ANTHROPIC_BASE_URL: p.url });
      await s.secret({ name: "SHARED", value: "shared-value" });
      const r = results(await s.done(await s.chat("go"))).slice(1);
      assert.match(r[0], /no secret of its own called SHARED/);
      assert.match(r[1], /changes how programs work/);
      assert.match(r[2], /no secret called NOPE/);
      assert.deepEqual((await s.get("/api/secrets")).map((x) => x.name), ["SHARED"]);
      assert.match((await s.post("/api/secrets", { name: "SHORT", value: "abc" })).error, /at least 4/);
      assert.match((await s.post("/api/secrets", { project: "gone", name: "X", value: "long enough" })).error, /no project called gone/);
      assert.equal((await s.post("/api/secrets/remove", { name: "SHARED" })).status, 200);
      assert.deepEqual(await s.get("/api/secrets"), []);
    }),

    t.test("without its key nothing runs with half an environment, and the page still works", async () => {
      const p = await fakeProvider(calls(shell("echo ran > ran")));
      const s = await withProject({ ANTHROPIC_BASE_URL: p.url });
      await s.secret({ project: "site", name: "API_TOKEN", value: VALUE });
      renameSync(path.join(s.state, "secret.key"), path.join(s.state, "elsewhere"));
      const id = await s.chat("go");
      const events = await s.wait(id, "the error", (r) => !r.running && r.events.at(-1)?.kind === "error");
      assert.match(events.at(-1).text, /secret\.key can't be read/);
      assert.ok(!existsSync(path.join(s.workspace, "ran")));
      // No new key while something needs the old one.
      assert.match((await s.post("/api/secrets", { name: "OTHER", value: VALUE })).error, /secret\.key can't be read/);
      renameSync(path.join(s.state, "elsewhere"), path.join(s.state, "secret.key"));
      assert.equal((await s.post("/api/secrets/show", { project: "site", name: "API_TOKEN" })).value, VALUE);
      // A project's secrets go with it, once the turn that could not even say how it ended has got its key back.
      await s.wait(id, "the end", (r) => ["done", "failed"].includes(r.task.state));
      assert.equal((await s.post("/api/projects/remove", { id: "site" })).error, undefined);
      assert.deepEqual(await s.get("/api/secrets"), []);
    }),
  ]);
});

/** A PATH whose `apprise` notes what it was given, and fails while the file `broken` is there. */
function fakeApprise() {
  const dir = mkdtempSync(path.join(tmpdir(), "pleico-apprise-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(path.join(dir, "bin/apprise"), `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2), at = (f) => args[args.indexOf(f) + 1];
const url = fs.readFileSync(at("-c"), "utf8").trim();
fs.appendFileSync(${JSON.stringify(path.join(dir, "log"))}, JSON.stringify({ url, title: at("-t"), body: at("-b"), args, keys: Object.keys(process.env) }) + "\\n");
if (fs.existsSync(${JSON.stringify(path.join(dir, "broken"))})) { console.error("could not reach " + url); process.exit(1); }
`);
  chmodSync(path.join(dir, "bin/apprise"), 0o755);
  return {
    PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
    broken: (yes) => (yes ? writeFileSync(path.join(dir, "broken"), "") : rmSync(path.join(dir, "broken"))),
    sent: () => { try { return readFileSync(path.join(dir, "log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } },
  };
}

const eventually = async (what, f) => {
  for (let i = 0; i < 200; i++) { const r = await f(); if (r) return r; await sleep(50); }
  assert.fail(`timed out waiting for ${what}`);
};
const addChannel = async (s, body) => { const r = await s.post("/api/notifications/channel", { type: "apprise", name: "Phone", ...body }); assert.equal(r.status, 200, r.error); };

test("notifications", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("done, failed and waiting go out through apprise, to the channels that want them", async () => {
      const a = fakeApprise();
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("ask");
        const last = body.messages.at(-1).content.at(-1);
        if (last.type === "tool_result") return anthropic({ text: "The report.\n\n**Fixed** it on <host>, see `a < b`" });
        if (JSON.stringify(last).includes("break")) return { status: 400, error: { error: { message: "no credit" } } };
        return anthropic({ tool: shell("echo hi") });
      });
      const s = await withProject({ ANTHROPIC_BASE_URL: p.url, PATH: a.PATH });
      await addChannel(s, { target: "json://all/token123" });
      await addChannel(s, { name: "Only failures", target: "json://failures", kinds: ["failed", " "] });
      assert.equal((await s.post("/api/notifications/address", { address: "https://pleico.example/" })).status, 200);
      const id = await s.chat("work");
      const asked = await s.wait(id, "the question", (r) => r.events.at(-1)?.kind === "approval_request");
      const first = await eventually("the first message", () => a.sent()[0]);
      assert.deepEqual([first.url, first.title], ["json://all/token123", "Work waits for an approval"]);
      assert.match(first.body, new RegExp(`^shell\necho hi\nbecause\n\nhttps://pleico.example/#/task/${id}$`));
      // Neither the command line nor its environment tells other users anything of value.
      assert.ok(!first.args.join(" ").includes("token123") && !first.keys.includes("ANTHROPIC_API_KEY"));
      await s.post(`/api/chats/${id}/decisions`, { id: asked.at(-1).id, decision: "allow" });
      const second = await eventually("the end", () => a.sent()[1]);
      assert.deepEqual([second.title, second.body.split("\n")[0]], ["Done: Work", "The report."]);
      // A report is markdown; a script that waits for a yes is shown as it is.
      const format = (m) => m.args[m.args.indexOf("-i") + 1];
      assert.deepEqual([format(first), format(second)], ["text", "markdown"]);
      assert.ok(second.body.includes("on <host>, see `a < b`"));
      await s.chat("break");
      const failed = await eventually("the failure", () => a.sent().length === 4 && a.sent().slice(2));
      assert.deepEqual(failed.map((m) => [m.url, m.title]), [["json://all/token123", "Failed: Work"], ["json://failures", "Failed: Work"]]);
      const all = await eventually("the history", async () => { const n = await s.get("/api/notifications"); return n.history.every((h) => h.sent.every((x) => x.state === "sent")) && n; });
      assert.deepEqual(all.history.map((h) => [h.kind, h.sent.map((x) => x.name)]), [["failed", ["Phone", "Only failures"]], ["done", ["Phone"]], ["waiting", ["Phone"]]]);
      assert.equal(all.channels[0].about, "json://***");
      assert.ok(!JSON.stringify(all).includes("token123") && !everything(s.state).includes("token123"));
      assert.match((await s.post("/api/notifications/channel", { type: "apprise", name: "x", target: "a\nb" })).error, /not a URL/);
    }),

    t.test("a failed message is tried again, also by the next server", async () => {
      const a = fakeApprise();
      a.broken(true);
      const env = { PATH: a.PATH, PLEICO_DATA: path.join(mkdtempSync(path.join(tmpdir(), "pleico-e2e-")), "state") };
      cleanups.push(() => rmSync(path.dirname(env.PLEICO_DATA), { recursive: true, force: true }));
      const s = await start(env);
      await addChannel(s, { target: "json://host/token123" });
      const { channels } = await s.get("/api/notifications");
      await s.post("/api/notifications/test", { id: channels[0].id });
      const failed = await eventually("the first try", async () => { const x = (await s.get("/api/notifications")).history[0].sent[0]; return x.tries === 1 && x; });
      assert.deepEqual([failed.state, failed.problem], ["waiting", "apprise: could not reach ***"]);
      s.child.kill("SIGKILL");
      a.broken(false);
      const later = await start(env);
      const sent = await eventually("the second try", async () => { const x = (await later.get("/api/notifications")).history[0].sent[0]; return x.state === "sent" && x; });
      assert.deepEqual([sent.tries, sent.problem, a.sent().length], [2, "", 2]);
      assert.ok(!existsSync(path.join(env.PLEICO_DATA, "run/notify.urls")));
    }),

    t.test("subtasks are only heard of when they wait for the user", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const all = JSON.stringify(body.messages), n = body.messages.filter((m) => m.role === "assistant").length;
        if (all.includes("SUB-PROMPT") && !all.includes("the big one")) return n ? anthropic({ text: "sub done" }) : anthropic({ tool: { name: "ask", input: { question: "Which color?" } } });
        return [anthropic({ tool: { id: "a", name: "task_spawn", input: { title: "Helper", prompt: "SUB-PROMPT" } } })][n] ?? anthropic({ text: "All painted." });
      });
      const s = await withProject({ ANTHROPIC_BASE_URL: p.url });
      const top = await s.chat("the big one");
      const sub = await eventually("the subtask's question", async () => (await s.get("/api/chats")).find((c) => c.parent === top && c.state === "waiting"));
      const q = (await s.get(`/api/chats/${sub.id}/events/0`)).events.findLast((e) => e.kind === "question");
      await s.post(`/api/chats/${sub.id}/answer`, { id: q.id, text: "Blue" });
      await s.wait(top, "the report", (r) => !r.running && JSON.stringify(r.events).includes("sub done"));
      const { history } = await s.get("/api/notifications");
      assert.deepEqual([...new Set(history.map((n) => n.title))].sort(), ["Done: Work", "Helper waits for a question"]);
      assert.deepEqual([history.find((n) => n.kind === "waiting").body, history.find((n) => n.kind === "waiting").task], ["Which color?", sub.id]);
    }),

    t.test("a budget, another model, and compacting by hand, which is no news", async () => {
      const p = await fakeProvider((body) => {
        if (body.tool_choice?.type === "none") return anthropic({ text: "SUMMARY" });
        if (body.model !== "weak") return anthropic({ text: "Strong.", tokens: 500 });
        return { status: 401, error: { error: { message: "no access" } } };
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url }, (c) => { c.profiles.push({ ...c.profiles[0], name: "weak", model: "weak", fallback: "anthropic" }); c.default_profile = "weak"; });
      const titles = async () => (await s.get("/api/notifications")).history.map((n) => n.title).reverse();
      await s.say("Paint");
      await s.idle();
      assert.deepEqual(await titles(), ["Paint goes on with anthropic", "Done: Paint"]);
      await s.post(`/api/chats/${s.id}/compact`);
      await s.until("the compaction", (r) => !r.running && r.events.at(-1).kind === "compact");
      await s.post(`/api/chats/${s.id}/budget`, { tokens: 100, cost: 0, minutes: 0 });
      await s.say("more");
      await s.until("the pause", (r) => r.task.state === "paused" && r.events.at(-1).name === "budget");
      assert.deepEqual((await titles()).slice(2), ["Over its budget: Paint"]);
    }),

    t.test("Web Push reaches the browser, and one that is gone is forgotten", async () => {
      const browser = await fakePush();
      cleanups.push(browser.close);
      const p = await fakeProvider(calls());
      const s = await withProject({ ...(await startService()), ANTHROPIC_BASE_URL: p.url });
      const { key } = await s.get("/api/notifications/key");
      assert.equal((await s.get("/api/notifications/key")).key, key);
      const target = JSON.stringify(browser.subscription);
      // Twice from the same browser is still one channel.
      for (const name of ["Old", "Laptop"]) await addChannel(s, { type: "push", name, target });
      assert.deepEqual((await s.get("/api/notifications")).channels.map((c) => c.name), ["Laptop"]);
      const id = await s.chat("work");
      const { message, headers } = await eventually("the push", () => browser.got[0]);
      assert.deepEqual([message.title, message.body, message.task], ["Done: Work", "ok", id]);
      // What comes later about the same task takes its place, and is heard again.
      const shown = [], on = {};
      const self = { addEventListener: (k, f) => (on[k] = f), skipWaiting() {}, clients: {}, registration: { showNotification: (title, o) => shown.push({ title, ...o }) } };
      vm.runInNewContext(readFileSync(new URL("../web/sw.js", import.meta.url), "utf8"), { self });
      for (const n of [message, { ...message, id: message.id + 1, title: "Later" }, { id: 9, title: "Other", body: "", task: "" }]) on.push({ data: { json: () => n }, waitUntil() {} });
      assert.deepEqual([shown[0].tag === shown[1].tag, shown[1].renotify, shown[2].tag], [true, true, "pleico-9"]);
      assert.match(headers.authorization, new RegExp(`^vapid t=.*k=${key}`));
      browser.status = 410;
      await s.chat("again");
      await eventually("it to be forgotten", async () => (await s.get("/api/notifications")).channels.length === 0);
      assert.match((await s.post("/api/notifications/channel", { type: "push", name: "x", target: JSON.stringify({ ...browser.subscription, endpoint: "http://x/" }) })).error, /no usable subscription/);
    }),
  ]);
});

test("a project's MCP server serves only its tasks, and a program's results hide secrets", async (t) => {
  const remote = await fakeMcp("header");
  t.after(remote.close);
  const p = await fakeProvider((body) => {
    if (isReview(body)) return verdict("allow");
    const has = body.tools.some((x) => x.name === "local__about");
    return has && body.messages.at(-1).content.at(-1).type !== "tool_result" ? anthropic({ tool: { name: "local__about", input: {} } }) : anthropic({ text: "ok" });
  });
  const s = await withProject({ ...(await startService()), ANTHROPIC_BASE_URL: p.url });
  await s.secret({ project: "site", name: "API_KEY", value: "sesame" });
  const fake = path.resolve(import.meta.dirname, "../claude-service/fakes.mjs");
  const add = (body) => s.post("/api/mcp", { origin: s.base, project: "site", ...body });
  assert.equal((await add({ name: "local", auth: "command", command: process.execPath, args: [fake], env: [{ name: "KEY", value: "$API_KEY" }], description: "Tells about itself" })).status, 202);
  assert.equal((await add({ name: "keyed", url: remote.url, auth: "header", header: "X-Api-Key", header_value: "Token $API_KEY" })).status, 202);
  assert.match((await add({ name: "all", project: "", url: remote.url, auth: "header", header: "X-Api-Key", header_value: "Token $API_KEY" })).error, /no secret called API_KEY/);
  const ready = () => eventually("the tools", async () => { const l = await s.get("/api/mcp"); return l.length === 2 && l.every((x) => x.tools.length && !x.busy) && l; });
  assert.deepEqual((await ready()).map((x) => [x.name, x.project, x.enabled]), [["keyed", "site", true], ["local", "site", true]]);

  const inside = await s.done(await s.chat("go"));
  assert.match(results(inside)[0], /"KEY":"\*\*\*"/);
  assert.match(inside.find((e) => e.name === "MCP servers").text, /- local: Tells about itself/);
  const review = p.requests.find((x) => isReview(x.body));
  assert.ok(JSON.stringify(review.body).includes(process.execPath), "the approver sees which program it is");
  await s.say("go");
  await s.idle();
  const names = (r) => r.body.tools.map((x) => x.name).filter((n) => n.includes("__"));
  assert.deepEqual(names(p.requests.at(-1)), []);
  assert.deepEqual(names(p.requests[0]), ["keyed__echo_item", "keyed__fail", "local__about"]);

  await s.post("/api/mcp/action", { name: "local", action: "disable", origin: s.base });
  await s.done(await s.chat("go"));
  assert.deepEqual(names(p.requests.at(-1)), ["keyed__echo_item", "keyed__fail"]);
  assert.equal((await s.post("/api/mcp/action", { name: "local", action: "enable", origin: s.base })).status, 202);
  await ready();
});

test("calls that name the routes of secrets and servers are for a person to decide", async () => {
  const p = await fakeProvider(calls(shell("curl -H 'x-pleico: 1' http://localhost:7717/api/secrets/show")));
  const s = await withProject({ ANTHROPIC_BASE_URL: p.url });
  const id = await s.chat("go");
  await s.wait(id, "the question", (r) => r.events.at(-1)?.kind === "approval_request");
  assert.equal(p.requests.filter((x) => isReview(x.body)).length, 0);
});
