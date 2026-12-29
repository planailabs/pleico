import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { isPublic } from "./states-net.mjs";
import { runState } from "./states.mjs";

const say = (id, kind, text, more = {}) => ({ id, kind, context: "main", text, name: "", call: "", from: "", calls: [], error: false, tokens: 0, ...more });
const job = (script, more = {}) => ({ machine: "m", script, events: [say(1, "user", "go")], state: { name: "start", context: "main" }, json: {}, contexts: {}, memory: {}, task: { id: "c1" }, since: 0, ...more });
const next = (body, more, limit) => runState(job(`export default function next({ state, context, contexts, results, task }) {\n${body}\n}`, more), limit);

test("a function says what comes next", { concurrency: true }, async (t) => {
  const is = (name, f) => t.test(name, f);
  await Promise.all([
    is("staying, also as a copy, and what it stores", async () => {
      const r0 = await next("return state");
      assert.deepEqual([r0.same, r0.changed, r0.memory], [true, false, {}]);
      const kept = { json: { n: 1, old: 2, kept: 3 }, contexts: { critic: { seen: 1 } }, memory: { a: "1", b: "2" } };
      const r = await next("state.json.n++; delete state.json.old; context.json.tried = true; context.memory.a = { x: 1 }; delete context.memory.b; return { ...state, json: { more: 4 } }", kept);
      assert.deepEqual([r.same, r.changed, JSON.parse(r.json), JSON.parse(r.contexts), r.memory], [true, true, { n: 2, kept: 3, more: 4 }, { critic: { seen: 1 }, main: { tried: true } }, { a: '{"x":1}', b: "" }]);
      const f = await next('return { name: "b", context: "try", history: { fork: "critic" }, input: contexts.main.memory.a }', kept);
      assert.deepEqual([JSON.parse(f.contexts), f.setup.input, f.changed], [{ critic: { seen: 1 }, try: { seen: 1 } }, "1", true]);
      assert.equal((await next('state.name = "b"; return state')).same, false);
    }),
    is("another state, with all its parts", async () => {
      const r = await next('return { name: "b", context: "critic", history: { fork: "main" }, system: "S", base: false, profile: "p", tools: ["read_*"], input: "I", run: "make", spawn: { prompt: "P", title: "T" }, ask: "Q?", calls: [{ tool: "note_set", input: { text: "x" } }] }');
      const { calls, ...setup } = r.setup;
      assert.deepEqual(setup, { name: "b", context: "critic", history: "fork:main", system: "S", base: false, profile: "p", tools: ["read_*"], input: "I" });
      assert.deepEqual(calls.map((c) => [c.name, JSON.parse(c.input)]).map(([n, { _reason, ...i }]) => [n, i, /state b .* m /.test(_reason)]), [["shell", { script: "make" }, true], ["task_spawn", { prompt: "P", title: "T" }, true], ["note_set", { text: "x" }, true], ["ask", { question: "Q?" }, true]]);
    }),
    is("the end, well or not", async () => {
      assert.deepEqual((({ done, report }) => [done, report])(await next('return { done: true, report: "R" }')), [true, "R"]);
      assert.equal((await next('return { failed: "no" }')).failed, "no");
    }),
    is("what it sees: only answers of this state, failures, JSON, results and every context", async () => {
      const call = [{ id: "a", name: "shell", input: '{"script":"x"}' }];
      const events = [say(1, "user", "go"), say(2, "assistant", "old answer"), say(3, "state", ""), say(4, "assistant", "", { calls: call }), say(5, "tool_result", "bad", { error: true }), say(6, "assistant", "", { calls: call }), say(7, "tool_result", "bad", { error: true }), say(8, "action", "3 pass", { name: "shell" }), say(9, "assistant", "x", { context: "critic" })];
      const look = "return { done: true, report: JSON.stringify([context.last, context.failures, results, contexts.critic.events.length, contexts.main.events[3].calls[0].input.script, context.messages]) }";
      assert.deepEqual(JSON.parse((await next(look, { events, since: 3 })).report), [{ text: "", calls: [{ id: "a", name: "shell", input: { script: "x" } }], finished: false, json: null }, 2, [{ tool: "shell", ok: true, text: "3 pass" }], 1, "x", []]);
      const told = [...events.slice(0, 3), say(4, "assistant", 'so:\n```json\n{"ok":true}\n```')];
      assert.deepEqual(JSON.parse((await next("return { done: true, report: JSON.stringify([context.last.finished, context.last.json]) }", { events: told, since: 3 })).report), [true, { ok: true }]);
      assert.equal((await next("return { done: true, report: String(context.last.finished) + context.last.text }", { events: told.slice(0, 3), since: 3 })).report, "false");
    }),
    is("mistakes are named, with their line", async () => {
      for (const [body, why] of [["return", /has to return a state/], ['return { nam: "x" }', /no field nam/], ["return {}", /needs a name/], ["\nthrow new Error('oh')", /^oh \(line 3\)/], ["nope()", /ReferenceError: nope.*line 2/], ['return { name: "b", context: "a b" }', /context's name/], ['return { name: "b", history: "x" }', /history is/], ['return { name: "b", tools: "x" }', /tools is a list/], ['return { name: "b", json: 1 }', /state.json has to be/], ['context.json = [1]; return state', /json has to be an object/]]) assert.match((await next(body)).problem, why);
      assert.match((await runState(job("export default 1"))).problem, /export default function/);
      assert.match((await runState(job("export default () => {\n  return {;\n}"))).problem, /SyntaxError.*line 2/);
    }),
    is("it can't do anything itself, nor keep anything", async () => {
      assert.match((await runState(job('import fs from "node:fs"; export default () => ({})'))).problem, /can't import/);
      assert.match((await next('return import("node:fs").then(() => state)')).problem, /can't import/);
      const about = await next("return { done: true, report: [typeof process, typeof require, typeof fetch].join() }");
      assert.equal(about.report, "undefined,undefined,function");
      // Even out of the box in the box, nothing is allowed.
      assert.match((await next('const p = console.log.constructor("return process")(); return { done: true, report: p.getBuiltinModule("node:fs").readFileSync("/etc/passwd", "utf8") }')).problem, /restricted/);
      assert.match((await next('const p = console.log.constructor("return process")(); return { done: true, report: String(p.getBuiltinModule("node:child_process").execSync("id")) }')).problem, /restricted/);
      assert.match((await next("while (true);", {}, 500)).problem, /longer than/);
      assert.deepEqual((await next('console.log("a", { b: 1 }); return state')).log, ['a {"b":1}']);
    }),
    is("fetch goes to the internet and nowhere else, and waiting is not working", async () => {
      let asked = 0;
      const server = http.createServer((q, r) => { asked++; r.end("x"); });
      const port = await new Promise((r) => server.listen(0, () => r(server.address().port)));
      for (const host of ["127.0.0.1", "localhost", "2130706433", "[::1]", "[::ffff:127.0.0.1]", "0.0.0.0"]) assert.match((await next(`await fetch("http://${host}:${port}/"); return state`.replace("await fetch", "return fetch").replace("; return state", ".then(() => state)"))).problem, /is not on the internet/, host);
      server.close();
      assert.equal(asked, 0);
      for (const a of ["10.1.2.3", "192.168.1.1", "172.20.0.1", "100.64.1.1", "169.254.169.254", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::", "nonsense"]) assert.equal(isPublic(a), false, a);
      for (const a of ["1.1.1.1", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPublic(a), true, a);
      assert.match((await next('return fetch("file:///etc/passwd").then(() => state)')).problem, /http:/);
      const slow = http.createServer((q, r) => setTimeout(() => r.end('{"a":1}'), 2500));
      const at = await new Promise((r) => slow.listen(0, "127.0.0.1", () => r(slow.address().port)));
      const wait = `export default async () => ({ done: true, report: JSON.stringify(await (await fetch("http://127.0.0.1:${at}/")).json()) })`;
      const [paused, cut] = await Promise.all([runState(job(wait, { local: true }), 2000), runState(job(wait, { local: true }), 2000, 500)]);
      assert.deepEqual([paused.report, paused.problem], ['{"a":1}', undefined]);
      assert.match(cut.problem, /longer than 0.5 seconds for the internet/);
      slow.close();
      // A replay is no place for requests.
      const tried = await runState({ ...job('export default () => fetch("https://example.com")'), replay: true });
      assert.match(tried.steps[0].problem, /no fetch while/);
    }),
    is("a conversation is replayed", async () => {
      const script = 'export default ({ state, context }) => state.name === "start" ? { name: "fix" } : !context.last.finished ? state : state.name === "fix" ? { name: "review", context: "critic", input: context.last.text } : { done: true, report: "R" }';
      const events = [say(1, "user", "go"), say(2, "assistant", "", { calls: [{ id: "a", name: "shell", input: "{}" }] }), say(3, "tool_result", "x"), say(4, "assistant", "fixed"), say(5, "user", "more"), say(6, "assistant", "LGTM")];
      const r = await runState({ ...job(script, { events }), replay: true });
      assert.deepEqual(r.steps.map((s) => [s.after, s.from, s.to, s.done, s.input]), [[1, "start", "fix", false, ""], [4, "fix", "review", false, "fixed"], [6, "review", "", true, ""]]);
    }),
  ]);
});
