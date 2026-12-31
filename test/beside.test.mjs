// Calls of one reply that run at the same time, and what becomes of them when something goes wrong.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fakeMcp, sdkClient } from "../claude-service/fakes.mjs";
import { anthropic, cleanups, fakeProvider, isReview, REVIEWER, start, startService, verdict } from "./helpers.mjs";
import { laptop } from "./laptop.mjs";
import { answers, told, wait } from "./services-setup.mjs";

const call = (id, name, input) => ({ id, name, input });
const END = anthropic({ text: "END" });
/** What the model was given back, by the ids of its calls, in the order it got them. */
const given = (body) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").map((c) => [c.tool_use_id, c.content]);

/** A server with an MCP server `far`, whose tools take their time. `script(body, n)`: the model. */
async function setup(script, { judge = () => "allow", query, change } = {}) {
  const remote = await fakeMcp("none", { slow: true });
  cleanups.push(remote.close);
  const p = await fakeProvider((b) => (isReview(b) ? verdict(judge(JSON.stringify(b.messages))) : script(b, answers(b))));
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...(await startService(query)) }, change);
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 10000 }); try { return d.prepare(sql).all(...args); } finally { d.close(); } };
  assert.equal((await s.post("/api/mcp", { name: "far", url: remote.url, auth: "none", origin: s.base })).status, 202);
  await wait("the MCP server", () => db("SELECT 1 FROM mcp_tools WHERE tool = 'look'").length);
  const look = (id) => s.get(`/api/chats/${id}/events/0`);
  const until = async (id, state) => {
    let r;
    try { return await wait(`${id} to be ${state}`, async () => { r = await look(id); return r.task.state === state && r; }); } catch (e) { throw new Error(`${e.message}; it is ${r.task.state}: ${JSON.stringify(r.events.map((e) => [e.kind, e.name, (e.text ?? "").slice(0, 200)]))}`); }
  };
  const go = async (more = {}) => (await s.post("/api/chats", { workspace: s.workspace, prompt: "go", ...more })).id;
  const kill = (name) => process.kill(-Number(readFileSync(path.join(s.state, "run", `${name}.pid`), "utf8")), "SIGKILL");
  return { ...s, p, log: remote.log, db, look, until, go, kill };
}
const results = (r) => r.events.filter((e) => e.kind === "tool_result").map((e) => [e.id, e.text]);
const looks = (n, ms) => Array.from({ length: n }, (_, i) => call(`l${i}`, "far__look", { ms, n: i }));

