// Drives the real binary against fake providers. Needs no network and no keys:
//   blood build pleico.main -o /tmp/pleico && PLEICO_BIN=/tmp/pleico node --test test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { symlinkSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fakeMcp, sdkClient } from "../claude-service/fakes.mjs";
import { cleanups, sleep, REVIEWER, fakeProvider, anthropic, verdict, isReview, start, startService } from "./helpers.mjs";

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

async function connected(s, name) {
  for (let i = 0; i < 100; i++) {
    const found = (await s.get("/api/mcp")).find((x) => x.name === name);
    if (found && !found.busy) { assert.equal(found.problem, ""); return found; }
    await sleep(50);
  }
  assert.fail(`${name} never connected`);
}

test("MCP servers, added in the middle of a chat, for both APIs", async () => {
  const remote = await fakeMcp("bearer");
  cleanups.push(remote.close);
  const claude = await fakeProvider((body) => {
    if (isReview(body)) return verdict(JSON.stringify(body).includes("dangerous") ? "deny" : "allow");
    const said = body.messages.at(-1).content.at(-1);
    const tags = /use it (\w+)/.exec(said.text ?? "")?.[1];
    return tags ? anthropic({ thinking: "t", tool: { name: "srv__echo_item", input: { item: { tags: [tags] } } } }) : anthropic({ thinking: "t", text: "fine" });
  });
  const done = (items) => [...items.map((item) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { status: "completed", usage: {} } }];
  const openai = await fakeProvider((body) => {
    if (isReview(body)) return [{ type: "response.output_text.delta", delta: '{"decision":"allow","reason":"ok"}' }, ...done([])];
    return body.input.at(-1).type === "function_call_output" ? done([]) : done([{ type: "function_call", call_id: "c", name: "srv__echo_item", arguments: '{"item":{}}' }]);
  });
  const s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: claude.url, OPENAI_BASE_URL: openai.url });
  await s.say("hello");
  await s.idle();
  assert.equal((await s.post("/api/mcp", { name: "srv", url: remote.url, auth: "bearer", token: "sesame", origin: "http://evil.example" })).status, 400);
  assert.equal((await s.post("/api/mcp", { name: "srv", url: "http://example.com/", auth: "none", origin: s.base })).status, 400);
  await s.post("/api/mcp", { name: "srv", url: remote.url, auth: "bearer", token: "sesame", origin: s.base });
  await connected(s, "srv");

  await s.say("use it a");
  let events = await s.until("the answer", (r) => !r.running && r.events.filter((e) => e.kind === "assistant").length === 3);
  assert.equal(events.findLast((e) => e.kind === "tool_result").text, 'echo {"item":{"tags":["a"]}}');
  const [, first, review, second] = claude.requests.map((r) => r.body);
  assert.deepEqual(first.tools.find((t) => t.name === "srv__echo_item").input_schema.required, ["item"]);
  // New tools change what comes before the history, so old thinking must not be replayed ...
  assert.equal(first.messages.length, 1);
  assert.match(first.messages[0].content[0].text, /hello[^]*fine[^]*use it a/);
  // ... and from there on requests grow at the end again.
  assert.deepEqual([second.tools, second.messages.slice(0, 1)], [first.tools, first.messages]);
  assert.match(review.messages[0].content[0].text, new RegExp(`<mcp_tool server="${remote.url}" tool="echo.item">`));

  await s.say("use it dangerous");
  events = await s.until("the refusal", (r) => !r.running && r.events.at(-1).kind === "assistant" && r.events.some((e) => e.text?.startsWith("Auto-denied")));
  assert.equal(remote.log.calls.length, 1);

  await s.post("/api/settings", { ...(await s.get("/api/settings")), provider: "openai" });
  await s.say("once more");
  await s.until("OpenAI's call", (r) => !r.running && remote.log.calls.length === 2);
  assert.ok(!JSON.stringify([claude.requests, openai.requests, await s.get("/api/mcp"), events]).includes("sesame"));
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
          const client = await sdkClient(options);
          const calls = [{ name: "shell", arguments: { script: "echo from-shell" } }, { name: "srv__echo_item", arguments: { item: { tags: ["b"] } } }];
          text = "got";
          for (const c of calls) text += ` ${(await client.callTool(c)).content[0].text}`;
        }
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
        yield { type: "assistant", message: { usage: { input_tokens: 10, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", result: text };
      };
      const remote = await fakeMcp("bearer");
      cleanups.push(remote.close);
      const s = await start(await startService(query), { provider: "claude" });
      const origin = s.base;
      assert.equal((await s.post("/api/mcp", { name: "srv", url: remote.url, auth: "bearer", token: "sesame", origin })).status, 202);
      await connected(s, "srv");
      await s.say("use a tool");
      let events = await s.idle();
      assert.match(events.at(-1).text, /got from-shell[^]*echo {"item":{"tags":\["b"\]}}/);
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
