import test from "node:test";
import assert from "node:assert/strict";
import { createService, subscriptionEnv, contextTokens } from "./server.mjs";
import { sdkClient } from "./fakes.mjs";

const tools = [{ name: "shell", description: "run", schema: { type: "object", properties: { script: { type: "string" }, timeout_s: { type: "integer" } }, required: ["script"] } }];

async function start(query) {
  const server = createService({ token: "t", query, claudePath: () => "/bin/true" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token = "t") => fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { server, post };
}

test("API keys never reach the subscription session", () => {
  const env = subscriptionEnv({ ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "k", OPENAI_API_KEY: "k", PLEICO_CLAUDE_TOKEN: "k", CLAUDE_CODE_OAUTH_TOKEN: "sub", PATH: "/bin" });
  assert.deepEqual(Object.keys(env).filter((k) => /KEY|_AUTH_TOKEN|PLEICO/.test(k)), []);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "sub");
});

test("tokens count cached input", () => {
  assert.equal(contextTokens({ input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 100, output_tokens: 1000 }), 1111);
});

test("a wrong token is refused", async () => {
  const { server, post } = await start();
  assert.equal((await post("/turn", {}, "x")).status, 401);
  server.close();
});

test("a tool call goes out on the stream and its result comes back in", async () => {
  let seen;
  const { server, post } = await start(async function* ({ options }) {
    assert.deepEqual(options.tools, []);
    yield { type: "system", subtype: "init", session_id: "s1" };
    const client = await sdkClient(options);
    assert.deepEqual((await client.listTools()).tools[0].inputSchema, tools[0].schema);
    seen = await client.callTool({ name: "shell", arguments: { script: "ls" } });
    yield { type: "result", subtype: "success", result: "ok" };
  });
  const res = await post("/turn", { model: "m", effort: "low", system: "s", cwd: "/", session: "", prompt: "p", noCalls: false, tools });
  let text = "";
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const m = /event: tool_call\ndata: (.*)\n\n/.exec(text);
    if (m && !seen) {
      const call = JSON.parse(m[1]);
      assert.deepEqual(call.input, { script: "ls" });
      assert.equal((await post("/tool-result", { id: call.id, text: "files", error: false })).status, 200);
      assert.equal((await post("/tool-result", { id: call.id, text: "again", error: false })).status, 404);
    }
  }
  assert.match(text, /event: session\ndata: {"id":"s1"}/);
  assert.match(text, /event: done/);
  assert.equal(seen.content[0].text, "files");
  server.close();
});

test("a retiring service still takes tool results for open turns", async () => {
  const { server, post } = await start(async function* ({ options }) {
    const client = await sdkClient(options);
    await client.callTool({ name: "shell", arguments: { script: "deploy" } });
    yield { type: "result", subtype: "success", result: "ok" };
  });
  const res = await post("/turn", { tools, prompt: "p" });
  let text = "";
  let retired;
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const m = /event: tool_call\ndata: (.*)\n\n/.exec(text);
    if (m && !retired) {
      retired = server.retire();
      assert.equal((await post("/tool-result", { id: JSON.parse(m[1]).id, text: "ok", error: false })).status, 200);
    }
  }
  assert.match(text, /event: done/);
  await retired;
});

test("an SDK error is reported, not swallowed", async () => {
  const { server, post } = await start(async function* () { throw new Error("Not logged in"); });
  const res = await post("/turn", { tools: [], prompt: "p" });
  assert.match(await res.text(), /event: failed\ndata: {"message":"Not logged in"}/);
  server.close();
});

test("limits, a full context and a cut reply are told apart", async () => {
  const failed = { type: "result", subtype: "success", is_error: true, result: "no" };
  const limit = (status, resetsAt) => ({ type: "rate_limit_event", rate_limit_info: { status, resetsAt } });
  const cases = [
    [[limit("rejected", 1700000000), failed], "failed", { message: "no", kind: "limit", until: 1700000000000 }],
    // A warning, or a limit that was lifted, is none.
    [[limit("rejected", 5), limit("allowed_warning", 5), failed], "failed", { message: "no", kind: "", until: 0 }],
    [[{ type: "assistant", error: "overloaded", message: {} }, failed], "failed", { message: "no", kind: "limit", until: 0 }],
    [[{ ...failed, terminal_reason: "prompt_too_long" }], "failed", { message: "no", kind: "full", until: 0 }],
    [[{ type: "assistant", error: "max_output_tokens", message: {} }, failed], "done", { cut: true }],
    // It went on by itself after all.
    [[{ type: "assistant", error: "max_output_tokens", message: {} }, { type: "assistant", message: {} }, { type: "result", subtype: "success", result: "ok" }], "done", {}],
    [[{ type: "assistant", error: "overloaded", message: {} }, { type: "assistant", message: {} }, failed], "failed", { message: "no", kind: "", until: 0 }],
  ];
  for (const [messages, event, data] of cases) {
    const { server, post } = await start(async function* () { yield* messages; });
    const text = await (await post("/turn", { model: "m", effort: "low", system: "s", cwd: "/", session: "", prompt: "p", noCalls: false, tools })).text();
    assert.deepEqual(JSON.parse(new RegExp(`event: ${event}\ndata: (.*)`).exec(text)?.[1] ?? "null"), data);
    server.close();
  }
});
