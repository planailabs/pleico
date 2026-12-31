// Scripts that a task writes: code_run and code_search.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fakeMcp } from "../claude-service/fakes.mjs";
import { anthropic, cleanups, fakeProvider, isReview, sleep, start, startService, verdict } from "./helpers.mjs";
import { answers, wait } from "./services-setup.mjs";

const run = (code, more = {}) => ({ name: "code_run", input: { code, ...more } });

/** A task that makes these calls one after the other. `judge` decides about what a review says of a call. */
async function setup(calls, { project = {}, judge = () => "allow", mcp = false } = {}) {
  const judged = [], remote = mcp && (await fakeMcp("none", { slow: true }));
  if (remote) cleanups.push(remote.close);
  const p = await fakeProvider((b) => {
    if (isReview(b)) { const q = JSON.stringify(b.messages); judged.push(q); const d = judge(q); return typeof d === "string" ? verdict(d) : anthropic({ text: JSON.stringify(d) }); }
    const n = answers(b);
    return n < calls.length ? anthropic({ tool: { id: `c${n}`, ...calls[n] } }) : anthropic({ text: "END" });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...(await startService()) });
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 10000 }); try { return d.prepare(sql).all(...args); } finally { d.close(); } };
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", ...project })).status, 200);
  if (mcp) {
    assert.equal((await s.post("/api/mcp", { name: "far", url: remote.url, auth: "none", origin: s.base })).status, 202);
    await wait("the MCP server", () => db("SELECT 1 FROM mcp_tools WHERE tool = 'change'").length);
  }
  const until = async (id, state) => { let r; await wait(`${id} to be ${state}`, async () => { r = await s.get(`/api/chats/${id}/events/0`); return r.task.state === state; }); return r; };
  const go = async () => (await s.post("/api/chats", { project: "p", prompt: "go" })).id;
  return { ...s, p, db, judged, remote, until, go, results: (r) => r.events.filter((e) => e.kind === "tool_result").map((e) => e.text), of: (r, kind) => r.events.filter((e) => e.kind === kind) };
}

