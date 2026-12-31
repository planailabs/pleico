// Drives the real binary against fake providers. Needs no network and no keys:
//   blood build pleico.main -o /tmp/pleico && PLEICO_BIN=/tmp/pleico node --test test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { symlinkSync, mkdirSync, readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeMcp, sdkClient } from "../claude-service/fakes.mjs";
import { cleanups, sleep, REVIEWER, fakeProvider, anthropic, verdict, isReview, start, startService } from "./helpers.mjs";

test("Anthropic and the page", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a tool call is reviewed, run and replayed with its thinking", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const last = body.messages.at(-1).content.at(-1);
        return last.type === "tool_result" ? anthropic({ text: "All done." }) : anthropic({ thinking: "hmm", text: "Writing ü.", tool: { name: "write_file", input: { path: ".github/b.txt", content: "hello \"ü\"\n" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("write the file");
      const events = await s.idle();
      assert.equal(readFileSync(path.join(s.workspace, ".github/b.txt"), "utf8"), "hello \"ü\"\n");
      assert.deepEqual(events.map((e) => e.kind), ["user", "assistant", "approval", "tool_result", "assistant"]);
      assert.equal(events[1].text, "Writing ü.");
      const [first, review, second] = p.requests;
      assert.equal(first.headers["x-api-key"], "secret-a");
      assert.ok(isReview(review.body) && !review.body.tools);
      assert.deepEqual(second.body.messages.slice(0, first.body.messages.length), first.body.messages);
      assert.deepEqual([second.body.system, second.body.tools], [first.body.system, first.body.tools]);
      assert.deepEqual(second.body.messages[1].content[0], { type: "thinking", thinking: "hmm", signature: "SIG" });
      assert.deepEqual(second.body.messages[1].content[2].input, { path: ".github/b.txt", content: "hello \"ü\"\n" });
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
      assert.match(result.text, /PATH=[^]*\[exit status 3, [\d.]+ s\]/);
      assert.ok(result.error && !result.text.includes("secret-"));
    }),

    t.test("compaction at 80% keeps the turn going from the summary", async () => {
      let n = 0;
      const p = await fakeProvider((body) => {
        if (body.tool_choice?.type === "none") return anthropic({ text: "SUMMARY OF WORK" });
        n++;
        return n === 1 ? anthropic({ thinking: "t", tool: { name: "list_files", input: { path: "." } }, tokens: 17000 }) : anthropic({ text: "finished", tokens: 900 });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url }, (c, p) => { p("anthropic").context_window = 20000; p("anthropic").max_output = 2000; });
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
      const db = new DatabaseSync(path.join(s.root, "state/pleico.db"));
      const report = () => db.prepare("SELECT report FROM tasks WHERE id = ?").get(s.id).report;
      for (let i = 0; i < 100 && report() !== "survived"; i++) await sleep(50);
      assert.equal(report(), "survived");
      assert.equal(statSync(path.join(s.root, "state")).mode & 0o777, 0o700);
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
      assert.equal((await s.post("/api/config", { default_profile: "nope" })).status, 400);
      assert.equal(await raw({}, "GET", "/web/..%2fpackage.blood"), 400);
      assert.equal(await raw({}, "GET", "/web/index.htm"), 404);
      assert.equal(await raw({}, "GET", "/web/core.js"), 200);
      assert.equal((await s.post("/api/chats", { workspace: "/no/such/dir" })).status, 400);
      assert.match(await (await fetch(s.base)).text(), /<title>pleico/);
    }),
  ]);
});

/** What a Chat Completions server streams for one reply. */
function completion({ text, calls, usage = { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } } }) {
  const chunk = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
  return [
    chunk({ role: "assistant", content: null, reasoning_content: "hmm" }),
    ...(text ? [chunk({ content: text })] : []),
    ...(calls ?? []).map((c, index) => chunk({ tool_calls: [{ index, id: `c${index}`, type: "function", function: { name: c[0], arguments: JSON.stringify(c[1]) } }] })),
    chunk({}, calls ? "tool_calls" : "stop"),
    { choices: [], usage },
  ];
}

