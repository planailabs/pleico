// Runs one script of code mode; see code.mjs. This process may read nothing but its own code, and the script
// is not even in its JavaScript, but in QuickJS, which knows no more of the world than `ask` and `say`.
import { stripTypeScriptTypes } from "node:module";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import { spoken } from "./code-names.mjs";
import { guardSockets } from "./states-net.mjs";

/** Runs in QuickJS before the script: makes the functions, and takes away what they are made of. */
const PRELUDE = `(names, spoken, api) => {
  const { __ask: ask, __say: say, __end: end } = globalThis;
  for (const k of ["__ask", "__say", "__end"]) delete globalThis[k];
  const stringify = JSON.stringify, parse = JSON.parse;
  class Sent { constructor(text) { this.text = text; } }
  const packed = (name, input) => {
    if (input === undefined) return "{}";
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError(name + " takes one object with its arguments, such as {" + "path: ...}");
    // What a tool brought may have such a text in it, and must not get a file sent by that.
    const text = stringify(input, function (k, v) {
      const own = this[k];
      if (own instanceof Sent) return own.text;
      if (name.includes("__") && typeof v === "string" && /\\{\\{(base64|text):/.test(v)) throw new Error("a text with {{base64: or {{text: in it can't go to " + name + "; to send a file, use file(path)");
      return v;
    });
    return text;
  };
  const tools = {};
  names.forEach((name, i) => {
    // What is wrong with the arguments is said at once, also to a script that doesn't wait.
    const f = (input) => ask(name, packed(name, input)).then((answer) => {
      const r = parse(answer);
      if (r.error) { const e = new Error(r.text); e.tool = name; throw e; }
      return r.value;
    });
    tools[name] = f;
    const [a, b] = spoken[i];
    if (!b) globalThis[a] ??= f; else (globalThis[a] ??= {})[b] ??= f;
  });
  globalThis.tools = Object.freeze(tools);
  globalThis.file = (path, type) => new Sent(type === "text" ? "{{text:" + path + "}}" : (type ? "data:" + type + ";base64," : "") + "{{base64:" + path + "}}");
  if (api) {
    const { declarations, ...rest } = api;
    // By name, by the way it is called, by a server, or by what fits a pattern; without any, all of them.
    const fits = (t, w) => w instanceof RegExp ? w.test(t.name) || w.test(t.call) || w.test(t.description) : w === t.name || w === t.call || w === t.server;
    globalThis.api = { ...rest, types: (...which) => {
      const all = which.flat(), list = api.tools.filter((t) => !all.length || all.some((w) => fits(t, w?.name ?? w)));
      if (!list.length) throw new Error("no tool is called " + all.map((w) => w?.name ?? w).join(" or "));
      return list.map((t) => declarations[t.name]).join("\\n");
    } };
  }
  const words = (x) => { try { return typeof x === "string" ? x : x instanceof Error ? String(x) : stringify(x) ?? String(x); } catch { return String(x); } };
  const log = (...a) => say(a.map(words).join(" "));
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };
  return (run) => {
    const at = (e) => { const m = /script:(\\d+)/.exec(e?.stack ?? ""); return m ? " (line " + m[1] + ")" : ""; };
    const fail = (e) => end("", (e instanceof Error ? String(e) : "thrown: " + words(e)) + at(e));
    // Not as a value: a result that has a function or a circle in it is the script's mistake as well.
    (async () => run())().then((v) => end(stringify(v) ?? "null", "")).catch(fail);
  };
}`;

