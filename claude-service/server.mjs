// Claude through the user's own subscription. The Agent SDK runs the model loop; every tool call
// is sent back over the open stream, and pleico answers it on /tool-result.
//
//   POST /turn         {model, effort, system, cwd, session, prompt, noCalls, tools} -> SSE:
//                      session {id} | text {text} | usage {tokens} | tool_call {id,name,input} | tool_calls {calls: [{id,name,input}]} | done {cut?} | failed {message, kind: "" | limit | full, until}
//                      A tool with `beside` may run beside others; such calls that come together are sent as one.
//   POST /tool-result  {id, text, error}
//
// It also looks after the MCP servers, for every provider; see mcp.mjs. Those are POST /mcp/*.
// It sends Web Push messages, POST /push/*; see push.mjs. It runs state machines, POST /states/*; see states.mjs.
// It runs the scripts of code mode, POST /code/*; see code.mjs.
// And it turns speech into text, POST /speech/*; see speech.mjs.
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { codeRoutes, runCode } from "./code.mjs";
import { createMcp, McpError } from "./mcp.mjs";
import { createPush } from "./push.mjs";
import { createSpeech } from "./speech.mjs";
import { stateRoutes } from "./states.mjs";

const DAY_MS = 24 * 3600 * 1000;
/** Claude Code starts the calls that may overlap one right after the other; so long after the last, no more come. */
const GATHER_MS = 40;

/** The SDK's own 300 MB copy of Claude Code is not installed; use the one on PATH. */
export function findClaude(env = process.env) {
  if (env.PLEICO_CLAUDE_BIN) return env.PLEICO_CLAUDE_BIN;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, "claude");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {}
  }
  throw new Error("Claude Code was not found. Install `claude` or set PLEICO_CLAUDE_BIN.");
}

/** Only the subscription may pay here: an API key in the environment would silently win over it. */
export function subscriptionEnv(env = process.env) {
  const { ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, OPENAI_API_KEY, PLEICO_CLAUDE_TOKEN, ...rest } = env;
  return { ...rest, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_AGENT_SDK_CLIENT_APP: "pleico" };
}

/**
 * pleico's tools as an in-process MCP server for the Agent SDK. The SDK's own helper wants Zod
 * schemas; this one passes JSON schemas through untouched, which MCP tools need.
 */
export function toolServer(tools, call) {
  const instance = new Server({ name: "pleico", version: "0.1.0" }, { capabilities: { tools: {} } });
  instance.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema, ...(t.beside && { annotations: { readOnlyHint: true } }), _meta: { "anthropic/alwaysLoad": true } })),
  }));
  instance.setRequestHandler(CallToolRequestSchema, (request) => call(request.params.name, request.params.arguments ?? {}));
  return { type: "sdk", name: "pleico", instance, timeout: DAY_MS };
}