test("calls of one reply", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("several slow ones take about as long as one, and the results are in the order of the calls", async () => {
      // The first is the slowest, so that the results come in another order than the calls.
      const calls = [2000, 1500, 1500, 1500, 1500].map((ms, i) => call(`l${i}`, "far__look", { ms, n: i }));
      const s = await setup((b, n) => (n ? END : anthropic({ tools: calls })));
      writeFileSync(path.join(s.workspace, "f"), "x");
      const r = await s.until(await s.go(), "done");
      const at = (kind) => r.events.filter((e) => e.kind === kind).map((e) => e.at);
      const took = at("tool_result").at(-1) - at("assistant")[0];
      assert.equal(s.log.most, 5);
      assert.ok(took < 5000, `8 seconds of work took ${took} ms`);
      assert.deepEqual(results(r), calls.map((c, i) => [c.id, `did ${i}`]));
      assert.deepEqual(given(s.p.requests.at(-1).body).map((x) => x[0]), calls.map((c) => c.id));
      assert.deepEqual([s.db("SELECT * FROM asides"), readdirSync(path.join(s.state, "run")).filter((f) => f.startsWith("s"))], [[], []]);
    }),

    t.test("what changes something keeps its place and never overlaps", async () => {
      const calls = [call("a", "far__look", { ms: 1500, n: "a" }), call("b", "far__look", { ms: 1500, n: "b" }), call("c", "far__change", { ms: 300, n: "c" }), call("d", "far__change", { ms: 100, n: "d" }),
        call("w", "write_file", { path: "f", content: "needle" }), call("r", "read_file", { path: "f" }), call("s1", "search", { pattern: "needle" }), call("s2", "search", { pattern: "nothing-like-it" }), call("e", "far__look", { ms: 100, n: "e" })];
      const s = await setup((b, n) => (n ? END : anthropic({ tools: calls })));
      const r = await s.until(await s.go(), "done");
      const order = s.log.order;
      assert.deepEqual([order.slice(0, 2).sort(), order.slice(2, 4).sort(), order.slice(4)], [["+a", "+b"], ["-a", "-b"], ["+c", "-c", "+d", "-d", "+e", "-e"]]);
      const got = Object.fromEntries(results(r));
      assert.deepEqual(results(r).map((x) => x[0]), calls.map((c) => c.id));
      // Two searches at once don't get each other's output.
      assert.match(got.r, /needle/); assert.match(got.s1, /f:1:needle/); assert.doesNotMatch(got.s2, /needle/);
    }),

    t.test("the user is asked for one at a time, in order, and a no or a failure is that call's alone", async () => {
      const calls = [call("a", "far__look", { ms: 50, n: "a" }), call("b", "far__look", { ms: 50, n: "ASK-b" }), call("x", "search", { pattern: "(" }), call("c", "far__look", { ms: 50, n: "ASK-c" }), call("d", "far__look", { ms: 50, n: "d" })];
      const s = await setup((b, n) => (n ? END : anthropic({ tools: calls })), { judge: (q) => (q.includes("ASK") ? "ask" : "allow") });
      const id = await s.go();
      const asked = async (n) => wait(`question ${n}`, async () => (await s.look(id)).events.filter((e) => e.kind === "approval_request")[n - 1]);
      const first = await asked(1);
      assert.match(first.input, /ASK-b/);
      // What was allowed before runs already.
      await wait("the first", () => s.log.order.includes("-a"));
      assert.ok(!s.log.order.includes("+d") && (await s.look(id)).events.filter((e) => e.kind === "approval_request").length === 1);
      await s.post(`/api/chats/${id}/decisions`, { id: first.id, decision: "deny", reason: "not b" });
      const second = await asked(2);
      assert.match(second.input, /ASK-c/);
      await s.post(`/api/chats/${id}/decisions`, { id: second.id, decision: "allow", reason: "but only once" });
      const got = results(await s.until(id, "done"));
      assert.deepEqual(got.map((x) => x[0]), ["a", "b", "x", "c", "d"]);
      assert.match(got[1][1], /declined this call: not b/); assert.match(got[2][1], /regex parse error/);
      assert.equal(got[3][1], "did ASK-c\n\n[The user allowed this and says: but only once]");
      assert.equal(got[4][1], "did d");
      assert.ok(!s.log.order.includes("+ASK-b"));
    }),

    t.test("waiting for several subtasks takes as long as the slowest", async () => {
      let kids = [];
      const s = await setup((b, n) => {
        if (told(b).includes("KID")) return n ? anthropic({ text: `REPORT ${/KID(\d)/.exec(told(b))[1]}` }) : anthropic({ tools: [call("k", "far__look", { ms: 1000, n: "kid" })] });
        if (n === 0) return anthropic({ tools: [1, 2, 3].map((i) => call(`s${i}`, "task_spawn", { title: `k${i}`, prompt: `KID${i}` })) });
        if (n === 1) { kids = given(b).map((x) => /subtask (c[0-9a-f-]+)/.exec(x[1])[1]); return anthropic({ tools: kids.map((k, i) => call(`w${i}`, "task_wait", { task: k })) }); }
        return END;
      });
      const r = await s.until(await s.go(), "done");
      assert.deepEqual(results(r).slice(3).map((x) => [x[0], /REPORT \d/.exec(x[1])?.[0]]), [["w0", "REPORT 1"], ["w1", "REPORT 2"], ["w2", "REPORT 3"]]);
      assert.ok(!r.events.some((e) => e.by?.startsWith("task:")), "no report comes twice");
    }),

    t.test("a turn that dies is followed by one that waits for the same calls", async () => {
      const s = await setup((b, n) => (n ? END : anthropic({ tools: looks(3, 2500) })));
      const id = await s.go();
      await wait("all to run", () => s.log.most === 3);
      s.kill(id);
      const r = await s.until(id, "done");
      assert.ok(r.events.some((e) => e.name === "revived"));
      assert.deepEqual(results(r), [["l0", "did 0"], ["l1", "did 1"], ["l2", "did 2"]]);
      assert.equal(s.log.calls.length, 3, "none is made twice");
    }),

    t.test("if a call dies as well, a tool of others isn't called again, and one that only looks is", async () => {
      const s = await setup((b, n) => (n ? END : anthropic({ tools: [...looks(2, 4000), call("s", "search", { pattern: "needle" })] })));
      writeFileSync(path.join(s.workspace, "f"), "needle");
      const id = await s.go();
      await wait("the search's answer", () => s.db("SELECT 1 FROM asides WHERE call = 's' AND answer IS NOT NULL").length && s.log.most === 2);
      const [{ id: aside }] = s.db("SELECT id FROM asides WHERE call = 'l0'"), [{ id: search }] = s.db("SELECT id FROM asides WHERE call = 's'");
      s.kill(aside);
      // As if both had died long ago.
      s.db("UPDATE asides SET at = 1, answer = NULL WHERE id IN (?, ?)", aside, search);
      s.kill(id);
      const got = Object.fromEntries(results(await s.until(id, "done")));
      assert.match(got.l0, /^(Command interrupted|This call ended without an answer)/);
      assert.equal(got.l1, "did 1");
      assert.match(got.s, /f:1:needle/);
      assert.equal(s.log.calls.length, 2);
    }),

    t.test("Stop ends them all, and each has one result", async () => {
      const s = await setup((b) => (told(b).includes("again") ? END : anthropic({ tools: [...looks(2, 30000), call("w", "shell", { script: "touch ran" })] })));
      const id = await s.go();
      await wait("both to run", () => s.log.most === 2);
      const pids = s.db("SELECT id FROM asides").map((a) => Number(readFileSync(path.join(s.state, "run", `${a.id}.pid`), "utf8")));
      assert.equal(pids.length, 2);
      await s.post(`/api/chats/${id}/stop`);
      const r = await s.until(id, "paused");
      assert.deepEqual(results(r).map((x) => [x[0], x[1].slice(0, 11)]), [["l0", "Interrupted"], ["l1", "Interrupted"], ["w", "Interrupted"]]);
      for (const pid of pids) await wait("their end", () => { try { process.kill(-pid, 0); return false; } catch { return true; } });
      assert.ok(!existsSync(path.join(s.workspace, "ran")));
      await s.post(`/api/chats/${id}/messages`, { text: "again" });
      await s.until(id, "done");
      assert.deepEqual(given(s.p.requests.at(-1).body).map((x) => x[0]), ["l0", "l1", "w"]);
    }),

    t.test("with a Claude subscription as well", async () => {
      const got = [];
      const query = async function* ({ options }) {
        yield { type: "system", subtype: "init", session_id: "sess-1" };
        if (options.systemPrompt.startsWith(REVIEWER)) return void (yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: '{"decision":"allow","reason":"ok"}' } } }, yield { type: "result", subtype: "success", result: "" });
        const client = await sdkClient(options);
        const { tools } = await client.listTools();
        got.push(tools.filter((x) => x.annotations?.readOnlyHint).map((x) => x.name));
        const run = (name, input) => client.callTool({ name, arguments: input }).then((r) => r.content[0].text);
        got.push(await Promise.all([1, 2, 3].map((n) => run("far__look", { ms: 1000, n }))));
        got.push(await run("far__change", { ms: 10, n: 4 }));
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "END" } } };
        yield { type: "result", subtype: "success", result: "END" };
      };
      const s = await setup(() => END, { query, change: (c) => { c.default_profile = "claude"; } });
      const r = await s.until(await s.go(), "done");
      assert.ok(got[0].includes("far__look") && got[0].includes("search") && !got[0].includes("far__change") && !got[0].includes("shell") && !got[0].includes("write_file"));
      assert.deepEqual(got.slice(1), [["did 1", "did 2", "did 3"], "did 4"]);
      assert.equal(s.log.most, 3);
      assert.deepEqual(r.events.filter((e) => e.calls?.length).map((e) => e.calls.length), [3, 1]);
      assert.deepEqual(results(r).map((x) => x[1]), ["did 1", "did 2", "did 3", "did 4"]);
    }),

    t.test("on another machine as well, if it has the same version", async () => {
      const both = anthropic({ tools: [call("s1", "search", { pattern: "one" }), call("s2", "search", { pattern: "two" }), call("r", "read_file", { path: "f" })] });
      const s = await laptop((b, n) => (n ? "END" : both));
      await s.login(); await s.serve();
      writeFileSync(path.join(s.folder, "f"), "one\ntwo\n");
      for (const other of [false, true]) {
        // Said again with each question of the machine, so the task has to be quick; else both are the same.
        if (other) s.serverDb("UPDATE machines SET version = 'other'");
        const r = await s.ends(await s.task("go"));
        const got = results(r);
        assert.deepEqual(got.map((x) => x[0]), ["s1", "s2", "r"]);
        assert.match(got[0][1], /f:1:one/); assert.match(got[1][1], /f:2:two/); assert.match(got[2][1], /one/);
        assert.doesNotMatch(got[0][1], /two/);
      }
    }),
  ]);
});

