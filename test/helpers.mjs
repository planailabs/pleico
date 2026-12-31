// Shared by the end-to-end tests: fake providers, and a pleico server with its own state.
import { setMaxListeners } from "node:events";
import { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, rmdirSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createService } from "../claude-service/server.mjs";
import { createMcp } from "../claude-service/mcp.mjs";
import { createPush } from "../claude-service/push.mjs";
import { createSpeech } from "../claude-service/speech.mjs";

export const bin = process.env.PLEICO_BIN ?? assert.fail("set PLEICO_BIN to a built pleico");
const share = path.resolve(import.meta.dirname, "..");
export const cleanups = [];
setMaxListeners(0, process); // one for each reserved port
after(() => { for (const f of cleanups.reverse()) f(); });

export const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const REVIEWER = "You are the safety reviewer";

/**
 * Not from the range the system hands out by itself, and reserved by a folder, because between looking
 * and listening another test could take it, and then both would talk to one server.
 */
export async function freePort() {
  const kept = path.join(tmpdir(), "pleico-test-ports");
  mkdirSync(kept, { recursive: true });
  for (;;) {
    const port = 11000 + Math.floor(Math.random() * 9000), mine = path.join(kept, String(port));
    try { mkdirSync(mine); } catch {
      // Left by a run that was killed.
      try { if (Date.now() - statSync(mine).mtimeMs > 600000) rmdirSync(mine); } catch { /* somebody else did */ }
      continue;
    }
    process.once("exit", () => { try { rmdirSync(mine); } catch { /* gone already */ } });
    const s = http.createServer();
    if (!(await new Promise((r) => { s.once("error", () => r(false)); s.listen(port, "127.0.0.1", () => r(true)); }))) continue;
    await new Promise((r) => s.close(r));
    return port;
  }
}

/** A provider that answers each request with what `script(body, n)` returns. With `breaks` on that, the connection is cut at its end. */
export async function fakeProvider(script) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    // Whoever asked may have been killed in the middle of it.
    try { for await (const c of req) raw += c; } catch { return; }
    if (!req.complete || !raw) return;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, headers: req.headers, body });
    const answer = script(body, requests.length);
    if (answer.status) return res.writeHead(answer.status, answer.headers).end(JSON.stringify(answer.error ?? {}));
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of answer) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    if (answer.breaks) return res.write(": the end\n\n", () => res.destroy());
    res.end();
  });
  const port = await listen(server);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${port}`, requests };
}

/** `unsigned`: the reply was cut off in the middle of its thought. */
export function anthropic({ thinking, unsigned, text, tool, tools = tool ? [tool] : [], tokens = 100, stop }) {
  const out = [{ type: "message_start", message: { usage: { input_tokens: tokens, cache_read_input_tokens: 0 } } }];
  let index = 0;
  const block = (start, ...deltas) => {
    out.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) out.push({ type: "content_block_delta", index, delta });
    out.push({ type: "content_block_stop", index: index++ });
  };
  if (thinking) block({ type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking }, ...(unsigned ? [] : [{ type: "signature_delta", signature: "SIG" }]));
  // A long one letter by letter would take seconds.
  if (text) block({ type: "text", text: "" }, ...(text.length > 5000 ? text.match(/[^]{1,50}/gu) : [...text]).map((t) => ({ type: "text_delta", text: t })));
  for (const tool of tools) {
    const json = typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input);
    block({ type: "tool_use", id: tool.id ?? "toolu_1", name: tool.name, input: {} }, { type: "input_json_delta", partial_json: json.slice(0, 5) }, { type: "input_json_delta", partial_json: json.slice(5) });
  }
  out.push({ type: "message_delta", delta: { stop_reason: stop ?? (tools.length ? "tool_use" : "end_turn") }, usage: { output_tokens: 5 } }, { type: "message_stop" });
  return out;
}

export const verdict = (decision, reason = "because") => anthropic({ text: JSON.stringify({ decision, reason }) });
export const isReview = (body) => (body.system?.[0]?.text ?? body.instructions ?? "").startsWith(REVIEWER);

/** The Node service, in this process, with a state folder that `start` can use as well. */
export async function startService(query, speechOptions) {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-e2e-"));
  const mcp = createMcp(path.join(root, "state")), speech = createSpeech(path.join(root, "state"), speechOptions);
  const service = createService({ token: "tok", query, claudePath: () => "/bin/true", mcp, push: createPush(path.join(root, "state")), speech });
  const port = await listen(service);
  cleanups.push(() => { mcp.close(); speech.close(); service.closeAllConnections(); service.close(); rmSync(root, { recursive: true, force: true }); });
  return { PLEICO_CLAUDE_URL: `http://127.0.0.1:${port}`, PLEICO_CLAUDE_TOKEN: "tok", PLEICO_DATA: path.join(root, "state") };
}

