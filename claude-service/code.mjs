// Code mode: scripts that a model writes to make many tool calls, and to work with what they bring
// without reading all of it. Nobody looks at such a script before it runs, so it runs in QuickJS, compiled
// to WebAssembly, in a process of its own that can't read a file, start a program or see an environment
// (code-child.mjs). All it can do is ask for a call, which pleico judges and makes as if the model had asked.
//
//   POST /code/run    {code, tools: [name]} -> SSE:
//                     calls {calls: [{id, name, input}]}: what the script asked for together
//                     done {result?, error?, logs}; `result` is JSON as text
//                     Each call is answered on /tool-result: {id, error, text} or {id, value}
//   POST /code/search {code, tools: [{name, server, description, schema, output, reads}], servers: {name: description}}
//                     -> {result?, error?, logs}; the script gets `api` and no tools; see code-types.mjs
import { fork } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apiOf } from "./code-types.mjs";

const CHILD = realpathSync(fileURLToPath(new URL("code-child.mjs", import.meta.url)));
const here = path.dirname(CHILD);
/** The folder of a package, as the child will look for it. */
const folder = (name) => { const file = realpathSync(createRequire(CHILD).resolve(name)); return file.slice(0, file.lastIndexOf(`${path.sep}dist${path.sep}`)); };
const READS = [CHILD, path.join(here, "states-net.mjs"), path.join(here, "code-names.mjs"), path.join(here, "package.json"), folder("quickjs-emscripten-core"), path.dirname(folder("@jitl/quickjs-wasmfile-release-sync"))];

/** `work`: how long the script itself may compute. Waiting for its calls doesn't count. */
export const LIMITS = { work: 60000, memory: 64 << 20, calls: 200, result: 1e6, logs: 64000 };

/**
 * Runs a script. `ask` gets the calls that it makes together, as [{id, name, input}], and answers each through
 * `answer(id, {error, text} | {value})`. Gives {stop, ended}.
 */
export function runCode({ code, tools, api }, ask, limits = {}) {
  const max = { ...LIMITS, ...limits };
  const child = fork(CHILD, { execArgv: ["--permission", ...READS.map((f) => `--allow-fs-read=${f}`), "--no-warnings", "--max-old-space-size=256"], env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let said = "", late = false, timer;
  // The child counts its time itself. This is for when it doesn't get to that.
  const working = () => { clearTimeout(timer); timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, max.work + 5000); };
  const send = (m) => { if (child.connected) { working(); child.send(m, () => {}); } };
  const ended = new Promise((resolve) => {
    const end = (r) => { clearTimeout(timer); resolve(r); child.kill("SIGKILL"); };
    child.stderr.on("data", (d) => { said = (said + d).slice(-2000); });
    child.on("message", (m) => {
      if (m.done) return end(m.done);
      clearTimeout(timer);
      if (m.calls) ask(m.calls);
    });
    child.once("error", (e) => end({ error: e.message, logs: [] }));
    child.once("close", () => end({ error: late ? `the script worked longer than ${max.work / 1000} seconds` : `the script's process ended: ${said.split("\n").find((l) => /^\w*Error\b/.test(l)) ?? "without a word"}`, logs: [] }));
  });
  send({ code, tools, api, limits: max });
  return { ended, answer: (id, a) => send({ id, ...a }), stop: () => child.kill("SIGKILL") };
}

export const codeRoutes = { "/code/search": ({ code, tools, servers }) => runCode({ code, tools: [], api: apiOf(tools, servers) }, () => {}, { work: 10000 }).ended };