test("long results, and other machines", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("of MCP tools can be read whole, and a profile says what is long", async () => {
      const s = await setup((b, n) => (n === 0 ? anthropic({ tools: [call("a", "far__look", { ms: 1, lines: 9000 })] }) : n === 1 ? anthropic({ tools: [call("b", "read_result", { id: /with id (r[0-9a-f-]+)/.exec(given(b)[0][1])?.[1], pattern: "line 4500" })] }) : END));
      const [a, b] = results(await s.until(await s.go(), "done"));
      assert.ok(a[1].length > 29000 && a[1].length < 31000 && !a[1].includes("line 4500\n"));
      assert.match(b[1], /4501\tline 4500/);
      await s.configure((c, profile) => { profile("anthropic").result_limit = 2000; });
      const [short] = results(await s.until(await s.go(), "done"));
      assert.ok(short[1].length < 2300, `${short[1].length}`);
      const { config } = await s.get("/api/config");
      config.profiles[0].result_limit = 5;
      assert.match((await s.post("/api/config", config)).error, /longest result/);
    }),

    t.test("files on another machine are written freely in the project's folder, but for the same few", async () => {
      const w = (p) => ["write_file", { path: p, content: "x" }];
      const s = await laptop([w("src/a"), w("AGENTS.md"), w("way/hook"), w("../other/a")]);
      mkdirSync(path.join(s.folder, ".github"));
      symlinkSync(".github", path.join(s.folder, "way"));
      await s.login(); await s.serve();
      const r = await s.ends(await s.task("go"));
      assert.equal(readFileSync(path.join(s.folder, "src/a"), "utf8"), "x");
      assert.deepEqual(s.judged.map((j) => /path[\\":]+([^"\\]+)/.exec(j)[1]), ["AGENTS.md", "way/hook"]);
      assert.match(results(r)[3][1], /Refused by the machine/);
    }),

    t.test("cut on another machine are read there", async () => {
      const s = await laptop((b, n) => [["shell", { script: "seq 1 20000" }], ["read_result", { id: /with id (r[0-9a-f-]+)/.exec(given(b).at(-1)?.[1] ?? "")?.[1], pattern: "10017" }]][n] ?? "END");
      await s.login(); await s.serve();
      const r = await s.ends(await s.task("go"));
      assert.match(results(r)[1][1], /10017\t10017/);
    }),
  ]);
});