test("LLM profiles", { concurrency: true }, async (t) => {
  const provider = (url) => ({ name: "local", kind: "chat", base_url: `${url}/v1`, key_env: "" });
  const profile = (name, more = {}) => ({ name, provider: "local", model: `model-${name}`, effort: "", price_input: 1, price_cached: 0.1, price_output: 10, ...more });
  await Promise.all([
    t.test("an OpenAI-compatible endpoint, with a stored key, a kind of work and costs", async () => {
      const p = await fakeProvider((body) => {
        if (body.messages[0].content.startsWith(REVIEWER)) return completion({ text: '{"decision":"allow","reason":"ok"}' });
        return body.messages.at(-1).role === "tool" ? completion({ text: "done" }) : completion({ calls: [["shell", { script: "echo $((1+1))" }], ["write_file", { path: "x", content: "x" }]] });
      });
      const s = await start({}, (c) => { c.providers.push(provider(p.url)); c.profiles.push(profile("small")); });
      assert.equal((await s.post("/api/keys", { provider: "local", key: "sk-stored" })).status, 200);
      const { id } = await s.post("/api/chats", { workspace: s.workspace, kind: "explore", profile: "small" });
      await s.post(`/api/chats/${id}/messages`, { text: "look" });
      let r;
      for (let i = 0; i < 200; i++) { r = await s.get(`/api/chats/${id}/events/0`); if (!r.running && r.events.length > 1) break; await sleep(50); }
      assert.deepEqual(r.events.map((e) => e.kind), ["user", "assistant", "approval", "tool_result", "tool_result", "assistant"]);
      // The kind has no write_file: neither offered nor run.
      assert.match(r.events[4].text, /no tool called write_file/);
      assert.equal(existsSync(path.join(s.workspace, "x")), false);
      const [first, , second] = p.requests;
      assert.equal(first.url, "/v1/chat/completions");
      assert.equal(first.headers.authorization, "Bearer sk-stored");
      assert.deepEqual(first.body.tools.map((x) => x.function.name).filter((n) => /file|shell|deploy|spawn|memory_w/.test(n)), ["find_files", "list_files", "read_file", "shell"]);
      assert.match(first.body.messages[0].content, /You explore\./);
      assert.equal(first.body.reasoning_effort, undefined);
      assert.deepEqual(second.body.messages.slice(0, 2), first.body.messages);
      assert.equal(second.body.messages[2].reasoning_content, "hmm");
      assert.deepEqual(second.body.messages.slice(3).map((m) => [m.role, m.tool_call_id]), [["tool", "c0"], ["tool", "c1"]]);
      // 600 fresh, 400 cached, 100 out.
      assert.ok(Math.abs(r.events[1].cost - 0.00164) < 1e-9 && Math.abs(r.events[2].cost - 0.00164) < 1e-9);
      const shown = await s.get("/api/config");
      assert.equal(shown.keys.local, "stored");
      assert.ok(!JSON.stringify(shown).includes("sk-stored"));
    }),

    t.test("a failing provider hands over for the turn, down a chain and not in circles", async () => {
      let broken = true;
      const p = await fakeProvider((body) => (body.model === "model-c" || !broken ? completion({ text: `from ${body.model}` }) : { status: 402, error: { error: { message: "Insufficient Balance" } } }));
      const s = await start({}, (c) => {
        c.providers.push(provider(p.url));
        c.profiles.push(profile("a", { fallback: "b" }), profile("b", { fallback: "c" }), profile("c", { fallback: "a" }));
        c.default_profile = "a";
      });
      await s.say("one");
      let events = await s.idle();
      assert.deepEqual(events.map((e) => [e.kind, e.name ?? ""]), [["user", ""], ["profile", "b"], ["profile", "c"], ["assistant", ""]]);
      assert.match(events[1].text, /a failed \(HTTP 402: .*Insufficient Balance.*so b takes over/);
      broken = false;
      await s.say("two");
      await s.until("the first profile again", (r) => !r.running && r.events.at(-1).text === "from model-a");
      // Everybody down: the error is shown once the chain is through.
      await s.configure((c, q) => { q("a").fallback = "b"; q("b").fallback = "a"; });
      broken = true;
      await s.say("three");
      events = await s.until("the error", (r) => !r.running && r.events.at(-1).kind === "error");
      assert.match(events.at(-1).text, /Insufficient Balance/);
    }),

    t.test("a request the provider calls wrong is not sent elsewhere", async () => {
      const p = await fakeProvider(() => ({ status: 400, error: { error: { message: "bad schema" } } }));
      const s = await start({}, (c) => { c.providers.push(provider(p.url)); c.profiles.push(profile("a", { fallback: "b" }), profile("b")); c.default_profile = "a"; });
      await s.say("one");
      assert.match((await s.idle()).at(-1).text, /HTTP 400[^]*bad schema/);
      assert.equal(p.requests.length, 1);
    }),

    t.test("escalation: after failures in a row, and when the model asks", async () => {
      const p = await fakeProvider((body) => {
        if (body.model === "model-weak") return completion({ calls: [["read_file", { path: "missing" }]] });
        if (body.model === "model-mid") return completion({ calls: [["escalate", { why: "this is hard" }]] });
        return completion({ text: "solved" });
      });
      const s = await start({}, (c) => {
        c.providers.push(provider(p.url));
        c.profiles.push(profile("weak", { escalate: "mid", escalate_after: 2 }), profile("mid", { escalate: "strong" }), profile("strong"));
        c.default_profile = "weak";
      });
      await s.say("hard one");
      const events = await s.idle();
      assert.deepEqual(p.requests.map((r) => r.body.model), ["model-weak", "model-weak", "model-mid", "model-strong"]);
      assert.deepEqual(events.filter((e) => e.kind === "profile").map((e) => e.text), ["Moved up from weak to mid: 2 tool calls in a row failed", "Moved up from mid to strong: this is hard"]);
      assert.ok(!p.requests.at(-1).body.tools.some((x) => x.function.name === "escalate"));
      assert.match(p.requests.at(-1).body.messages[1].content, /hard one[^]*missing/);
      // For good, unlike a fallback.
      assert.equal((await s.get("/api/chats")).find((c) => c.id === s.id).profile, "strong");
    }),

    t.test("approver and compaction use their own profiles", async () => {
      const p = await fakeProvider((body) => {
        if (body.model === "model-judge") return completion({ text: '{"decision":"allow","reason":"ok"}' });
        if (body.model === "model-scribe") return completion({ text: "SUMMARY" });
        return body.messages.at(-1).role === "tool" || body.messages.length === 2 && /SUMMARY/.test(body.messages[1].content) ? completion({ text: "done" }) : completion({ calls: [["shell", { script: "true" }]], usage: { prompt_tokens: 90000, completion_tokens: 1 } });
      });
      const s = await start({}, (c) => {
        c.providers.push(provider(p.url));
        c.profiles.push(profile("work", { context_window: 100000 }), profile("judge"), profile("scribe"));
        Object.assign(c, { default_profile: "work", approver_profile: "judge", compaction_profile: "scribe" });
      });
      await s.say("go");
      const events = await s.idle();
      assert.deepEqual(events.map((e) => e.kind), ["user", "assistant", "approval", "tool_result", "notice", "compact", "assistant"]);
      assert.deepEqual(p.requests.map((r) => r.body.model), ["model-work", "model-judge", "model-scribe", "model-work"]);
    }),
  ]);
});

test("projects", { concurrency: true }, async (t) => {
  /** A server with a project on its workspace, and a chat in it. */
  async function inProject(env, more = {}) {
    const s = await start(env);
    const put = async (change) => { const r = await s.post("/api/projects", { id: "p", folder: s.workspace, ...more, ...change }); assert.equal(r.status, 200, r.error); };
    await put({});
    const { id } = await s.post("/api/chats", { project: "p" });
    const run = async (text) => {
      assert.equal((await s.post(`/api/chats/${id}/messages`, { text })).status, 202);
      for (let i = 0; i < 250; i++) { const r = await s.get(`/api/chats/${id}/events/0`); if (r.events.length && (!r.running || r.events.at(-1).kind === "approval_request")) return r.events; await sleep(50); }
      assert.fail("the turn did not end");
    };
    return { s, id, put, run };
  }
  const script = (text) => anthropic({ tool: { name: "shell", input: { script: text } } });
  const last = (body) => body.messages.at(-1).content.at(-1);
  const all = (body) => JSON.stringify(body.messages);

  await Promise.all([
    t.test("rules decide before the approver, and Always adds one", async () => {
      const scripts = ["echo free", "echo free > f", "touch asked", "sudo true", "echo $(sudo true)"];
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        return last(body).type === "tool_result" ? anthropic({ text: "ok" }) : script(scripts[Number(/run (\d)/.exec(last(body).text)[1])]);
      });
      const rules = [{ action: "allow", tool: "shell", command: "echo *" }, { action: "deny", command: "sudo *" }, { action: "ask", command: "touch *" }];
      const { s, id, run } = await inProject({ ANTHROPIC_BASE_URL: p.url }, { rules });
      const kinds = (events) => events.slice(events.findLastIndex((e) => e.kind === "user") + 1).map((e) => e.kind);
      assert.deepEqual(kinds(await run("run 0")), ["assistant", "tool_result", "assistant"]);
      // A redirection takes it out of the rule's reach, so the approver looks at it.
      assert.deepEqual(kinds(await run("run 1")), ["assistant", "approval", "tool_result", "assistant"]);
      for (const n of [3, 4]) assert.match((await run(`run ${n}`)).findLast((e) => e.kind === "tool_result").text, /A rule of this project denies it/);
      const asked = (await run("run 2")).at(-1);
      assert.equal(asked.kind, "approval_request");
      assert.equal((await s.post(`/api/chats/${id}/decisions`, { id: asked.id, decision: "always" })).status, 200);
      for (let i = 0; i < 100 && (await s.get(`/api/chats/${id}/events/0`)).running; i++) await sleep(50);
      assert.deepEqual((await s.get("/api/projects"))[0].rules[0], { action: "allow", tool: "shell", command: "touch asked", target: "" });
      assert.deepEqual(kinds(await run("run 2")), ["assistant", "tool_result", "assistant"]);
    }),

    t.test("instructions, rules and skills reach the model once, and changes once more", async () => {
      const p = await fakeProvider((body) => {
        if (/look in sub/.test(last(body).text ?? "")) return anthropic({ tool: { name: "read_file", input: { path: "sub/a.txt" } } });
        if (/use the skill/.test(last(body).text ?? "")) return anthropic({ tool: { name: "load_skill", input: { name: "greet" } } });
        return anthropic({ text: "ok" });
      });
      const { s, run } = await inProject({ ANTHROPIC_BASE_URL: p.url });
      const put = (file, text) => { mkdirSync(path.dirname(path.join(s.workspace, file)), { recursive: true }); writeFileSync(path.join(s.workspace, file), text); };
      put("AGENTS.md", "TOP-RULES");
      put("sub/AGENTS.md", "SUB-RULES");
      put("sub/a.txt", "content");
      put(".agents/skills/greet/SKILL.md", "---\nname: greet\ndescription: How to greet\n---\nSay SERVUS.");
      const count = (text) => all(p.requests.at(-1).body).split(text).length - 1;
      await run("hello");
      assert.deepEqual([count("TOP-RULES"), count("SUB-RULES"), count("How to greet"), count("SERVUS")], [1, 0, 1, 0]);
      await run("look in sub");
      assert.deepEqual([count("TOP-RULES"), count("SUB-RULES")], [1, 1]);
      put("AGENTS.md", "NEW-RULES");
      await run("use the skill");
      assert.deepEqual([count("TOP-RULES"), count("NEW-RULES"), count("SUB-RULES"), count("SERVUS")], [1, 1, 1, 1]);
      // Every request extends the one before it.
      const chat = p.requests.map((r) => r.body.messages);
      for (let i = 1; i < chat.length; i++) {
        const flat = (m) => m.flatMap((x) => (Array.isArray(x.content) ? x.content : [x.content]).map((c) => JSON.stringify([x.role, c])));
        assert.deepEqual(flat(chat[i]).slice(0, flat(chat[i - 1]).length), flat(chat[i - 1]));
      }
    }),

    t.test("memory carries over to the next chat of the project, and to no other", async () => {
      const p = await fakeProvider((body) => (/remember/.test(last(body).text ?? "") ? anthropic({ tool: { name: "memory_write", input: { scope: "project", file: "topics/build.md", text: "use ninja", about: "how to BUILD" } } }) : anthropic({ text: "ok" })));
      const { s, run } = await inProject({ ANTHROPIC_BASE_URL: p.url });
      await run("remember");
      const ask = async (chat) => { const { id } = await s.post("/api/chats", chat); await s.post(`/api/chats/${id}/messages`, { text: "hi" }); for (let i = 0; i < 100; i++) { const r = await s.get(`/api/chats/${id}/events/0`); if (!r.running && r.events.at(-1).kind === "assistant") break; await sleep(50); } return all(p.requests.at(-1).body); };
      assert.match(await ask({ project: "p" }), /how to BUILD/);
      assert.ok(!(await ask({ workspace: s.root })).includes("how to BUILD"));
      assert.deepEqual((await s.post("/api/knowledge", { id: "p" })).memory, ["topics/build.md"]);
      assert.equal((await s.post("/api/memory/read", { project: "p", file: "topics/build.md" })).text, "use ninja");
      assert.equal((await s.post("/api/memory/read", { project: "p", file: "../../settings.md" })).status, 400);
    }),

    t.test("variables and settings of a project, and what is refused", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : last(body).type === "tool_result" ? anthropic({ text: "ok" }) : script("echo $FOO $GIT_PAGER")));
      const { s, run } = await inProject({ ANTHROPIC_BASE_URL: p.url, FOO: "outer" }, { env: [{ name: "FOO", value: "in ner" }], default_action: "allow" });
      const events = await run("go");
      assert.match(events.find((e) => e.kind === "tool_result").text, /^in ner cat\n/);
      assert.ok(!events.some((e) => e.kind === "approval"));
      const bad = async (change) => assert.equal((await s.post("/api/projects", { id: "q", folder: s.root, ...change })).status, 400);
      await bad({ folder: "/no/such" });
      await bad({ folder: s.workspace });
      await bad({ id: "../x" });
      await bad({ devshell_attr: "x; rm" });
      await bad({ rules: [{ action: "maybe", tool: "x" }] });
      assert.equal((await s.post("/api/chats", { project: "q" })).status, 400);
    }),
  ]);
});

