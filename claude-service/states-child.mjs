// Runs one call of a state machine's function, in a process of its own that may touch nothing; see
// states.mjs. The script can't import anything, and keeps nothing between calls but what it puts into
// state.json, a context's json and the working memory, which pleico stores with the state.
import vm from "node:vm";
import { isDeepStrictEqual } from "node:util";
import { guardSockets, makeFetch } from "./states-net.mjs";

const FIELDS = ["name", "context", "history", "system", "base", "profile", "tools", "input", "ask", "run", "spawn", "critic", "calls", "json", "done", "failed", "report"];
const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const plain = (v) => JSON.parse(JSON.stringify(v));
const text = (v, what) => { if (v !== undefined && typeof v !== "string") throw new Error(`${what} has to be text`); return v; };
const parsed = (input) => { try { return JSON.parse(input); } catch { return input; } };

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const stored = (v, what) => { if (v !== undefined && !isObject(v)) throw new Error(`${what} has to be an object`); return plain(v ?? {}); };

/**
 * What a function gets to see of a conversation, from its events. `since`: the event with which the state
 * began. `kept`: what it has stored, {json, contexts, memory}.
 */
export function view(events, state, kept, task, since) {
  const contexts = {};
  for (const e of events) {
    if (!["user", "assistant", "tool_result", "compact", "notice", "error", "action", "state"].includes(e.kind)) continue;
    (contexts[e.context] ??= { events: [] }).events.push(e);
  }
  const at = state.context ?? "main";
  contexts[at] ??= { events: [] };
  const memory = structuredClone(kept.memory);
  for (const [name, c] of Object.entries(contexts)) {
    c.json = structuredClone(kept.contexts[name] ?? {});
    c.memory = memory;
    const talk = c.events.filter((e) => ["user", "assistant", "tool_result"].includes(e.kind)), now = talk.filter((e) => e.id > since);
    const answer = now.findLast((e) => e.kind === "assistant");
    c.messages = now.filter((e) => e.kind === "user").map((e) => ({ text: e.text, from: e.from }));
    // Only of this state: what was answered the last time it was in it must not count again.
    c.last = {
      text: answer?.text ?? "", calls: answer?.calls ?? [], finished: !!answer && now.at(-1) === answer && !answer.calls.length,
      get json() { return lastJson(answer?.text ?? ""); },
    };
    c.failures = 0;
    for (const e of now.toReversed()) { if (e.kind === "user" || (e.kind === "tool_result" && !e.error)) break; if (e.kind === "tool_result") c.failures++; }
    c.tokens = talk.findLast((e) => e.kind === "assistant")?.tokens ?? 0;
  }
  const results = events.filter((e) => e.kind === "action" && e.id > since).map((e) => ({ tool: e.name, ok: !e.error, text: e.text }));
  return { state: { ...structuredClone(state), json: structuredClone(kept.json) }, task, contexts, context: contexts[at], results };
}

/** The last JSON in an answer: in a fence, or the whole of it. */
function lastJson(answer) {
  for (const body of [...answer.matchAll(/```(?:json)?\s*\n([^]*?)```/g)].map((m) => m[1]).reverse().concat(answer)) try { return JSON.parse(body); } catch { /* not this one */ }
  return null;
}

function calls(machine, r) {
  const why = `The state ${r.name} of the state machine ${machine} does this`;
  const call = (tool, input) => ({ name: tool, input: JSON.stringify({ _reason: why, ...input }) });
  return [
    ...list(r.run).map((v) => call("shell", typeof v === "string" ? { script: v } : v)),
    ...list(r.spawn).map((v) => call("task_spawn", typeof v === "string" ? { prompt: v } : v)),
    ...list(r.critic).map((v) => call("critic_ask", v === true ? {} : typeof v === "string" ? { text: v } : v)),
    ...list(r.calls).map((v) => { if (typeof v?.tool !== "string") throw new Error("calls has objects with a tool and its input"); return call(v.tool, v.input ?? {}); }),
    ...list(r.ask).map((v) => call("ask", typeof v === "string" ? { question: v } : v)),
  ];
}

/** What was stored, after a call: changed in place in what it was `given`, or returned as `json`. */
function storage(given, returned, kept) {
  const contexts = { ...kept.contexts }, memory = {};
  for (const [name, c] of Object.entries(given.contexts)) {
    const json = stored(c.json, "a context's json");
    if (Object.keys(json).length || contexts[name]) contexts[name] = json;
  }
  const from = returned.history?.fork;
  if (from && contexts[from]) contexts[returned.context ?? given.state.context ?? "main"] = contexts[from];
  const notes = stored(given.context.memory, "the working memory");
  for (const name of new Set([...Object.keys(kept.memory), ...Object.keys(notes)])) {
    const value = notes[name] === undefined || notes[name] === null ? "" : typeof notes[name] === "string" ? notes[name] : JSON.stringify(notes[name]);
    if (value !== (kept.memory[name] ?? "")) memory[name] = value;
  }
  return { json: { ...stored(given.state.json, "state.json"), ...stored(returned.json, "state.json") }, contexts, memory };
}