test("a reply that broke off is finished, not made again", async () => {
  const cut = (events) => Object.assign(events.slice(0, -2), { breaks: true });
  const p = await fakeProvider((b, n) => [
    cut(anthropic({ thinking: "hm", text: "The first half, " })),
    // A call that isn't whole is no call.
    cut(anthropic({ text: "and more, ", tool: { id: "x", name: "shell", input: { script: "touch ran" } } })),
    anthropic({ text: "and the end." }),
  ][n - 1]);
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.say("tell me");
  const events = await s.until("the end", (r) => r.task.state === "done");
  assert.deepEqual(events.filter((e) => e.kind === "assistant").map((e) => e.text), ["The first half, ", "and more, ", "and the end."]);
  assert.ok(events.every((e) => !e.calls?.length) && !existsSync(path.join(s.workspace, "ran")));
  const db = new DatabaseSync(path.join(s.state, "pleico.db"), { readOnly: true });
  assert.equal(db.prepare("SELECT report FROM tasks").get().report, "The first half, and more, and the end.");
  db.close();
  const last = p.requests.at(-1).body.messages;
  assert.deepEqual(last.slice(0, p.requests[1].body.messages.length), p.requests[1].body.messages);
  assert.deepEqual(last.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.match(last.at(-1).content.at(-1).text, /connection broke[^]*exactly where it ended/);
});

test("a task moves up to the profile that it names", async () => {
  const p = await fakeProvider((b, n) => (b.model === "m-named" ? anthropic({ text: "END" }) : anthropic({ tools: [call(`e${n}`, "escalate", { why: "stuck", profile: n === 1 ? "nobody" : "named" })] })));
  const s = await start({ ANTHROPIC_BASE_URL: p.url }, (c, profile) => {
    for (const name of ["usual", "named"]) c.profiles.push({ ...profile("anthropic"), name, model: `m-${name}` });
    profile("anthropic").escalate = "usual";
  });
  await s.say("go");
  const events = await s.until("the end", (r) => r.task.state === "done");
  assert.match(events.find((e) => e.kind === "tool_result").text, /no profile called nobody\. There are: .*named/);
  assert.deepEqual(events.filter((e) => e.kind === "profile").map((e) => e.name), ["named"]);
});