test("tasks", { concurrency: true }, async (t) => {
  const texts = (body) => body.messages.flatMap((m) => m.content).map((c) => c.text ?? c.content ?? "");
  const last = (body) => body.messages.at(-1).content.at(-1);
  const state = async (s, id) => (await s.get("/api/chats")).find((c) => c.id === id).state;
  const reach = async (s, id, wanted) => { for (let i = 0; i < 200; i++) { if ((await state(s, id)) === wanted) return; await sleep(50); } assert.fail(`${id} is ${await state(s, id)}, not ${wanted}`); };
  const eventsOf = async (s, id) => (await s.get(`/api/chats/${id}/events/0`)).events;
  const slow = (text) => anthropic({ tool: { name: "shell", input: { script: text } } });

  await Promise.all([
    t.test("messages while it works are read before the next step, or taken back", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : last(body).type === "tool_result" || texts(body).length > 3 ? anthropic({ text: "end" }) : slow("sleep 1.5")));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("first");
      await s.until("the shell", (r) => r.events.at(-1).kind === "approval");
      await s.say("second");
      await s.say("oops");
      const { task } = await s.get(`/api/chats/${s.id}/events/0`);
      assert.deepEqual(task.messages.map((m) => m.text), ["second", "oops"]);
      assert.equal((await s.post(`/api/chats/${s.id}/unsend`, { id: task.messages[1].id })).status, 200);
      const events = await s.idle();
      assert.deepEqual(events.filter((e) => e.kind === "user").map((e) => e.text), ["first", "second"]);
      const m = p.requests.at(-1).body.messages.at(-1).content;
      assert.deepEqual([m[0].type, m[1].text], ["tool_result", "second"]);
      assert.equal(await state(s, s.id), "done");
    }),

    t.test("subtasks report back; the reviewer still hears the user", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const all = texts(body).join("\n");
        if (all.includes("SUB-PROMPT") && !all.includes("the parent")) return last(body).type === "tool_result" ? anthropic({ text: "SUB-REPORT" }) : slow("sleep 0.3; echo sub");
        if (all.includes("SUB-REPORT")) return anthropic({ text: "parent saw it" });
        return last(body).type === "tool_result" ? anthropic({ text: "waiting for it" }) : anthropic({ tool: { name: "task_spawn", input: { title: "Look", prompt: "SUB-PROMPT", kind: "explore" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url }, (c) => { c.max_tasks = 1; });
      await s.say("USER-WISH, says the parent");
      const events = await s.until("the report", (r) => !r.running && r.events.at(-1).text === "parent saw it");
      const report = events.findLast((e) => e.kind === "user");
      assert.match(report.text, /Subtask "Look" .* is done[^]*SUB-REPORT/);
      const sub = (await s.get("/api/chats")).find((c) => c.parent === s.id);
      assert.deepEqual([sub.title, sub.kind, sub.state], ["Look", "explore", "done"]);
      assert.equal(report.by, `task:${sub.id}`);
      const review = p.requests.find((r) => isReview(r.body)).body.messages[0].content[0].text;
      assert.match(review, /<user_messages>\n- USER-WISH, says the parent\n<\/user_messages>\n<task_from_another_agent>\n"SUB-PROMPT"/);
      // To the parent's model it is a message from a task, not the user's word.
      assert.ok(texts(p.requests.at(-1).body).some((x) => x.startsWith(`<message from="task:${sub.id}">`)));
    }),

    t.test("task_wait brings the report without a second message", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const all = texts(body).join("\n"), id = /Started subtask (\S+)\. /.exec(all)?.[1];
        if (all.includes("SUB-PROMPT") && !all.includes("parent")) return anthropic({ text: "SUB-REPORT" });
        if (all.includes("SUB-REPORT")) return anthropic({ text: "got it" });
        return id ? anthropic({ tool: { id: "t2", name: "task_wait", input: { task: id } } }) : anthropic({ tool: { name: "task_spawn", input: { title: "x", prompt: "SUB-PROMPT" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("parent");
      const events = await s.until("the end", (r) => !r.running && r.events.at(-1).text === "got it");
      assert.equal(events.filter((e) => e.kind === "user").length, 1);
      assert.match(events.findLast((e) => e.kind === "tool_result").text, /done[^]*SUB-REPORT/);
    }),

    t.test("a subtask has not ended before its report is with the parent", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const all = texts(body).join("\n");
        if (!all.includes("parent")) return anthropic({ text: "SUB-REPORT" });
        if (all.includes("SUB-REPORT")) return anthropic({ text: "got it" });
        return last(body).type === "tool_result" ? anthropic({ text: "I wait" }) : anthropic({ tool: { name: "task_spawn", input: { title: "x", prompt: "SUB-PROMPT" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const db = new DatabaseSync(path.join(s.state, "pleico.db"));
      db.exec("PRAGMA busy_timeout = 5000; CREATE TRIGGER no_news BEFORE INSERT ON messages WHEN new.text LIKE 'Subtask %' BEGIN SELECT RAISE(ABORT, 'not now'); END");
      await s.say("parent");
      const sub = () => db.prepare("SELECT id, phase, outcome FROM tasks WHERE parent <> ''").get();
      const said = () => db.prepare("SELECT count(*) AS n FROM events WHERE task = ? AND kind = 'assistant' AND text = 'SUB-REPORT'").get(sub()?.id ?? "").n;
      for (let i = 0; i < 300 && !said(); i++) await sleep(30);
      assert.ok(said());
      // It can't tell anybody, so it isn't done either, and is taken up again.
      for (let i = 0; i < 20; i++) { assert.notEqual(sub().outcome, "done"); await sleep(20); }
      db.exec("DROP TRIGGER no_news"); db.close();
      const events = await s.until("the report", (r) => !r.running && r.events.at(-1).text === "got it");
      assert.equal(events.filter((e) => e.kind === "user" && e.text.includes("SUB-REPORT")).length, 1);
    }),

    t.test("a long write is judged whole, and one too long for that comes to the user, unless it needs no judging", async () => {
      const long = "x".repeat(101000), fits = `${"x".repeat(45000)}MIDDLE${"x".repeat(45000)}`, p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const n = body.messages.filter((m) => m.role === "assistant").length;
        return n < 3 ? anthropic({ tool: { id: `w${n}`, name: "write_file", input: { path: ["plain.txt", "sub/.envrc", ".envrc"][n], content: [long, fits, long][n] } } }) : anthropic({ text: "end" });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const asked = (await s.until("the question", (r) => r.events.at(-1).kind === "approval_request")).at(-1);
      assert.match(asked.text, /too long to review automatically/);
      assert.equal(readFileSync(path.join(s.workspace, "plain.txt"), "utf8"), long);
      assert.equal(readFileSync(path.join(s.workspace, "sub/.envrc"), "utf8"), fits);
      const reviews = p.requests.filter((r) => isReview(r.body));
      assert.ok(!existsSync(path.join(s.workspace, ".envrc")) && reviews.length === 1 && JSON.stringify(reviews[0].body).includes(fits));
    }),

    t.test("a command too long to be reviewed goes back to the model, unless nobody has to review it", async () => {
      const script = `cat > made <<'E'\n${"x".repeat(101000)}\nE`;
      for (const [rules, runs] of [[[], false], [[{ action: "allow", tool: "shell" }], true]]) {
        const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : last(body).type === "tool_result" ? anthropic({ text: "end" }) : anthropic({ tool: { id: "c", name: "shell", input: { script } } })));
        const s = await start({ ANTHROPIC_BASE_URL: p.url });
        if (runs) assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", rules })).status, 200);
        const { id } = await s.post("/api/chats", { ...(runs ? { project: "p" } : { workspace: s.workspace }), prompt: "go" });
        await reach(s, id, "done");
        const events = (await s.get(`/api/chats/${id}/events/0`)).events, said = events.find((e) => e.kind === "tool_result").text;
        assert.equal(existsSync(path.join(s.workspace, "made")), runs);
        if (!runs) assert.match(said, /^Not run\. The call has 101\d+ bytes.*write_file/);
        assert.ok(!events.some((e) => e.kind === "approval_request") && !p.requests.some((r) => isReview(r.body)));
      }
    }),

    t.test("the queue: limits hold, order is kept, and one can jump it", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : last(body).type === "tool_result" ? anthropic({ text: "end" }) : slow("sleep 1.2")));
      const s = await start({ ANTHROPIC_BASE_URL: p.url }, (c) => { c.max_tasks = 1; });
      const ids = [];
      for (const prompt of ["one", "two", "three"]) { ids.push((await s.post("/api/chats", { workspace: s.workspace, prompt })).id); await sleep(20); }
      assert.deepEqual(await Promise.all(ids.map((i) => state(s, i))), ["running", "queued", "queued"]);
      assert.equal((await s.get(`/api/chats/${ids[1]}/events/0`)).task.why, "1 tasks are running");
      await s.post(`/api/chats/${ids[2]}/retry`);
      await reach(s, ids[2], "running");
      assert.equal(await state(s, ids[1]), "queued");
      for (const i of ids) await reach(s, i, "done");
    }),

    t.test("a budget pauses a task, and raising it lets it go on", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : last(body).type === "tool_result" ? anthropic({ text: "end" }) : anthropic({ tool: { name: "list_files", input: { path: "." } }, tokens: 5000 })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const { id } = await s.post("/api/chats", { workspace: s.workspace, prompt: "go", budget: { tokens: 4000 } });
      await reach(s, id, "paused");
      assert.match((await eventsOf(s, id)).at(-1).text, /5005 of 4000 tokens/);
      assert.equal(p.requests.length, 1);
      await s.post(`/api/chats/${id}/budget`, { tokens: 0, cost: 1, minutes: 0 });
      await s.post(`/api/chats/${id}/retry`);
      await reach(s, id, "done");
    }),

    t.test("a project's day has a price", async () => {
      const p = await fakeProvider(() => anthropic({ text: "ok", tokens: 1000000 }));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.post("/api/projects", { id: "p", folder: s.workspace, daily_cost: 3 });
      const one = await s.post("/api/chats", { project: "p", prompt: "a" });
      await reach(s, one.id, "done");
      const two = await s.post("/api/chats", { project: "p", prompt: "b" });
      assert.equal(await state(s, two.id), "queued");
      assert.match((await s.get(`/api/chats/${two.id}/events/0`)).task.why, /budget for today/);
    }),

    t.test("a question with an answer, a todo list, notes, and the end of a long result", async () => {
      const calls = [
        ["ask", { question: "Which?", options: ["red", "blue"] }],
        ["todo", { items: [{ text: "paint", status: "in_progress" }] }],
        ["note_set", { key: "color", value: "red" }],
        ["shell", { script: "seq 1 20000" }],
      ];
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const n = body.messages.filter((m) => m.role === "assistant").length;
        if (n < calls.length) return anthropic({ tool: { id: `t${n}`, name: calls[n][0], input: calls[n][1] } });
        const id = /read_result with id (\S+) has/.exec(texts(body).join("\n"))[1];
        return n === calls.length ? anthropic({ tool: { id: "r", name: "read_result", input: { id, pattern: "12345" } } }) : anthropic({ text: "end" });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const asked = (await s.until("the question", (r) => r.events.at(-1).kind === "question" && r.task.state === "waiting")).at(-1);
      await s.post(`/api/chats/${s.id}/answer`, { id: asked.id, text: "green" });
      const events = await s.idle();
      const results = events.filter((e) => e.kind === "tool_result").map((e) => e.text);
      assert.equal(results[0], "The user answered: green");
      assert.equal(results[4], "12345\t12345\n");
      assert.deepEqual(await s.get(`/api/chats/${s.id}/notes`), { color: "red" });
      assert.ok(texts(p.requests.at(-1).body).some((x) => x.includes('<context name="Your todo list">\n- [ ] paint (in_progress)')));
    }),

    t.test("pause, resume, cancel with what is below, clone", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const all = texts(body).join("\n");
        if (all.includes("SUB-PROMPT") && !all.includes("parent")) return slow("sleep 30");
        if (all.includes("simple")) return last(body).type === "tool_result" ? anthropic({ text: "end" }) : slow("sleep 0.6");
        return last(body).type === "tool_result" ? slow("sleep 30") : anthropic({ tool: { name: "task_spawn", input: { title: "x", prompt: "SUB-PROMPT" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const { id } = await s.post("/api/chats", { workspace: s.workspace, prompt: "simple" });
      await sleep(200);
      await s.post(`/api/chats/${id}/pause`);
      await reach(s, id, "paused");
      // The running call was finished first.
      assert.equal((await eventsOf(s, id)).at(-1).kind, "tool_result");
      await s.post(`/api/chats/${id}/retry`);
      await reach(s, id, "done");
      const copy = await s.post(`/api/chats/${id}/clone`);
      await reach(s, copy.id, "done");
      await s.say("parent");
      await s.until("both to work", (r) => r.events.filter((e) => e.kind === "approval").length === 1);
      const sub = (await s.get("/api/chats")).find((c) => c.parent === s.id);
      await reach(s, sub.id, "running");
      await s.post(`/api/chats/${s.id}/cancel`);
      assert.deepEqual([await state(s, s.id), await state(s, sub.id)], ["cancelled", "cancelled"]);
      assert.equal((await s.post(`/api/chats/${s.id}/messages`, { text: "x" })).status, 400);
    }),

    t.test("jobs: a slow command moves on, input arrives, the end is a message", async () => {
      const calls = [
        ["shell", { script: "echo early; sleep 2; echo late", timeout_s: 1 }],
        ["job_start", { name: "cat", script: "echo ready; read x; echo got:$x; sleep 0.7; exit 4" }],
      ];
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const n = body.messages.filter((m) => m.role === "assistant").length, all = texts(body).join("\n");
        if (n < 2) return anthropic({ tool: { id: `t${n}`, name: calls[n][0], input: calls[n][1] } });
        const cat = /Started job (\S+)\./.exec(all)[1];
        if (n === 2) return anthropic({ tool: { id: "i", name: "job_input", input: { job: cat, text: "hey\n" } } });
        if (n === 3) return anthropic({ tool: { id: "w", name: "job_wait", input: { job: cat } } });
        return anthropic({ text: all.includes("late") ? "all seen" : "waiting" });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const events = await s.until("the job's end", (r) => !r.running && r.events.at(-1).text === "all seen");
      const results = events.filter((e) => e.kind === "tool_result").map((e) => e.text);
      assert.match(results[0], /still running after 1 seconds[^]*as job[^]*early/);
      assert.match(results[3], /ready\ngot:hey\n[^]*\[exit status 4, [\d.]+ s\]/);
      const told = events.filter((e) => e.kind === "user" && e.by?.startsWith("job:"));
      assert.equal(told.length, 1);
      assert.match(told[0].text, /ended: exit status 0[^]*early\nlate/);
    }),

    t.test("terminals: typed into by the task, and by the user, across a restart of the server", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const n = body.messages.filter((m) => m.role === "assistant").length, id = /Opened terminal (\S+) in /.exec(texts(body).join("\n"))?.[1];
        if (n === 0) return anthropic({ tool: { id: "o", name: "terminal_open", input: { script: "PS1='$ ' exec bash --norc -i" } } });
        if (n === 1) return anthropic({ tool: { id: "s", name: "terminal_send", input: { job: id, keys: "tty -s && echo is-a-$((40+2))<enter>" } } });
        return anthropic({ text: "end" });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const events = await s.idle();
      assert.match(events.findLast((e) => e.kind === "tool_result").text, /\nis-a-42\n\$[^]*cursor at row 3/);
      const [job] = await s.get(`/api/chats/${s.id}/jobs`);
      assert.deepEqual([job.terminal, job.state], [true, "running"]);
      await s.post(`/api/jobs/${job.id}/input`, { text: "exit 3\r" });
      for (let i = 0; i < 60 && (await s.get(`/api/jobs/${job.id}`)).state === "running"; i++) await sleep(50);
      assert.equal((await s.get(`/api/jobs/${job.id}`)).state, "exit status 3");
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
  assert.match(first.messages[0].content.map((c) => c.text).join(""), /hello[^]*fine[^]*use it a/);
  // ... and from there on requests grow at the end again.
  assert.deepEqual([second.tools, second.messages.slice(0, 1)], [first.tools, first.messages]);
  assert.match(review.messages[0].content[0].text, new RegExp(`<mcp_tool server="${remote.url}" tool="echo.item">`));

  await s.say("use it dangerous");
  events = await s.until("the refusal", (r) => !r.running && r.events.at(-1).kind === "assistant" && r.events.some((e) => e.text?.startsWith("Auto-denied")));
  assert.equal(remote.log.calls.length, 1);

  await s.post(`/api/chats/${s.id}/profile`, { profile: "openai" });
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
      const s = await start({ OPENAI_BASE_URL: openai.url, ANTHROPIC_BASE_URL: claude.url }, (c) => { c.default_profile = "openai"; });
      await s.say("compute");
      const events = await s.idle();
      assert.equal(events.at(-1).text, "openai done");
      const sent = openai.requests.at(-1).body.input, input = sent.slice(sent.findIndex((i) => i.type === "reasoning") - 1);
      assert.equal(input[1].encrypted_content, "ENC");
      assert.deepEqual([input[3].call_id, input[3].output.startsWith("42\n")], ["c1", true]);
      assert.equal(openai.requests[0].headers.authorization, "Bearer secret-o");
      await s.post(`/api/chats/${s.id}/profile`, { profile: "anthropic" });
      await s.say("and now?");
      await s.until("the switch", (r) => !r.running && r.events.at(-1).text === "switched");
      const [m] = claude.requests[0].body.messages;
      assert.match(m.content.map((c) => c.text).join(""), /openai done[^]*and now\?/);
    }),

    t.test("Claude subscription: tools run here, the session is resumed", async () => {
      const seen = [];
      const query = async function* ({ prompt, options }) {
        seen.push({ prompt, options });
        yield { type: "system", subtype: "init", session_id: "sess-1" };
        let text = "plain";
        if (options.systemPrompt.startsWith(REVIEWER)) text = '{"decision":"allow","reason":"ok"}';
        else if (prompt.trim().endsWith("use a tool")) {
          const client = await sdkClient(options);
          const calls = [{ name: "shell", arguments: { script: "echo from-shell" } }, { name: "srv__echo_item", arguments: { item: { tags: ["b"] } } }];
          text = "got";
          for (const c of calls) text += ` ${(await client.callTool(c)).content[0].text}`;
        }
        for (const thinking of ["I ", "wonder"]) yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking } } };
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
        yield { type: "assistant", message: { usage: { input_tokens: 10, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", result: text };
      };
      const remote = await fakeMcp("bearer");
      cleanups.push(remote.close);
      const s = await start(await startService(query), (c) => { c.default_profile = "claude"; });
      const origin = s.base;
      assert.equal((await s.post("/api/mcp", { name: "srv", url: remote.url, auth: "bearer", token: "sesame", origin })).status, 202);
      await connected(s, "srv");
      await s.say("use a tool");
      let events = await s.idle();
      assert.equal(events.at(-1).thinking, "I wonder");
      assert.deepEqual(seen[0].options.thinking, { type: "adaptive", display: "summarized" });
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

test("a task that is about to start never looks idle, and only one turn takes a message", async () => {
  let asked = 0;
  const p = await fakeProvider(() => { asked++; return anthropic({ text: "ok" }); });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  // The server is gone, so that only the turns started here are at work.
  const { DatabaseSync } = await import("node:sqlite");
  const { spawn } = await import("node:child_process");
  s.child.kill("SIGKILL");
  await sleep(100);
  const db = new DatabaseSync(path.join(s.root, "state/pleico.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  const row = () => db.prepare("SELECT active, wake, outcome FROM tasks WHERE id = ?").get(s.id);
  const turn = () => new Promise((r) => spawn(process.env.PLEICO_BIN, ["turn", s.id], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: path.join(s.root, "state"), PLEICO_SHARE: path.resolve(import.meta.dirname, ".."), ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: p.url } }).on("exit", r));
  db.prepare("INSERT INTO messages (id, task, text, sender, at) VALUES ('m1', ?, 'hello', '', 1)").run(s.id);
  db.prepare("UPDATE tasks SET wake = 1 WHERE id = ?").run(s.id);
  let idle = false, over = false;
  const both = Promise.all([turn(), turn()]).then((codes) => { over = true; return codes; });
  while (!over) { const r = row(); if (!r.active && !r.wake && !r.outcome) idle = true; await sleep(1); }
  assert.deepEqual(await both, [0, 0]);
  assert.deepEqual([idle, asked, { ...row() }], [false, 1, { active: 0, wake: 0, outcome: "done" }]);
  db.prepare("UPDATE tasks SET wake = 1, state = 'paused' WHERE id = ?").run(s.id);
  assert.equal(await turn(), 0);
  assert.equal(asked, 1);
  db.close();
});

test("thinking is asked for, kept to read, and sent back as each provider wants it", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("Claude: a summary for tasks, none for the approver's questions", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : body.messages.length === 1 ? anthropic({ thinking: "hmm", tool: { name: "shell", input: { script: "true" } } }) : anthropic({ text: "ok" })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      const events = await s.idle();
      assert.equal(events.find((e) => e.kind === "assistant").thinking, "hmm");
      for (const r of p.requests) assert.equal(r.body.thinking.display, isReview(r.body) ? undefined : "summarized");
    }),

    t.test("OpenAI: with a summary, or without one if the organization may not have it", async () => {
      const done = (text) => [{ type: "response.reasoning_summary_part.added" }, { type: "response.reasoning_summary_text.delta", delta: "First, " }, { type: "response.reasoning_summary_text.delta", delta: "add." }, { type: "response.output_text.delta", delta: text },
        { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }, { type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 5 } } }];
      for (const allowed of [true, false]) {
        const p = await fakeProvider((body) => (!allowed && body.reasoning.summary ? { status: 400, error: { error: { message: "Your organization must be verified to generate reasoning summaries." } } } : done("42")));
        const s = await start({ OPENAI_BASE_URL: p.url }, (c) => { c.default_profile = "openai"; });
        await s.say("go");
        const events = await s.idle();
        assert.deepEqual([events.at(-1).text, events.at(-1).thinking], ["42", "First, add."]);
        assert.deepEqual(p.requests.map((r) => r.body.reasoning.summary), allowed ? ["auto"] : ["auto", undefined]);
      }
    }),

    t.test("DeepSeek: every reply's reasoning goes back, or it refuses the next request", async () => {
      const p = await fakeProvider((body) => {
        if (body.messages.some((m) => m.role === "assistant" && !m.reasoning_content)) return { status: 400, error: { error: { message: "reasoning_content must be passed back" } } };
        return [{ choices: [{ delta: { reasoning_content: "let me " } }] }, { choices: [{ delta: { reasoning_content: "see" } }] }, { choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }];
      });
      const s = await start({}, (c, profile) => { c.providers.push({ name: "deep", kind: "chat", base_url: p.url, key_env: "" }); c.profiles.push({ ...profile("openai"), name: "deep", provider: "deep", model: "deepseek" }); c.default_profile = "deep"; });
      await s.say("one");
      await s.idle();
      await s.say("two");
      const events = await s.until("the second reply", (r) => !r.running && r.events.filter((e) => e.kind === "assistant").length === 2);
      assert.deepEqual(events.filter((e) => e.kind === "assistant").map((e) => e.thinking), ["let me see", "let me see"]);
      assert.equal(p.requests[1].body.messages.find((m) => m.role === "assistant").reasoning_content, "let me see");
    }),
  ]);
});
