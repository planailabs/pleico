// State machines: a function that says before every request how a task goes on, with contexts of their
// own, storage, calls that it makes itself, and what happens when a turn dies in the middle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runState } from "../claude-service/states.mjs";
import { sdkClient } from "../claude-service/fakes.mjs";
import { anthropic, fakeProvider, isReview, pleico, sleep, start, startService, verdict } from "./helpers.mjs";
import { answers, told, use } from "./services-setup.mjs";

const system = (b) => b.system.map((x) => x.text).join("\n");
const last = (b) => { const c = b.messages.at(-1).content; return typeof c === "string" ? c : c.map((x) => x.text ?? x.content ?? "").join("\n"); };

/** A server whose kind of work `loop` goes by `script`, and what the model says to each request. */
async function machine(script, answer, more = {}, env) {
  const p = await fakeProvider((b, n) => (isReview(b) ? verdict("allow") : answer(b, n)));
  const service = env ?? (await startService()), s = await start({ ...service, ANTHROPIC_BASE_URL: p.url }), asked = () => p.requests.map((r) => r.body).filter((b) => !isReview(b));
  const save = (text, name = "loop") => s.post("/api/state-machines", { name, description: "D", script: text });
  const r = await save(script);
  assert.equal(r.status, 200, r.error);
  await s.configure((c) => { c.kinds.push({ name: "loop", state_machine: "loop", ...more }); c.profiles.push({ ...c.profiles.find((x) => x.name === "anthropic"), name: "cheap", model: "claude-haiku-5-5" }); });
  const task = async (prompt, extra = {}) => { const t = await s.post("/api/chats", { workspace: s.workspace, kind: "loop", prompt, ...extra }); assert.equal(t.status, 201, t.error); return t.id; };
  const look = (id) => s.get(`/api/chats/${id}/events/0`);
  const ends = async (id, how = (r) => !r.running) => { for (let i = 0, n = 0; i < 300; i++) { const r = await look(id); if (r.events.length > 1 && how(r)) return r; if (r.events.length !== n) { n = r.events.length; i = 0; } await sleep(50); } assert.fail(`still going: ${JSON.stringify((await look(id)).events.map((e) => [e.kind, e.name, e.context, e.text]))}`); };
  return { ...s, service, p, asked, save, task, look, ends };
}

const REVIEW_LOOP = `export default function next({ state, context }) {
  switch (state.name) {
    case "start": return { name: "fix", system: "You fix." };
    case "fix": return context.last.finished ? { name: "review", context: "critic", system: "You find what is wrong.", profile: "cheap", tools: ["read_*"], input: context.last.text } : state;
    case "review":
      if (!context.last.finished) return state;
      if (context.last.text.includes("LGTM")) return { done: true, report: \`Fixed after \${state.json.rounds} more rounds\` };
      state.json.rounds = (state.json.rounds ?? 0) + 1;
      return { name: "fix", context: "main", input: context.last.text };
  }
}`;