/** What came back, checked, and in the form that pleico stores. */
export function settle(machine, returned, given, state, kept) {
  if (!isObject(returned)) throw new Error("next() has to return a state; return the one it got to stay in it");
  const r = plain(returned), unknown = Object.keys(r).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw new Error(`a state has no field ${unknown.join(", ")}; there are ${FIELDS.join(", ")}`);
  const now = storage(given, r, kept);
  const out = { same: false, done: r.done === true, failed: text(r.failed, "failed") ?? "", report: text(r.report, "report") ?? "", json: JSON.stringify(now.json), contexts: JSON.stringify(now.contexts), memory: now.memory, changed: !isDeepStrictEqual([now.json, now.contexts], [kept.json, kept.contexts]) };
  delete r.json;
  const name = r.name ?? state.name, context = r.context ?? state.context ?? "main";
  const none = { name, context, history: "", system: null, base: null, profile: null, tools: null, input: "", calls: [] };
  if (out.done || out.failed) return { ...out, state: JSON.stringify(state), setup: none };
  if (isDeepStrictEqual(r, state)) return { ...out, same: true, state: JSON.stringify(state), setup: none };
  if (typeof r.name !== "string" || !r.name.trim()) throw new Error("a state needs a name");
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(context)) throw new Error("a context's name has letters, digits, - and _");
  const from = r.history?.fork;
  if (r.history !== undefined && !["clear", "summary"].includes(r.history) && !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(from ?? "")) throw new Error('history is "clear", "summary" or {fork: CONTEXT}');
  if (r.tools !== undefined && !(Array.isArray(r.tools) && r.tools.every((t) => typeof t === "string"))) throw new Error("tools is a list of names, in which * stands for anything");
  if (r.base !== undefined && typeof r.base !== "boolean") throw new Error("base is true or false");
  return {
    ...out, state: JSON.stringify({ ...r, context }),
    setup: {
      name, context, history: from ? `fork:${from}` : r.history ?? "", system: text(r.system, "system") ?? null, base: r.base ?? null,
      profile: text(r.profile, "profile") ?? null, tools: r.tools ?? null, input: text(r.input, "input") ?? "", calls: calls(machine, r),
    },
  };
}

/** Node says in which line a script is wrong, but not for a module. */
function located(error, script) {
  try { new vm.Script(script.replace(/^export default /m, "0, ").replace(/^export /gm, ""), { filename: "script" }); } catch (e) { if (e.message === error.message) return e; }
  return error;
}

async function load(script, log, fetch) {
  const say = (...a) => { if (log.length < 100) log.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ").slice(0, 2000)); };
  const context = vm.createContext({ console: { log: say, info: say, warn: say, error: say }, fetch, URL, URLSearchParams, TextEncoder, TextDecoder });
  let module;
  try { module = new vm.SourceTextModule(script, { context, identifier: "script", importModuleDynamically: () => { throw new Error("a state machine can't import anything"); } }); } catch (e) { throw located(e, script); }
  await module.link((name) => { throw new Error(`a state machine can't import anything, such as ${name}`); });
  await module.evaluate();
  if (typeof module.namespace.default !== "function") throw new Error("the script needs `export default function next({ state, context, contexts, results, task })`");
  return module.namespace.default;
}

const read = (events) => events.map((e) => ({ ...e, ...(e.calls && { calls: e.calls.map((c) => ({ ...c, input: parsed(c.input) })) }) }));

async function once({ machine, script, events, state, task, since, local, json, contexts, memory }, log) {
  const kept = { json, contexts, memory };
  // Only a test has a server of its own on this machine.
  guardSockets(local ? () => true : undefined);
  const next = await load(script, log, makeFetch((n) => process.send({ busy: n }))), given = view(read(events), state, kept, task, since);
  return settle(machine, await next(given), given, state, kept);
}

/** Goes through a conversation as if the function had been there: what would it have done before each request? */
async function replay({ machine, script, events: stored, task, json }, log) {
  const next = await load(script, log, async () => { throw new Error("there is no fetch while a script is only tried"); }), steps = [], events = read(stored).filter((e) => !["state", "action"].includes(e.kind));
  let state = { name: "start", context: "main" }, kept = { json: json ?? {}, contexts: {}, memory: {} }, since = 0, entered = "main", idle = 0;
  // Before each request, and after each finished answer.
  const stops = events.flatMap((e, i) => (i > 0 && (e.kind === "assistant" || (events[i - 1].kind === "assistant" && !events[i - 1].calls?.length)) ? [i] : [])).concat(events.length);
  for (const stop of stops) {
    // All that was said counts as said in the context that it would have been in.
    const seen = events.slice(0, stop).map((e) => ({ ...e, context: entered }));
    let r;
    try { const given = view(seen, state, kept, task, since); r = settle(machine, await next(given), given, state, kept); } catch (e) { steps.push({ after: seen.at(-1)?.id ?? 0, from: state.name, problem: words(e) }); break; }
    kept = { json: JSON.parse(r.json), contexts: JSON.parse(r.contexts), memory: { ...kept.memory, ...r.memory } };
    if (r.same) { idle++; continue; }
    steps.push({ after: seen.at(-1)?.id ?? 0, from: state.name, to: r.done ? "" : r.setup.name, done: r.done, failed: r.failed, report: r.report, context: r.setup.context, input: r.setup.input, calls: r.setup.calls, stayed: idle });
    if (r.done || r.failed || steps.length >= 200) break;
    [state, since, entered, idle] = [JSON.parse(r.state), seen.at(-1)?.id ?? 0, r.setup.context, 0];
  }
  return { steps, stayed: idle };
}

/** An error in words: what, and where in the script. */
const words = (e) => {
  const at = /script:(\d+)(?::(\d+))?/.exec(e?.stack ?? "");
  return `${e?.name && e.name !== "Error" ? `${e.name}: ` : ""}${e?.message ?? e}${at ? ` (line ${at[1]})` : ""}`;
};

if (process.send) process.once("message", async (job) => {
  const log = [];
  let answer;
  try { answer = await (job.replay ? replay : once)(job, log); } catch (e) { answer = { problem: words(e) }; }
  process.send({ ...answer, log }, () => process.exit(0));
});
