// Agents outside: scripts over /mcp and /mcp/code, and what a client's user is asked first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { anthropic, cleanups, fakeProvider, pleico, start, startService } from "./helpers.mjs";
import { wait } from "./services-setup.mjs";

const service = createRequire(new URL("../claude-service/server.mjs", import.meta.url));
const sdk = (file) => import(pathToFileURL(service.resolve(`@modelcontextprotocol/sdk/${file}.js`)));
const { Client } = await sdk("client/index"), { StreamableHTTPClientTransport } = await sdk("client/streamableHttp"), { ElicitRequestSchema } = await sdk("types");

async function setup() {
  const p = await fakeProvider(() => anthropic({ text: "The report." }));
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...(await startService()) });
  const token = async (name) => (await pleico(s.state, ["token", "add", name])).out.trim();
  /** The official client. `asked` answers what its user is asked; without it, it can't be asked. */
  const connect = async (name, { at = "/mcp/code", asked } = {}) => {
    const client = new Client({ name, version: "1" }, { capabilities: asked ? { elicitation: {} } : {} });
    if (asked) client.setRequestHandler(ElicitRequestSchema, async (r) => ({ action: await asked(r.params.message), content: {} }));
    const secret = await token(name);
    await client.connect(new StreamableHTTPClientTransport(new URL(s.base + at), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
    cleanups.push(() => client.close());
    const call = async (tool, args = {}) => { const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 30000 }); return { bad: !!r.isError, text: r.content[0].text }; };
    return { client, call, secret, run: async (code) => call("code_run", { code }) };
  };
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 10000 }); try { return d.prepare(sql).all(...args); } finally { d.close(); } };
  const project = async (id) => { const folder = path.join(s.workspace, id); mkdirSync(folder); assert.equal((await s.post("/api/projects", { id, folder, devshell: "off" })).status, 200); };
  const projects = () => db("SELECT id FROM projects ORDER BY id").map((x) => x.id);
  return { ...s, db, token, connect, project, projects };
}