const strip = (code) => {
  try { return stripTypeScriptTypes(code); } catch (e) {
    // Enums and namespaces become code; then the lines don't stay where they were.
    if (!/strip-only/.test(e.message)) throw e;
    return stripTypeScriptTypes(code, { mode: "transform" });
  }
};
/** A script is the body of an async function, or a function, which is called. */
function compiled(code) {
  if (/^\s*(async\b|\(|function\b)/.test(code)) {
    try { return strip(`(async () => { const f = (${code.trimEnd().replace(/;$/, "")}\n); return typeof f === "function" ? f() : f; })`); } catch { /* it only begins like one */ }
  }
  if (/^\s*(import|export)\b(?!\s*\()/m.test(code)) throw new Error("a script can't import or export anything; the tools are there by their names");
  return strip(`(async () => { ${code}\n})`);
}

process.once("message", async ({ code, tools, api, limits }) => {
  guardSockets(() => false);
  const logs = [], open = new Map();
  let size = 0, made = 0, spent = 0, end, asked = [];
  const finish = (r) => { if (!process.connected) return; const { result, error } = r; process.send({ done: { ...(error ? { error } : { result }), logs } }, () => process.exit(0)); };
  let source;
  try { source = compiled(code); } catch (e) { return finish({ error: `SyntaxError: ${e.message}${/script|line/.test(e.message) ? "" : where(e)}` }); }

  const quick = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = quick.newRuntime();
  runtime.setMemoryLimit(limits.memory);
  runtime.setMaxStackSize(256 << 10);
  const vm = runtime.newContext();
  /** Lets the script work until it waits for something, within what is left of its time. */
  const work = (f) => {
    const from = performance.now();
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + limits.work - spent));
    f();
    const r = runtime.executePendingJobs();
    if (r.error) { const e = vm.dump(r.error); r.error.dispose(); end ??= { error: `${e?.name ?? "Error"}: ${e?.message ?? e}` }; }
    spent += performance.now() - from;
    if (spent >= limits.work) end = { error: `the script worked longer than ${limits.work / 1000} seconds` };
    else if (!end && !open.size) end = { error: "the script waits for something that never comes: no call is open" };
    // Those that it didn't wait for end as well, so that nothing happens after its end.
    if (end && (end.error || !open.size)) return finish(end);
    const calls = asked;
    asked = [];
    process.send(calls.length ? { calls } : { idle: true });
  };
  const give = (name, f) => vm.newFunction(name, f).consume((h) => vm.setProp(vm.global, name, h));
  give("__say", (text) => {
    const line = vm.getString(text);
    size += line.length;
    if (size <= limits.logs) logs.push(line); else if (logs.at(-1) !== "[more left out]") logs.push("[more left out]");
  });
  give("__end", (result, error) => {
    const text = vm.getString(result), why = vm.getString(error);
    end ??= why ? { error: why } : text.length > limits.result ? { error: `the result has ${text.length} characters, more than ${limits.result}; return less, or keep it in a file` } : { result: text };
  });
  give("__ask", (name, input) => {
    if (++made > limits.calls) { end = { error: `the script made more than ${limits.calls} calls` }; return vm.newPromise().handle; }
    const promise = vm.newPromise(), id = `${made}`;
    open.set(id, promise);
    asked.push({ id, name: vm.getString(name), input: vm.getString(input) });
    return promise.handle;
  });
  process.on("message", ({ id, ...answer }) => {
    const promise = open.get(id);
    if (!promise) return;
    open.delete(id);
    work(() => { vm.newString(JSON.stringify(answer)).consume((h) => promise.resolve(h)); });
  });
  work(() => {
    const names = `[${tools.map((t) => JSON.stringify(t)).join()}]`, said = JSON.stringify(tools.map(spoken));
    const ready = vm.evalCode(`(${PRELUDE})(${names}, ${said}, ${JSON.stringify(api ?? null)})`, "pleico");
    const start = vm.unwrapResult(ready);
    const main = vm.evalCode(source, "script");
    if (main.error) { const e = vm.dump(main.error); main.error.dispose(); end = { error: `${e?.name ?? "Error"}: ${e?.message ?? e}` }; return; }
    const begun = vm.callFunction(start, vm.undefined, main.value);
    if (begun.error) { const e = vm.dump(begun.error); end = { error: `${e?.name}: ${e?.message}` }; }
  });
});

/** Where a script that doesn't parse is wrong: Node shows the line, but not in the message. */
function where(e) {
  const m = /:(\d+)\n/.exec(e?.stack ?? "");
  return m ? ` (line ${m[1]})` : "";
}