test("scripts of a task", { concurrency: 4 }, async (t) => {
  const is = (name, f) => t.test(name, f);
  await Promise.all([
    is("one command's output goes through the script into another", async () => {
      const s = await setup([
        run('const { output } = await shell({ script: "seq 1 20000" });\nconst odd = output.trim().split("\\n").filter((n) => n % 2);\nawait write_file({ path: "odd", content: odd.join("\\n") + "\\n" });\nconst r = await shell({ script: "cat - odd | wc -l; exit 3", stdin: odd.slice(0, 5).join("\\n") + "\\n" });\nconsole.log("odd", odd.length); return [r.code, r.output.trim(), output.length]', { why: "count odd numbers" }),
        run('await write_file({ path: "a.txt", content: "x\\n\\ty\\n" }); return [await read_file({ path: "a.txt" }), await read_file({ path: "a.txt", offset: 2 })]'),
        run('try { await read_file({ path: "none" }) } catch (e) { return e.tool + ": " + e.message }'),
        run("return nope"),
        run('return "plain\\ntext"'),
      ]);
      const r = await s.until(await s.go(), "done"), said = s.results(r);
      assert.equal(said[0], '[3,"10005",108894]\n\n[log]\nodd 10000');
      assert.deepEqual(JSON.parse(said[1]), ["x\n\ty\n", "\ty\n"]);
      assert.match(said[2], /^read_file: .*none/);
      assert.match(said[3], /^The script failed: ReferenceError.*nope/);
      assert.equal(said[4], "plain\ntext");
      // Each call is in the log, and judged by itself, with what the script is for.
      assert.deepEqual(s.of(r, "code_call").slice(0, 3).map((e) => [e.id, e.name, JSON.parse(e.input).script]), [["code:c0/1", "shell", "seq 1 20000"], ["code:c0/2", "write_file", undefined], ["code:c0/3", "shell", "cat - odd | wc -l; exit 3"]]);
      assert.equal(s.of(r, "code_result").length, 7);
      assert.ok(s.judged.length === 2 && s.judged.every((q) => q.includes("count odd numbers")), String(s.judged.length));
      // The model knows of its own calls only, and never sees what stayed in the script.
      const last = JSON.stringify(s.p.requests.at(-1));
      assert.ok(!last.includes("code:c0") && !last.includes("19998"));
      assert.equal(s.db("SELECT result_limit AS n FROM tasks")[0].n, 0);
    }),
    is("a call that isn't allowed throws, and the rest goes on", async () => {
      const s = await setup([run('const out = []; for (const f of ["touch good", "touch bad"]) try { await shell({ script: f }); out.push("ok") } catch (e) { out.push(e.message) } return out')], { judge: (q) => (q.includes("touch bad") ? "deny" : "allow") });
      const said = JSON.parse(s.results(await s.until(await s.go(), "done"))[0]);
      assert.equal(said[0], "ok"); assert.match(said[1], /^Not run/);
      assert.ok(existsSync(path.join(s.workspace, "good")) && !existsSync(path.join(s.workspace, "bad")));
    }),
    is("calls made together are judged together, each by itself", async () => {
      const each = (q) => ({ decisions: [...q.matchAll(/<tool_call n=\\\"(\d+)\\\"[^>]*>\\n(.*?)<\/tool_call>/g)].map(([, n, input]) => ({ n: Number(n), decision: input.includes("bad") ? "deny" : input.includes("odd") ? "ask" : "allow", reason: `because ${n}` })) });
      const s = await setup([
        run('const all = await Promise.allSettled(["a", "bad", "b", "odd1", "odd2"].map((n) => shell({ script: "touch " + n }))); return all.map((r) => r.status[0] + (r.reason?.message ?? ""))', { why: "make files" }),
        run('return (await Promise.allSettled([shell({ script: "echo x > c" }), read_file({ path: "none" })])).map((r) => r.status)'),
      ], { judge: (q) => (q.includes("n=\\\"2") ? each(q) : "allow") });
      const id = await s.go(), r = await s.until(id, "waiting"), asked = s.of(r, "approval_request");
      assert.equal(s.judged.length, 1);
      assert.deepEqual([asked.length, asked[0].name, Object.entries(JSON.parse(asked[0].input)).map(([k, v]) => [k, v.script])], [1, "several calls", [["1. shell", "touch odd1"], ["2. shell", "touch odd2"]]]);
      assert.match(asked[0].text, /2 calls at once. because 4 because 5\nThe task says why: make files/);
      assert.equal(existsSync(path.join(s.workspace, "a")), false);
      assert.ok((await s.post(`/api/chats/${id}/decisions`, { id: asked[0].id, decision: "always" })).status >= 400);
      await s.post(`/api/chats/${id}/decisions`, { id: asked[0].id, decision: "allow" });
      const end = await s.until(id, "done"), [first, second] = s.results(end).map((x) => JSON.parse(x));
      assert.deepEqual([first[0], first[2], first[3], first[4]], ["f", "f", "f", "f"]); assert.match(first[1], /^rNot run. because 2/);
      for (const [f, is] of [["a", true], ["bad", false], ["b", true], ["odd1", true], ["odd2", true]]) assert.equal(existsSync(path.join(s.workspace, f)), is, f);
      assert.deepEqual(s.of(end, "approval").map((e) => e.text).slice(0, 2), ["Auto-approved 2 calls: because 1 because 3", "Auto-denied: because 2"]);
      // One that needs nobody doesn't make a batch.
      assert.deepEqual(second, ["fulfilled", "rejected"]); assert.equal(s.judged.length, 2);
    }),
    is("a long call among several is judged alone and whole", async () => {
      const s = await setup([
        run('const long = "#" + "x".repeat(30000) + "MIDDLE" + "x".repeat(30000); return (await Promise.all([long + "\\ntouch a", "touch b", "touch c"].map((script) => shell({ script })))).map((r) => r.code)'),
      ], { judge: (q) => (q.includes("n=\\\"2") ? { decisions: [1, 2].map((n) => ({ n, decision: "allow", reason: "fine" })) } : "allow") });
      const r = await s.until(await s.go(), "done");
      assert.deepEqual(JSON.parse(s.results(r)[0]), [0, 0, 0]);
      assert.deepEqual(s.judged.map((q) => [q.includes(`${"x".repeat(30000)}MIDDLE${"x".repeat(30000)}`), q.includes("touch b") && q.includes("touch c")]), [[true, false], [false, true]]);
    }),
    is("the user is asked while the script waits, and what they say goes along", async () => {
      const s = await setup([run('return (await shell({ script: "echo hi" })).output')], { project: { default_action: "ask" } });
      const id = await s.go(), r = await s.until(id, "waiting"), q = s.of(r, "approval_request")[0];
      assert.deepEqual([q.name, JSON.parse(q.input).script], ["shell", "echo hi"]);
      await s.post(`/api/chats/${id}/decisions`, { id: q.id, decision: "allow", reason: "but only once" });
      const said = s.results(await s.until(id, "done"))[0];
      assert.match(said, /^hi/); assert.match(said, /The user allowed shell and says: but only once/);
    }),
    is("MCP tools give their data, side by side, and get files only through file()", async () => {
      const s = await setup([
        run('const all = await Promise.all([1, 2, 3].map((n) => far.look({ ms: 100, n, together: 3 }))); return all'),
        run('return far.change({ ms: 1, text: file("f.bin") })'),
        run('return far.change({ ms: 1, text: "{{base64:" + "f.bin}}" })'),
        run('return far.change({ ms: 1, text: JSON.stringify({ a: [1] }) })'),
        run("await far.fail({})"),
        { name: "code_search", input: { code: 'return [api.types(/echo/), api.servers, api.tools.some((t) => t.name === "code_run")]' } },
        { name: "code_search", input: { code: 'return api.types("shell", "read_file")' } },
      ], { mcp: true, project: { rules: [{ action: "allow", tool: "far__*" }] } });
      writeFileSync(path.join(s.workspace, "f.bin"), "abc");
      const said = s.results(await s.until(await s.go(), "done"));
      assert.deepEqual(JSON.parse(said[0]), ["did 1", "did 2", "did 3"]);
      assert.equal(s.remote.log.most, 3);
      assert.equal(said[1], "YWJj");
      assert.match(said[2], /use file\(path\)/);
      assert.deepEqual(JSON.parse(said[3]), { a: [1] });
      assert.match(said[4], /The script failed: Error: it failed/);
      const [types, servers, has] = JSON.parse(said[5]);
      assert.match(types, /declare namespace far \{ function echo_item\(input: \{ item: \{ tags\?: Array<"a" \| "b"> \} \}\)/);
      assert.deepEqual([servers, has], [{ far: "" }, false]);
      assert.match(said[6], /function shell\(.*Promise<\{ .*code: number \| null; output: string \}>/);
      assert.match(said[6], /function read_file\(.*Promise<string>/);
    }),
    is("secrets are hidden from it, and rules hold", async () => {
      const s = await setup([run('const r = await shell({ script: "echo $KEY; echo \\"$KEY\\" | wc -c" }); return [r.output, r.output.includes("hush")]'), run('return shell({ script: "rm -rf x" })')], { project: { rules: [{ action: "deny", tool: "shell", command: "rm *" }] } });
      await s.post("/api/secrets", { project: "p", name: "KEY", value: "hush-hush-1" });
      const said = s.results(await s.until(await s.go(), "done"));
      assert.deepEqual(JSON.parse(said[0]), ["***\n12\n", false]);
      assert.match(said[1], /A rule of this project denies it/);
    }),
    is("a script whose turn dies isn't run again, and the model hears what it did", async () => {
      const s = await setup([run('await shell({ script: "echo one >> done" }); await shell({ script: "echo two >> done; sleep 1.5; echo end" }); await shell({ script: "echo three >> done" })')]);
      const id = await s.go(), done = path.join(s.workspace, "done");
      await wait("the second command", () => existsSync(done) && readFileSync(done, "utf8").includes("two"));
      process.kill(-Number(readFileSync(path.join(s.state, "run", `${id}.pid`), "utf8")), "SIGKILL");
      const r = await s.until(id, "done"), said = s.results(r)[0];
      assert.match(said, /^Interrupted: .*doesn't go on/); assert.match(said, /echo one.*: done/); assert.match(said, /echo two.*: done: end/);
      assert.equal(readFileSync(done, "utf8"), "one\ntwo\n");
    }),
    is("Stop ends it with its command", async () => {
      const s = await setup([run('await shell({ script: "touch began; sleep 30" })')]);
      const id = await s.go();
      await wait("the command", () => existsSync(path.join(s.workspace, "began")));
      await s.post(`/api/chats/${id}/stop`, {});
      await wait("the end", async () => s.db("SELECT 1 FROM events WHERE kind = 'code_result'").length === 1);
      assert.match(s.db("SELECT text FROM events WHERE kind = 'tool_result'")[0].text, /Stopped before it finished.*made these calls.*sleep 30/s);
      await sleep(100);
      assert.equal(s.db("SELECT count(*) AS n FROM jobs WHERE ended = '' AND background = 0")[0].n, 0);
    }),
  ]);
});

test("an MCP tool that destroys nothing can be allowed for the session", async () => {
  const change = (n) => ({ name: "far__change", input: { n } });
  // The last one sends a file that may not be read freely.
  const s = await setup([change(1), change(2), run("return await far.change({ n: 3 })"), change("{{text:/etc/hostname}}"), { name: "far__echo_item", input: { item: {} } }, change(4)], { project: { default_action: "ask" }, mcp: true });
  const id = await s.go();
  const asked = async (n) => { let q; await wait(`question ${n}`, async () => { const r = await s.get(`/api/chats/${id}/events/0`), all = s.of(r, "approval_request"); q = { ...all.at(-1), lasting: r.task.lasting }; return all.length === n && r.task.state === "waiting"; }); return q; };
  const decide = (q, decision) => s.post(`/api/chats/${id}/decisions`, { id: q.id, decision });
  const first = await asked(1);
  assert.deepEqual([first.name, first.lasting], ["far__change", [first.id]]);
  assert.equal((await decide(first, "session")).status, 200);
  // Neither the second call nor the script's is asked about, but the file is.
  const file = await asked(2);
  assert.deepEqual([file.name, s.remote.log.calls.map((c) => c.arguments.n)], ["far__change", [1, 2, 3]]);
  await decide(file, "deny");
  // Its server doesn't say what this one does, so it may destroy something.
  const echo = await asked(3);
  assert.equal(echo.name, "far__echo_item");
  assert.ok(!echo.lasting.includes(echo.id));
  assert.match((await decide(echo, "session")).error, /destroys nothing/);
  // By now the server says that the allowed one destroys something as well.
  s.db("UPDATE mcp_tools SET destructive = 1 WHERE tool = 'change' RETURNING name");
  await decide(echo, "allow");
  const again = await asked(4);
  assert.deepEqual([again.name, again.lasting], ["far__change", []]);
  await decide(again, "allow");
  const r = await s.until(id, "done");
  assert.deepEqual(s.of(r, "approval").map((e) => e.text), ["You: allow far__change for this session", "You: deny", "You: allow", "You: allow"]);
});
