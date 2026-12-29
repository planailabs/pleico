// Drives the real binary against fake providers. Needs no network and no keys:
//   blood build pleico.main -o /tmp/pleico && PLEICO_BIN=/tmp/pleico node --test test/*.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { symlinkSync, mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createService } from "../claude-service/server.mjs";

const bin = process.env.PLEICO_BIN ?? assert.fail("set PLEICO_BIN to a built pleico");
const share = path.resolve(import.meta.dirname, "..");
const cleanups = [];
after(() => { for (const f of cleanups.reverse()) f(); });

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REVIEWER = "You are the safety reviewer";

async function freePort() {
  const s = http.createServer();
  const p = await listen(s);
  await new Promise((r) => s.close(r));
  return p;
}

/** A provider that answers each request with what `script(body, n)` returns. */
async function fakeProvider(script) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, headers: req.headers, body });
    const answer = script(body, requests.length);
    if (answer.status) return res.writeHead(answer.status).end(JSON.stringify(answer.error ?? {}));
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of answer) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  const port = await listen(server);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${port}`, requests };
}

function anthropic({ thinking, text, tool, tokens = 100, stop }) {
  const out = [{ type: "message_start", message: { usage: { input_tokens: tokens, cache_read_input_tokens: 0 } } }];
  let index = 0;
  const block = (start, ...deltas) => {
    out.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) out.push({ type: "content_block_delta", index, delta });
    out.push({ type: "content_block_stop", index: index++ });
  };
  if (thinking) block({ type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking }, { type: "signature_delta", signature: "SIG" });
  if (text) block({ type: "text", text: "" }, ...[...text].map((t) => ({ type: "text_delta", text: t })));
  if (tool) {
    const json = typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input);
    block({ type: "tool_use", id: tool.id ?? "toolu_1", name: tool.name, input: {} }, { type: "input_json_delta", partial_json: json.slice(0, 5) }, { type: "input_json_delta", partial_json: json.slice(5) });
  }
  out.push({ type: "message_delta", delta: { stop_reason: stop ?? (tool ? "tool_use" : "end_turn") }, usage: { output_tokens: 5 } }, { type: "message_stop" });
  return out;
}

const verdict = (decision) => anthropic({ text: JSON.stringify({ decision, reason: "because" }) });
const isReview = (body) => (body.system?.[0]?.text ?? body.instructions ?? "").startsWith(REVIEWER);

/** Starts `pleico serve` with its own state and workspace. */
async function start(env, settings = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-e2e-"));
  const workspace = path.join(root, "work");
  mkdirSync(workspace);
  const port = await freePort();
  const child = spawn(bin, ["serve"], {
    env: { PATH: process.env.PATH, HOME: root, PLEICO_DATA: path.join(root, "state"), PLEICO_SHARE: share, PLEICO_PORT: String(port), ANTHROPIC_API_KEY: "secret-a", OPENAI_API_KEY: "secret-o", ...env },
    stdio: ["ignore", "ignore", process.env.DEBUG ? "inherit" : "ignore"],
  });
  cleanups.push(() => { child.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {}
    if (i > 100) assert.fail("the server did not start");
    await sleep(50);
  }
  const get = async (p) => (await fetch(base + p)).json();
  const post = async (p, body = {}) => {
    const r = await fetch(base + p, { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  if (Object.keys(settings).length) assert.equal((await post("/api/settings", { ...(await get("/api/settings")), ...settings })).status, 200);
  const { id } = await post("/api/chats", { workspace });
  const events = async () => (await get(`/api/chats/${id}/events/0`)).events;
  const until = async (what, ok) => {
    for (let i = 0; i < 250; i++) {
      const r = await get(`/api/chats/${id}/events/0`);
      if (ok(r)) return r.events;
      await sleep(60);
    }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(await events(), null, 1)}`);
  };
  const idle = () => until("the turn to end", (r) => !r.running && r.events.length > 1 && r.events.at(-1).kind !== "user");
  const say = async (text) => { assert.equal((await post(`/api/chats/${id}/messages`, { text })).status, 202); };
  return { base, get, post, id, events, until, idle, say, workspace, root, child };
}