test("the examples in the documentation do what they say", async () => {
  const text = readFileSync(new URL("../skills/pleico-state-machines/SKILL.md", import.meta.url), "utf8"), scripts = [...text.matchAll(/```js\n([^]*?)```/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  const say = (id, kind, text, more) => ({ id, kind, context: "main", text, name: "", from: "", calls: [], error: false, ...more });
  const ask = (script, name, events, json = {}, context = "main") => runState({ machine: "m", script, events, state: { name, context }, json, contexts: {}, memory: {}, task: {}, since: 1 });
  const done = [say(1, "user", "go"), say(2, "assistant", "fixed")], critic = (t) => [say(2, "assistant", t, { context: "critic" })];
  const [loop, issue] = scripts, names = await Promise.all([
    ask(loop, "start", [say(1, "user", "go")]), ask(loop, "fix", done.slice(0, 1)), ask(loop, "fix", done), ask(loop, "review", critic("bad"), {}, "critic"), ask(loop, "review", critic("bad"), { rounds: 5 }, "critic"), ask(loop, "review", critic("LGTM"), {}, "critic"),
    ask(issue, "start", [], { issue: "T" }), ask(issue, "work", done), ask(issue, "work", [2, 3, 4].map((id) => say(id, "tool_result", "", { error: true }))), ask(issue, "test", [say(3, "action", "no", { name: "shell", error: true })]), ask(issue, "test", [say(3, "action", "")]),
  ]);
  assert.deepEqual(names.map((r) => r.problem ?? (r.done ? "done" : r.failed ? "failed" : r.same ? "same" : r.setup.name)), ["fix", "same", "review", "fix", "failed", "done", "work", "test", "rethink", "work", "done"]);
});

test("fix and review in turns, each in a context of its own", async () => {
  const s = await machine(REVIEW_LOOP, (b) => anthropic({ thinking: "hm", text: system(b).includes("You fix.") ? `fix ${answers(b) + 1}` : answers(b) ? "LGTM" : "still wrong" }));
  const id = await s.task("make it work"), r = await s.ends(id), asked = s.asked();
  assert.equal(r.task.state, "done", JSON.stringify(r.events.at(-1)));
  assert.equal((await pleico(s.state, ["task", "show", id, "--json"])).code, 0);
  assert.deepEqual(asked.map((b) => [b.model, answers(b)]), [["claude-opus-5-6", 0], ["claude-haiku-5-5", 0], ["claude-opus-5-6", 1], ["claude-haiku-5-5", 1]]);
  // The critic sees neither the task nor how it was fixed, only what it is told; and that isn't the user's.
  assert.ok(!told(asked[1]).includes("make it work"));
  assert.match(last(asked[1]), /<message from="state machine loop">\nfix 1/);
  assert.match(last(asked[2]), /still wrong/);
  // Coming back to a context costs it nothing: the same beginning, and its thinking is still there.
  assert.deepEqual([asked[2].system, asked[2].tools], [asked[0].system, asked[0].tools]);
  assert.deepEqual(asked[2].messages[1].content[0], { type: "thinking", thinking: "hm", signature: "SIG" });
  assert.deepEqual(asked[3].messages.slice(0, 1).map((m) => m.role), ["user"]);
  assert.ok(asked[1].tools.every((t) => t.name.startsWith("read_")) && asked[0].tools.length > 20);
  assert.match(system(asked[1]), /You are pleico[^]*You find what is wrong/);
  assert.equal(r.events.findLast((e) => e.name === "report").text, "Fixed after 1 more rounds");
  assert.deepEqual(r.events.filter((e) => e.kind === "state").map((e) => [e.name, e.context]), [["fix", "main"], ["review", "critic"], ["fix", "main"], ["review", "critic"]]);
});

test("state.json from the task's parameters, a context's json, and the working memory", async () => {
  const s = await machine(`export default ({ state, context, contexts, task }) => {
    context.json.calls = (context.json.calls ?? 0) + 1;
    if (state.name === "start") { context.memory.goal = { n: state.json.n }; return { name: "a", input: "n is " + state.json.n + " in " + task.kind }; }
    if (!context.last.finished) return state;
    if (state.name === "a") return { name: "b", context: "other", input: JSON.stringify([context.json, context.memory, state.json]) };
    return { done: true, report: JSON.stringify([context.json, contexts.main.json, context.memory, context.last.json]) };
  }`, (b) => (last(b).includes("n is") && !answers(b) ? use("note_set", { key: "seen", value: "yes" }) : anthropic({ text: '```json\n{"ok":true}\n```' })));
  const r = await s.ends(await s.task("go", { state_json: { n: 7 } }));
  assert.match(last(s.asked()[0]), /n is 7 in loop/);
  assert.deepEqual(JSON.parse(r.events.findLast((e) => e.name === "report").text), [{ calls: 1 }, { calls: 3 }, { goal: '{"n":7}', seen: "yes" }, { ok: true }]);
  assert.deepEqual(JSON.parse(/\[.*\]/.exec(last(s.asked().at(-1)))[0]), [{ calls: 3 }, { goal: '{"n":7}', seen: "yes" }, { n: 7 }]);
  assert.match((await s.post("/api/chats", { workspace: s.workspace, kind: "loop", prompt: "x", state_json: [1] })).error, /JSON object/);
  const cli = await pleico(s.state, ["task", "start", "go", "--kind", "loop", "--state-json", '{"n":8}', "--folder", s.workspace]);
  assert.equal(cli.code, 0, cli.err);
  await s.ends(cli.out.trim());
  assert.ok(s.asked().some((b) => last(b).includes("n is 8")));
});

test("what a state allows, also in the middle of work, and a forked and a cleared context", async () => {
  const s = await machine(`export default ({ state, context }) => {
    if (state.name === "start") return state.json.ready ? null : ((state.json.ready = true), { name: "look", tools: ["shell", "read_file"] });
    if (state.name === "look") return context.failures >= 2 ? { name: "stuck", tools: ["read_file"], input: "Stop using the shell." } : state;
    if (state.name === "stuck") return context.last.finished ? { name: "idea", context: "try", history: { fork: "main" }, input: "What else?" } : state;
    if (state.name === "idea") return context.last.finished ? { name: "fresh", context: "try", history: "clear", input: "Only this." } : state;
    return context.last.finished ? { done: true } : state;
  }`, (b, n) => (last(b).includes("What else") || last(b).includes("Only this") ? anthropic({ text: "idea" }) : last(b).includes("can't use shell") ? anthropic({ text: "ok" }) : use("shell", { script: `exit ${n}` })));
  const r = await s.ends(await s.task("go")), asked = s.asked();
  assert.equal(r.task.state, "done", JSON.stringify(r.events.at(-1)));
  const refused = asked.find((b) => last(b).includes("can't use shell"));
  // It is refused, but stays in the request, or the whole history would have to be sent anew.
  assert.ok(refused.tools.some((t) => t.name === "shell") && refused.tools.length === 2);
  assert.match(last(refused), /In the state stuck you can't use shell, only read_file/);
  const fork = asked.find((b) => last(b).includes("What else")), fresh = asked.find((b) => last(b).includes("Only this"));
  assert.deepEqual(fork.messages.slice(0, refused.messages.length).map((m) => m.role), refused.messages.map((m) => m.role));
  assert.equal(answers(fork), answers(refused) + 1);
  assert.equal(answers(fresh), 0);
  assert.ok(!told(fresh).includes("What else"));
});

test("calls of its own are approved like any other, and their results are there in the next call", async () => {
  const s = await machine(`export default ({ state, context, results }) => {
    if (state.name === "start") return { name: "test", run: ["echo one; exit 3", { script: "echo two" }], calls: [{ tool: "note_set", input: { key: "k", value: "v" } }], tools: [] };
    if (state.name === "test") return { name: "tell", input: JSON.stringify(results.map((r) => [r.tool, r.ok, r.text.trim().split("\\n")[0]])) };
    if (state.name === "ask") return { done: true, report: results[0].text };
    return context.last.finished ? { name: "ask", ask: { question: "Good?", options: ["yes"] } } : state;
  }`, () => anthropic({ text: "told" }));
  const id = await s.task("go"), waits = await s.ends(id, (r) => r.events.some((e) => e.kind === "question"));
  assert.deepEqual(JSON.parse(/\[\[.*\]\]/.exec(last(s.asked()[0]))[0]).map((x) => x.slice(0, 2)), [["shell", false], ["shell", true], ["note_set", true]]);
  const reviews = s.p.requests.map((r) => r.body).filter(isReview).map((b) => JSON.stringify(b.messages));
  assert.equal(reviews.length, 2);
  assert.match(reviews[0], /The state test of the state machine loop does this/);
  await s.post(`/api/chats/${id}/answer`, { id: waits.events.find((e) => e.kind === "question").id, text: "yes" });
  const r = await s.ends(id);
  assert.match(r.events.findLast((e) => e.name === "report").text, /yes/);
  // The model never made these calls, so it hears of them only by what the function tells it.
  assert.ok(s.asked().every((b) => !JSON.stringify(b.messages).includes("tool_result")));
});

test("a turn that dies goes on in the same state, and doesn't do a thing twice", async () => {
  const s = await machine(`export default ({ state, context, results }) => {
    if (state.name === "start") return { name: "slow", input: "wait", run: "echo x >> ran; while [ ! -e go ]; do sleep 0.1; done; echo end" };
    return context.last.finished ? { done: true, report: "R" + results[0].text } : state;
  }`, () => anthropic({ text: "ok" }));
  const id = await s.task("go"), ran = path.join(s.workspace, "ran"), pid = path.join(s.state, "run", `${id}.pid`);
  for (let i = 0; i < 200 && !existsSync(ran); i++) await sleep(50);
  process.kill(-Number(readFileSync(pid, "utf8")), "SIGKILL");
  writeFileSync(path.join(s.workspace, "go"), "");
  const r = await s.ends(id, (r) => !r.running && r.events.some((e) => e.name === "report"));
  assert.equal(readFileSync(ran, "utf8"), "x\n");
  assert.equal(r.events.filter((e) => e.kind === "state").length, 1);
  assert.match(r.events.findLast((e) => e.name === "report").text, /^R[^]*end/);
});

test("later messages, mistakes, and a function that never comes to an end", async () => {
  const s = await machine('export default ({ state, context }) => context.messages.some((m) => m.text === "boom") ? oops() : context.messages.some((m) => m.text === "spin") ? { name: "s", json: { n: (state.json.n ?? 0) + 1 }, calls: [{ tool: "note_get" }], context: "c" + state.json.n } : state', (b) => anthropic({ text: `re: ${last(b)}` }));
  const id = await s.task("one");
  await s.ends(id);
  await s.post(`/api/chats/${id}/messages`, { text: "two" });
  const r = await s.ends(id, (r) => !r.running && r.events.some((e) => e.text === "re: two"));
  assert.equal(r.task.state, "done");
  await s.post(`/api/chats/${id}/messages`, { text: "boom" });
  const bad = await s.ends(id, (r) => r.task.state === "failed");
  assert.match(bad.events.at(-1).text, /The state machine loop has a mistake, in the state start: ReferenceError: oops is not defined \(line 1\)/);
  await s.save('export default ({ state }) => ({ name: state.name === "a" ? "b" : "a", calls: [{ tool: "note_get" }] })');
  const spin = await s.ends(await s.task("x"), (r) => r.task.state === "failed");
  assert.match(spin.events.at(-1).text, /changed its state 50 times without asking the model/);
  assert.equal(s.asked().length, 2);
  await s.save('export default () => ({ name: "a", context: "empty" })');
  assert.match((await s.ends(await s.task("x"), (r) => r.task.state === "failed")).events.at(-1).text, /context empty is empty. Give it an input/);
});

test("a task's script waits for the user, who allows exactly that; tasks keep the one they began with", async () => {
  const NEW = 'export default ({ state, context }) => context.last.finished ? { done: true, report: "NEW" } : state';
  let old;
  const s = await machine("export default ({ state }) => state", (b) => {
    if (!told(b).includes("WRITE")) return anthropic({ text: "ok" });
    return answers(b) === 0 ? use("state_machine_save", { name: "loop", description: "better", script: NEW }) : answers(b) === 1 ? use("state_machine_try", { script: NEW, task: old }) : anthropic({ text: "ok" });
  });
  old = await s.task("a");
  await s.ends(old);
  const writer = (await s.post("/api/chats", { workspace: s.workspace, prompt: "WRITE it" })).id;
  const w = await s.ends(writer);
  assert.match(w.events.filter((e) => e.kind === "tool_result").at(-1).text, /start, after \d+ more requests in it, at event \d+ -> done: NEW/);
  // Trying it is running it, so the approver saw it first.
  assert.equal(s.p.requests.map((r) => r.body).filter((b) => isReview(b)).length, 2);
  const [m] = await s.get("/api/state-machines"), { state_machines: waiting, count } = await s.get("/api/inbox");
  assert.deepEqual([m.waits, m.made_by, m.kinds, waiting.length, count], [true, `task:${writer}`, ["loop"], 1, 1]);
  const report = async (id) => (await s.ends(id)).events.findLast((e) => e.name === "report")?.text;
  assert.equal(await report(await s.task("b")), undefined);
  assert.match((await s.post("/api/state-machines/action", { name: "loop", action: "allow", hash: "x" })).error, /has changed since you read it/);
  assert.equal((await s.post("/api/state-machines/action", { name: "loop", action: "allow", hash: m.hash })).status, 200);
  assert.equal(await report(await s.task("c")), "NEW");
  await s.post(`/api/chats/${old}/messages`, { text: "more" });
  assert.equal(await report(old), undefined);
  assert.match((await s.post("/api/state-machines/action", { name: "loop", action: "remove" })).error, /kind of work loop goes by/);
  assert.match((await s.save("export default () => {")).error, /SyntaxError/);
  assert.match((await s.save("export default ({ state }) => state // \u202e")).error, /can't be seen/);
  // One that never was allowed doesn't run at all.
  await s.configure((c) => { c.kinds.push({ name: "none", state_machine: "nope" }); });
  const none = await s.ends((await s.post("/api/chats", { workspace: s.workspace, kind: "none", prompt: "x" })).id, (r) => r.task.state === "failed");
  assert.match(none.events.at(-1).text, /state machine nope, which doesn't exist/);
});

test("the command line", async () => {
  const s = await machine("export default ({ state }) => state", () => anthropic({ text: "ok" }));
  const run = (args, input) => pleico(s.state, ["state-machine", ...args], { input, env: s.service });
  const id = await s.task("a");
  await s.ends(id);
  const file = path.join(s.root, "m.js");
  writeFileSync(file, 'export default ({ state, context }) => context.last.finished ? { done: true, report: "R" } : state');
  const saved = await run(["save", "other", "--description", "Other", file]);
  assert.equal(saved.code, 0, saved.err);
  assert.match((await run(["list"])).out, /loop[^]*other/);
  assert.match((await run(["show", "other"])).out, /report: "R"/);
  assert.match((await run(["try", "other", id])).out, /done: R/);
  assert.equal((await run(["remove", "other"])).code, 0);
  assert.notEqual((await run(["show", "other"])).code, 0);
});

test("with a Claude subscription: a change ends the SDK's loop, and each context has a session", async () => {
  const turns = [];
  const env = await startService(async function* ({ prompt, options }) {
    turns.push({ prompt: typeof prompt === "string" ? prompt : "", resume: options.resume, system: options.systemPrompt });
    const n = turns.length;
    yield { type: "system", subtype: "init", session_id: options.resume ?? `s${n}` };
    if (n === 1) {
      const client = await sdkClient(options);
      for (const script of ["exit 1", "exit 2", "echo never > never"]) {
        await client.callTool({ name: "shell", arguments: { script } });
        if (options.abortController.signal.aborted) return;
      }
    }
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: `answer ${n}` } } };
    yield { type: "result", subtype: "success", result: `answer ${n}` };
  });
  const s = await machine(`export default ({ state, context }) => {
    if (state.name === "start") return context.failures >= 2 ? { name: "think", context: "thinker", input: "Two failed." } : state;
    if (!context.last.finished) return state;
    return state.name === "think" ? { name: "again", context: "main", input: "Try: " + context.last.text } : { done: true };
  }`, () => anthropic({ text: "unused" }), { profile: "claude" }, env);
  await s.configure((c) => { c.approver_profile = "anthropic"; });
  const r = await s.ends(await s.task("go"));
  assert.equal(r.task.state, "done", JSON.stringify(r.events.at(-1)));
  assert.ok(!existsSync(path.join(s.workspace, "never")));
  assert.deepEqual(turns.map((t) => t.resume ?? ""), ["", "", "s1"]);
  assert.match(turns[1].prompt, /Two failed/);
  assert.ok(!turns[1].prompt.includes("go\n"));
  assert.match(turns[2].prompt, /result_of_interrupted_call[^]*Try: /);
});