test("scripts from outside", { concurrency: 4 }, async (t) => {
  const is = (name, f) => t.test(name, f);
  await Promise.all([
    is("at /mcp/code there is only the search and the run, and they reach everything", async () => {
      const s = await setup(), a = await s.connect("laptop");
      assert.deepEqual((await a.client.listTools()).tools.map((x) => [x.name, x.annotations.readOnlyHint, x.annotations.destructiveHint]), [["code_search", true, false], ["code_run", false, true]]);
      const both = await s.connect("both", { at: "/mcp" }), tools = (await both.client.listTools()).tools;
      assert.ok(tools.length > 100 && ["code_run", "task_start"].every((n) => tools.some((x) => x.name === n)));
      assert.deepEqual(tools.filter((x) => ["project_remove", "project_list", "task_start", "trigger_action"].includes(x.name)).map((x) => [x.name, x.annotations.destructiveHint]).sort(), [["project_list", false], ["project_remove", true], ["task_start", false], ["trigger_action", true]]);
      assert.match((await a.call("code_search", { code: 'return api.types("task_start")' })).text, /declare function task_start\(input: \{.*prompt: string/);
      assert.deepEqual(JSON.parse((await a.call("code_search", { code: "return api.tools.filter((t) => /^secret_/.test(t.name)).map((t) => t.call)" })).text), ["secret_list", "secret_set", "secret_remove", "secret_show"]);
      // Two tasks at once, waited for side by side.
      const r = await a.run(`const ids = await Promise.all(["one", "two"].map((prompt) => task_start({ prompt, workspace: ${JSON.stringify(s.workspace)} })));
        const done = await Promise.all(ids.map(({ task }) => task_wait({ task, timeout_s: 20 })));
        console.log("waited"); return done.map((d) => [d.state, d.report, d.origin])`);
      assert.deepEqual([r.bad, r.text], [false, '[["done","The report.","api:laptop"],["done","The report.","api:laptop"]]\n\n[log]\nwaited']);
      const bad = await a.run('await project_list({}); await task_get({ task: "../x" })');
      assert.ok(bad.bad); assert.match(bad.text, /there is no task.*It had called: project_list, task_get/s);
      await assert.rejects(a.call("project_list"));
      assert.equal(s.db("SELECT count(*) AS n FROM code_runs")[0].n, 0);
    }),
    is("the client's user is asked before something is destroyed, in scripts and without", async () => {
      const s = await setup(), asked = [];
      for (const p of ["a", "b", "c", "d"]) await s.project(p);
      const say = (m) => { asked.push(m); return m.includes('"b"') ? "decline" : "accept"; };
      const direct = await s.connect("direct", { at: "/mcp", asked: say });
      assert.deepEqual(await direct.call("project_remove", { id: "b" }), { bad: true, text: "The user declined this call." });
      assert.deepEqual(s.projects(), ["a", "b", "c", "d"]);
      assert.equal((await direct.call("project_remove", { id: "a" })).bad, false);
      assert.deepEqual([s.projects(), asked.length], [["b", "c", "d"], 2]);
      assert.match(asked[1], /^direct wants to do this in pleico:\n\nproject_remove \{"id":"a"\}/);
      await direct.call("project_list");
      assert.equal(asked.length, 2);
      // A script: one question for what it does together, and a no throws.
      const r = await direct.run('const all = await Promise.all([project_remove({ id: "c" }), project_remove({ id: "d" }), project_list({})]); try { await project_remove({ id: "b" }) } catch (e) { return [all.length, e.message] }');
      assert.deepEqual(JSON.parse(r.text), [3, "The user declined this call."]);
      assert.deepEqual([s.projects(), asked.length], [["b"], 4]);
      assert.match(asked[2], /A script of direct wants to do these 2 things.*"c".*"d"/s);
      // A client that can't be asked does as always.
      const mute = await s.connect("mute");
      assert.equal((await mute.run('return project_remove({ id: "b" })')).bad, false);
      assert.deepEqual([s.projects(), asked.length], [[], 4]);
    }),
    is("with the protocol of 2026 the call is made again with the answer", async () => {
      const s = await setup(), secret = await s.token("new"), other = await s.token("other");
      for (const p of ["a", "b"]) await s.project(p);
      let n = 0;
      const send = async (name, args, more = {}, key = secret) => {
        const params = { name, arguments: args, ...more, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } } };
        const r = await fetch(`${s.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params }) });
        const body = JSON.parse(await r.text());
        assert.ok(body.result, JSON.stringify(body));
        return body.result;
      };
      const reply = (r, action) => ({ requestState: r.requestState, inputResponses: Object.fromEntries(Object.keys(r.inputRequests).map((k) => [k, { action, content: {} }])) });
      const first = await send("project_remove", { id: "a" });
      assert.equal(first.resultType, "input_required");
      assert.match(Object.values(first.inputRequests)[0].params.message, /project_remove \{"id":"a"\}/);
      // The yes is for this call and this agent only, and counts once.
      assert.equal((await send("project_remove", { id: "b" }, reply(first, "accept"))).resultType, "input_required");
      const again = await send("project_remove", { id: "a" });
      assert.equal((await send("project_remove", { id: "a" }, reply(again, "accept"), other)).resultType, "input_required");
      assert.deepEqual(s.projects(), ["a", "b"]);
      const no = await send("project_remove", { id: "a" }, reply(again, "decline"));
      assert.ok(no.isError && /declined/.test(no.content[0].text));
      const third = await send("project_remove", { id: "a" });
      assert.ok(!(await send("project_remove", { id: "a" }, reply(third, "accept"))).isError);
      assert.equal((await send("project_remove", { id: "a" }, reply(third, "accept"))).resultType, "input_required");
      assert.deepEqual(s.projects(), ["b"]);
      const code = 'await project_remove({ id: "b" }); return (await project_list({})).length';
      const held = await send("code_run", { code });
      assert.equal(held.resultType, "input_required");
      assert.match(JSON.stringify(await send("code_run", { code: "return 1" }, reply(held, "accept"))), /belong to another script/);
      assert.equal((await send("code_run", { code }, reply(held, "accept"))).content[0].text, "0");
    }),
    is("a script ends with its token, or when nobody waits any more", async () => {
      const s = await setup(), a = await s.connect("gone");
      const r = a.run(`const { task } = await task_start({ prompt: "x", workspace: ${JSON.stringify(s.workspace)} }); for (;;) await task_wait({ task, timeout_s: 1 })`).catch((e) => ({ text: String(e) }));
      await wait("the script", () => s.db("SELECT 1 FROM code_runs").length);
      await s.post("/api/access/tokens/revoke", { name: "gone" });
      await r;
      await wait("its end", () => /revoked/.test(s.db("SELECT answer FROM code_runs")[0]?.answer ?? ""));
      const b = await s.connect("left"), left = b.run("for (;;) await config_get({})").catch(() => {});
      await wait("the second", () => s.db("SELECT 1 FROM code_runs WHERE token = 'left'").length);
      await b.client.close(); await left;
      const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 10000 });
      d.exec("UPDATE code_runs SET seen = 1 WHERE token = 'left'"); d.close();
      await wait("its end", () => s.db("SELECT answer FROM code_runs WHERE token = 'left'")[0]?.answer != null);
    }),
  ]);
});