/** Ends the turns and jobs of a state folder; they outlive their server by design. */
export function endAll(state) {
  let names = [];
  try { names = readdirSync(path.join(state, "run")); } catch {}
  for (const n of names) if (n.endsWith(".pid")) try { process.kill((n === "serve.pid" ? 1 : -1) * Number(readFileSync(path.join(state, "run", n), "utf8")), "SIGKILL"); } catch {}
}

/** Removes a test's folder. What was just starting has no .pid yet and still writes, so it is looked for again. */
export function clear(root, state) {
  for (let i = 0; ; i++) {
    endAll(state);
    try { return rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); } catch (e) { if (i > 50) throw e; }
  }
}

/** Starts `pleico serve` with its own state and workspace. `change` edits its configuration first. */
export async function start(env, change, behindLogin = false, program = bin) {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-e2e-"));
  const workspace = path.join(root, "work");
  mkdirSync(workspace);
  const port = await freePort(), state = env.PLEICO_DATA ?? path.join(root, "state");
  const child = spawn(program, ["serve"], {
    env: { PATH: process.env.PATH, HOME: root, PLEICO_DATA: path.join(root, "state"), PLEICO_SHARE: share, PLEICO_PORT: String(port), ANTHROPIC_API_KEY: "secret-a", OPENAI_API_KEY: "secret-o", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  child.stderr.on("data", (d) => { said = (said + d).slice(-4000); if (process.env.DEBUG) process.stderr.write(d); });
  cleanups.push(() => { child.kill("SIGKILL"); clear(root, state); });
  const base = `http://127.0.0.1:${port}`;
  // A bare "fetch failed" says nothing: name the reason, and how the server is.
  const request = async (p, options) => {
    try { return await fetch(base + p, options); } catch (e) {
      throw new Error(`${options?.method ?? "GET"} ${p}: ${e.cause?.code ?? ""} ${e.cause?.message ?? e.message}; the server ${child.exitCode ?? child.signalCode ?? "runs"}, and said: ${said}`, { cause: e });
    }
  };
  for (let i = 0; ; i++) {
    // Else the one that answers could be another test's, which got the port first.
    if (child.exitCode !== null) assert.fail(`the server ended with ${child.exitCode}: ${said}`);
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
    if (i > 100) assert.fail("the server did not start");
    await sleep(50);
  }
  const get = async (p) => {
    const r = await (await request(p)).json();
    // Where a task works and where to read about pleico is told to every one of them; few tests are about that.
    if (r.task && r.events) {
      const seen = r.events.map((e) => e.name !== "Where you work" && e.name !== "About pleico");
      r.events = r.events.filter((_, i) => seen[i]); r.numbers = r.numbers?.filter((_, i) => seen[i]);
    }
    // A message waits in the inbox for a moment; a turn that is about to start counts as running.
    if (r.task) r.running ||= r.task.messages.length > 0 && r.task.state !== "paused";
    return r;
  };
  const post = async (p, body = {}) => {
    const r = await request(p, { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const configure = async (f) => {
    const { config } = await get("/api/config");
    f(config, (name) => config.profiles.find((p) => p.name === name));
    const r = await post("/api/config", config);
    assert.equal(r.status, 200, r.error);
  };
  if (change) await configure(change);
  if (behindLogin) return { base, root, workspace, child };
  const { id } = await post("/api/chats", { workspace });
  const events = async () => (await get(`/api/chats/${id}/events/0`)).events;
  const until = async (what, ok) => {
    // On a busy machine all takes longer, so this gives up only once nothing new has happened for a while.
    for (let i = 0, n = 0; i < 250; i++) {
      const r = await get(`/api/chats/${id}/events/0`);
      if (r.events.length && ok(r)) return r.events;
      if (r.events.length !== n) { n = r.events.length; i = 0; }
      await sleep(60);
    }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(await events(), null, 1)}`);
  };
  const idle = () => until("the turn to end", (r) => !r.running && r.events.length > 1 && r.events.at(-1).kind !== "user");
  const say = async (text) => { assert.equal((await post(`/api/chats/${id}/messages`, { text })).status, 202); };
  return { state, base, get, post, configure, id, events, until, idle, say, workspace, root, child };
}

/** Runs a command of pleico: its exit status and what it printed. Nobody listens on port 1, so that it never talks to a pleico that isn't the test's. */
export function pleico(state, args, { input = "", env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const p = execFile(bin, args, { cwd, env: { PATH: process.env.PATH, HOME: path.dirname(state), PLEICO_DATA: state, PLEICO_PORT: "1", ...env } }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
}