export function contextTokens(usage) {
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * What the SDK's messages say about how a turn went. It recovers from much by itself, so only what comes
 * after the last sound reply counts. kind: "" | limit | full | cut; `failure` is empty once it ended well.
 */
export function follow(state, m) {
  const sound = { ...state, kind: "", until: 0 };
  if (m.type === "rate_limit_event") return m.rate_limit_info.status === "rejected" ? { ...state, kind: "limit", until: (m.rate_limit_info.resetsAt ?? 0) * 1000 } : state.kind === "limit" ? sound : state;
  if (m.type === "assistant") {
    if (!m.error) return sound;
    if (m.error === "max_output_tokens") return { ...sound, kind: "cut" };
    return ["rate_limit", "overloaded"].includes(m.error) ? { ...state, kind: "limit" } : sound;
  }
  if (m.type === "result") {
    const failure = m.subtype === "success" && !m.is_error ? "" : (m.result ?? m.errors?.join("; ") ?? m.subtype);
    return { ...state, failure, ...(m.terminal_reason === "prompt_too_long" && { kind: "full", until: 0 }) };
  }
  return state;
}

export function createService({ token, query = sdkQuery, claudePath = findClaude, mcp, push, speech }) {
  const pending = new Map();
  let open = 0;
  let onIdle = null;
  const want = Buffer.from(`Bearer ${token}`);

  async function turn(req, res) {
    const ask = await readJson(req);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const beat = setInterval(() => res.write(": waiting\n\n"), 15000);
    const abortController = new AbortController();
    const mine = new Set(), besides = new Set(ask.tools.filter((t) => t.beside).map((t) => t.name));
    let gathered = [], timer;
    const flush = () => {
      clearTimeout(timer);
      const calls = gathered;
      gathered = [];
      if (calls.length === 1) send("tool_call", calls[0]);
      else if (calls.length) send("tool_calls", { calls });
    };
    open++;
    res.on("close", () => {
      abortController.abort();
      for (const id of mine) pending.get(id)?.({ text: "The turn was stopped.", error: true });
    });

    const call = (name, input) =>
      new Promise((resolve) => {
        if (ask.noCalls) return resolve({ isError: true, content: [{ type: "text", text: "Tools are off for this message. Answer in text." }] });
        const id = randomUUID();
        mine.add(id);
        pending.set(id, ({ text, error }) => {
          pending.delete(id);
          mine.delete(id);
          resolve({ isError: error, content: [{ type: "text", text: text || "(no output)" }] });
        });
        if (!besides.has(name)) { flush(); send("tool_call", { id, name, input }); return; }
        gathered.push({ id, name, input });
        clearTimeout(timer);
        timer = setTimeout(flush, GATHER_MS);
      });

    try {
      const options = {
        abortController,
        model: ask.model,
        effort: ask.effort,
        // The session keeps the thinking itself; this is what people can read of it. The 4.5 models don't know this kind.
        ...(/-4-5/.test(ask.model) ? {} : { thinking: { type: "adaptive", display: "summarized" } }),
        systemPrompt: ask.system,
        cwd: ask.cwd,
        env: subscriptionEnv(),
        pathToClaudeCodeExecutable: claudePath(),
        includePartialMessages: true,
        // Nothing from the user's Claude Code setup, and none of its built-in tools.
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        // pleico compacts by itself.
        settings: { autoCompactEnabled: false },
        // Needs Claude Code 2.1.327 or newer.
        settingsDelivery: "initialize",
        persistSession: ask.tools.length > 0,
      };
      if (ask.tools.length > 0) {
        options.mcpServers = { pleico: toolServer(ask.tools, call) };
        // pleico judges each call itself before it runs.
        options.allowedTools = ["mcp__pleico__*"];
      }
      if (ask.session) options.resume = ask.session;
      if (ask.session && ask.noCalls) options.forkSession = true;

      let state = { failure: "Claude ended without a result.", kind: "", until: 0 }, thought = false;
      for await (const m of query({ prompt: ask.prompt, options })) {
        state = follow(state, m);
        if (m.type === "system" && m.subtype === "init") send("session", { id: m.session_id });
        else if (m.type === "stream_event" && m.event.type === "content_block_delta" && m.event.delta.type === "text_delta") send("text", { text: m.event.delta.text });
        else if (m.type === "stream_event" && m.event.type === "content_block_start" && m.event.content_block.type === "thinking") { if (thought) send("thinking", { text: "\n\n" }); }
        else if (m.type === "stream_event" && m.event.type === "content_block_delta" && m.event.delta.type === "thinking_delta") { if (m.event.delta.thinking) { thought = true; send("thinking", { text: m.event.delta.thinking }); } }
        else if (m.type === "assistant" && m.message?.usage) send("usage", { tokens: contextTokens(m.message.usage) });
      }
      if (state.kind === "cut") send("done", { cut: true });
      else if (state.failure) send("failed", { message: state.failure, kind: state.kind, until: state.until });
      else send("done", {});
    } catch (e) {
      if (!res.destroyed) send("failed", { message: String(e?.message ?? e) });
    } finally {
      clearInterval(beat);
      clearTimeout(timer);
      res.end();
      if (--open === 0) onIdle?.();
    }
  }

  /** A script. Whoever started it answers its calls like those of a turn. */
  async function code(req, res) {
    const ask = await readJson(req);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const beat = setInterval(() => res.write(": waiting\n\n"), 15000);
    const mine = new Set();
    open++;
    const run = runCode(ask, (calls) => send("calls", { calls: calls.map((c) => {
      const id = randomUUID();
      mine.add(id);
      pending.set(id, ({ text, error, value }) => { pending.delete(id); mine.delete(id); run.answer(c.id, error ? { error, text } : { value }); });
      return { id, name: c.name, input: JSON.parse(c.input) };
    }) }));
    res.on("close", run.stop);
    send("done", await run.ended);
    for (const id of mine) pending.delete(id);
    clearInterval(beat);
    res.end();
    if (--open === 0) onIdle?.();
  }

  const mcpRoutes = {
    "/mcp/list": () => mcp.list(),
    "/mcp/add": (b) => mcp.start.add(b),
    "/mcp/change": (b) => mcp.start.change(b),
    "/mcp/remove": (b) => mcp.remove(b.name),
    "/mcp/refresh": (b) => mcp.start.refresh(b.name),
    "/mcp/sign-in": (b) => mcp.start.signIn(b.name, b.redirect),
    "/mcp/finish": (b) => mcp.start.finish(b.query),
    "/mcp/enable": (b) => mcp.start.enable(b.name),
    "/mcp/disable": (b) => mcp.disable(b.name),
    "/mcp/call": (b) => mcp.call(b),
    "/push/key": () => push.key(),
    "/push/send": (b) => push.send(b),
    "/speech/status": () => speech.status(),
    "/speech/model": (b) => speech.act(b),
    "/speech/transcribe": (b) => speech.transcribe(b),
    "/speech/result": (b) => speech.result(b),
  };

  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const got = Buffer.from(req.headers.authorization ?? "");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return reply(401, { error: "wrong token" });
    try {
      if (req.method === "POST" && req.url === "/turn") return await turn(req, res);
      if (req.method === "POST" && req.url === "/code/run") return await code(req, res);
      if (req.method === "POST" && req.url === "/tool-result") {
        const { id, ...answer } = await readJson(req);
        const resolve = pending.get(id);
        if (!resolve) return reply(404, { error: "no such call" });
        resolve(answer);
        return reply(200, {});
      }
      if (req.method === "POST" && mcp && Object.hasOwn(mcpRoutes, req.url)) return reply(200, (await mcpRoutes[req.url](await readJson(req))) ?? {});
      if (req.method === "POST" && Object.hasOwn(stateRoutes, req.url)) return reply(200, await stateRoutes[req.url](await readJson(req)));
      if (req.method === "POST" && Object.hasOwn(codeRoutes, req.url)) return reply(200, await codeRoutes[req.url](await readJson(req)));
      reply(404, { error: "not found" });
    } catch (e) {
      if (!(e instanceof McpError) && !(e instanceof SyntaxError)) console.error(e);
      if (!res.headersSent) reply(400, { error: String(e?.message ?? e) });
      else res.end();
    }
  });
  /** Stops once no turn is open. Until then it must keep listening, for the turns' tool results. */
  server.retire = () =>
    new Promise((resolve) => {
      onIdle = () => {
        server.close(resolve);
        server.closeIdleConnections();
      };
      if (open === 0) onIdle();
    });
  return server;
}

// Module URLs have links resolved, so the argument needs that too.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { PLEICO_CLAUDE_PORT, PLEICO_CLAUDE_TOKEN } = process.env;
  // The same folder as data_dir() in store.blood.
  const dataDir = process.env.PLEICO_DATA || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "pleico");
  if (!PLEICO_CLAUDE_PORT || !PLEICO_CLAUDE_TOKEN) {
    console.error("PLEICO_CLAUDE_PORT and PLEICO_CLAUDE_TOKEN must be set");
    process.exit(2);
  }
  const mcp = createMcp(dataDir), speech = createSpeech(dataDir);
  const server = createService({ token: PLEICO_CLAUDE_TOKEN, mcp, push: createPush(dataDir), speech });
  server.listen(Number(PLEICO_CLAUDE_PORT), "127.0.0.1");
  // Finish open turns first: one of them may have asked for the deploy that is stopping us.
  const stop = () => {
    speech.close();
    server.retire().then(() => mcp.close()).then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