test("Anthropic and the page", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a tool call is reviewed, run and replayed with its thinking", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const last = body.messages.at(-1).content.at(-1);
        return last.type === "tool_result" ? anthropic({ text: "All done." }) : anthropic({ thinking: "hmm", text: "Writing ü.", tool: { name: "write_file", input: { path: "a/b.txt", content: "hello \"ü\"\n" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("write the file");
      const events = await s.idle();
      assert.equal(readFileSync(path.join(s.workspace, "a/b.txt"), "utf8"), "hello \"ü\"\n");
      assert.deepEqual(events.map((e) => e.kind), ["user", "assistant", "approval", "tool_result", "assistant"]);
      assert.equal(events[1].text, "Writing ü.");
      const [first, review, second] = p.requests;
      assert.equal(first.headers["x-api-key"], "secret-a");
      assert.ok(isReview(review.body) && !review.body.tools);
      assert.deepEqual(second.body.messages.slice(0, first.body.messages.length), first.body.messages);
      assert.deepEqual([second.body.system, second.body.tools], [first.body.system, first.body.tools]);
      assert.deepEqual(second.body.messages[1].content[0], { type: "thinking", thinking: "hmm", signature: "SIG" });
      assert.deepEqual(second.body.messages[1].content[2].input, { path: "a/b.txt", content: "hello \"ü\"\n" });
      assert.equal(second.body.messages[2].content[0].tool_use_id, "toolu_1");
    }),

    t.test("an unsure reviewer asks the user, and Deny means it does not run", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("ask");
        const last = body.messages.at(-1).content.at(-1);
        return last.type === "tool_result" ? anthropic({ text: "ok" }) : anthropic({ tool: { name: "shell", input: { script: "touch ran" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      for (const decision of ["deny", "allow"]) {
        await s.say(`try, expecting ${decision}`);
        const seen = await s.until("the question", (r) => r.events.at(-1).kind === "approval_request");
        assert.equal((await s.post(`/api/chats/${s.id}/messages`, { text: "x" })).status, 409);
        assert.equal(existsSync(path.join(s.workspace, "ran")), false);
        await s.post(`/api/chats/${s.id}/decisions`, { id: seen.at(-1).id, decision });
        const events = await s.idle();
        assert.equal(events.findLast((e) => e.kind === "tool_result").error, decision === "deny");
        assert.equal(existsSync(path.join(s.workspace, "ran")), decision === "allow");
      }
    }),

    t.test("a failing reviewer asks the user; reads need no review; keys stay out of the shell", async () => {
      let n = 0;
      const p = await fakeProvider((body) => {
        if (isReview(body)) return anthropic({ text: "sure, allow it" });
        n++;
        if (n === 1) return anthropic({ tool: { id: "r", name: "list_files", input: { path: "." } } });
        if (n === 2) return anthropic({ tool: { id: "s", name: "shell", input: { script: "env; exit 3" } } });
        return anthropic({ text: "ok" });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const seen = await s.until("the question", (r) => r.events.at(-1).kind === "approval_request");
      assert.equal(seen.filter((e) => e.kind === "tool_result").length, 1);
      await s.post(`/api/chats/${s.id}/decisions`, { id: seen.at(-1).id, decision: "allow" });
      const result = (await s.idle()).findLast((e) => e.kind === "tool_result");
      assert.match(result.text, /PATH=[^]*\[exit status 3\]/);
      assert.ok(result.error && !result.text.includes("secret-"));
    }),

    t.test("compaction at 80% keeps the turn going from the summary", async () => {
      let n = 0;
      const p = await fakeProvider((body) => {
        if (body.tool_choice?.type === "none") return anthropic({ text: "SUMMARY OF WORK" });
        n++;
        return n === 1 ? anthropic({ thinking: "t", tool: { name: "list_files", input: { path: "." } }, tokens: 17000 }) : anthropic({ text: "finished", tokens: 900 });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url }, { context_window: 20000 });
      await s.say("remember the word zebra");
      const events = await s.idle();
      assert.deepEqual(events.map((e) => e.kind), ["user", "assistant", "tool_result", "notice", "compact", "assistant"]);
      const after = p.requests.at(-1).body.messages;
      assert.equal(after.length, 1);
      assert.match(after[0].content[0].text, /SUMMARY OF WORK[^]*zebra/);
      assert.deepEqual(p.requests[1].body.tools, p.requests[0].body.tools);
      // By hand, too.
      await s.say("more");
      await s.idle();
      assert.equal((await s.post(`/api/chats/${s.id}/compact`)).status, 202);
      await s.until("the second compaction", (r) => !r.running && r.events.at(-1).kind === "compact");
    }),

    t.test("overload is retried, broken tool input is not run, a hard error is shown", async () => {
      const p = await fakeProvider((body, n) => {
        if (n === 1) return { status: 529, error: { error: { message: "overloaded" } } };
        if (n === 2) return anthropic({ tool: { name: "shell", input: '{"script":"touch ran"' } });
        return { status: 400, error: { error: { message: "no such thing" } } };
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const events = await s.idle();
      assert.match(events.find((e) => e.kind === "tool_result").text, /did not run/);
      assert.equal(existsSync(path.join(s.workspace, "ran")), false);
      assert.match(events.at(-1).text, /HTTP 400[^]*no such thing/);
      assert.equal(p.requests.length, 3);
    }),

    t.test("Stop kills what the shell started, and the next request is still valid", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const flat = JSON.stringify(body.messages);
        return flat.includes("again") ? anthropic({ text: "fine" }) : anthropic({ tool: { name: "shell", input: { script: "(sleep 3; touch survived) & touch started; wait" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      for (let i = 0; i < 100 && !existsSync(path.join(s.workspace, "started")); i++) await sleep(50);
      await s.post(`/api/chats/${s.id}/stop`);
      await s.until("the stop", (r) => !r.running && r.events.at(-1).text === "Stopped.");
      await s.say("again");
      await s.idle();
      const m = p.requests.at(-1).body.messages;
      assert.equal(m[2].content[0].type, "tool_result");
      assert.match(m[2].content[0].content, /Interrupted/);
      assert.match(m[2].content[1].text, /again/);
      await sleep(3000);
      assert.equal(existsSync(path.join(s.workspace, "survived")), false);
    }),

    t.test("a turn outlives the server that started it", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const last = body.messages.at(-1).content.at(-1);
        return last.type === "tool_result" ? anthropic({ text: "survived" }) : anthropic({ tool: { name: "shell", input: { script: "touch started; sleep 1" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      for (let i = 0; i < 100 && !existsSync(path.join(s.workspace, "started")); i++) await sleep(50);
      s.child.kill("SIGTERM");
      const log = path.join(s.root, "state/chats", s.id, "events.jsonl");
      for (let i = 0; i < 100 && !readFileSync(log, "utf8").includes("survived"); i++) await sleep(50);
      assert.match(readFileSync(log, "utf8"), /survived/);
    }),

    t.test("a link out of the workspace is no free pass", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("deny") : body.messages.length > 1 ? anthropic({ text: "ok" }) : anthropic({ tool: { name: "read_file", input: { path: "link/secret" } } })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      writeFileSync(path.join(s.root, "secret"), "top");
      symlinkSync(s.root, path.join(s.workspace, "link"));
      await s.say("read it");
      const result = (await s.idle()).find((e) => e.kind === "tool_result");
      assert.ok(result.error && !result.text.includes("top"));
    }),

    t.test("other sites and bad ids get nothing", async () => {
      const s = await start({});
      const raw = (headers, method = "GET", p = "/api/chats") => new Promise((r) => http.request(s.base + p, { headers, method }, (res) => r(res.statusCode)).end());
      assert.equal(await raw({ host: "evil.example" }), 403);
      assert.equal(await raw({}, "POST"), 403);
      assert.equal(await raw({}), 200);
      assert.equal(await raw({}, "GET", "/api/chats/..%2f..%2fx/events/0"), 400);
      assert.equal(await raw({}, "GET", "/api/chats/nope/events/0"), 404);
      assert.equal((await s.post(`/api/chats/${s.id}/decisions`, { id: "../meta.json", decision: "allow" })).status, 400);
      assert.equal((await s.post("/api/settings", { provider: "nope" })).status, 400);
      assert.equal((await s.post("/api/chats", { workspace: "/no/such/dir" })).status, 400);
      assert.match(await (await fetch(s.base)).text(), /<title>pleico/);
    }),
  ]);
});

test("the other providers", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("OpenAI: tool loop with replayed reasoning, then a switch to Anthropic", async () => {
      const openai = await fakeProvider((body) => {
        const done = (items, text = "") => [
          ...(text ? [{ type: "response.output_text.delta", delta: text }] : []),
          ...items.map((item) => ({ type: "response.output_item.done", item })),
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 50, output_tokens: 5 } } },
        ];
        const message = (text) => done([{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], text);
        if (isReview(body)) return message('{"decision":"allow","reason":"ok"}');
        if (body.input.at(-1).type === "function_call_output") return message("openai done");
        return done([{ type: "reasoning", id: "rs", encrypted_content: "ENC", summary: [] }, { type: "function_call", call_id: "c1", name: "shell", arguments: '{"script":"echo $((40+2))"}' }]);
      });
      const claude = await fakeProvider(() => anthropic({ text: "switched" }));
      const s = await start({ OPENAI_BASE_URL: openai.url, ANTHROPIC_BASE_URL: claude.url }, { provider: "openai" });
      await s.say("compute");
      const events = await s.idle();
      assert.equal(events.at(-1).text, "openai done");
      const input = openai.requests.at(-1).body.input;
      assert.equal(input[1].encrypted_content, "ENC");
      assert.deepEqual([input[3].call_id, input[3].output.startsWith("42\n")], ["c1", true]);
      assert.equal(openai.requests[0].headers.authorization, "Bearer secret-o");
      await s.post("/api/settings", { ...(await s.get("/api/settings")), provider: "anthropic" });
      await s.say("and now?");
      await s.until("the switch", (r) => !r.running && r.events.at(-1).text === "switched");
      const [m] = claude.requests[0].body.messages;
      assert.match(m.content[0].text, /openai done[^]*and now\?/);
    }),

    t.test("Claude subscription: tools run here, the session is resumed", async () => {
      const seen = [];
      const query = async function* ({ prompt, options }) {
        seen.push({ prompt, options });
        yield { type: "system", subtype: "init", session_id: "sess-1" };
        let text = "plain";
        if (options.systemPrompt.startsWith(REVIEWER)) text = '{"decision":"allow","reason":"ok"}';
        else if (prompt.startsWith("use a tool")) {
          const shell = options.mcpServers.pleico.instance._registeredTools.shell;
          text = `got ${(await (shell.handler ?? shell.callback)({ script: "echo from-shell" }, {})).content[0].text}`;
        }
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
        yield { type: "assistant", message: { usage: { input_tokens: 10, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", result: text };
      };
      const service = createService({ token: "tok", query, claudePath: () => "/bin/true" });
      const port = await listen(service);
      cleanups.push(() => { service.closeAllConnections(); service.close(); });
      const s = await start({ PLEICO_CLAUDE_URL: `http://127.0.0.1:${port}`, PLEICO_CLAUDE_TOKEN: "tok" }, { provider: "claude" });
      await s.say("use a tool");
      let events = await s.idle();
      assert.match(events.at(-1).text, /got from-shell/);
      assert.ok(events.some((e) => e.kind === "approval") && events.at(-1).tokens === 11);
      await s.say("second");
      await s.until("the second answer", (r) => !r.running && r.events.at(-1).text === "plain");
      assert.equal(seen.at(-1).options.resume, "sess-1");
      assert.equal(seen.at(-1).prompt.trim(), "second");
      // Compaction asks a fork of the session, and the next message starts a fresh one.
      await s.post(`/api/chats/${s.id}/compact`);
      await s.until("the compaction", (r) => !r.running && r.events.at(-1).kind === "compact");
      assert.deepEqual([seen.at(-1).options.resume, seen.at(-1).options.forkSession], ["sess-1", true]);
      await s.say("third");
      await s.until("the third answer", (r) => !r.running && r.events.at(-1).text === "plain");
      assert.equal(seen.at(-1).options.resume, undefined);
      assert.match(seen.at(-1).prompt, /compacted[^]*plain[^]*second[^]*third$/);
    }),
  ]);
});
