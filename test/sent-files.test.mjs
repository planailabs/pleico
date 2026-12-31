// Files in the arguments of MCP tools: {{base64:PATH}} and {{text:PATH}}.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fakeMcp } from "../claude-service/fakes.mjs";
import { cleanups, fakeProvider, isReview, start, startService, verdict, anthropic } from "./helpers.mjs";
import { laptop } from "./laptop.mjs";
import { answers, wait } from "./services-setup.mjs";

const file = (p) => `{{base64:${p}}}`;
const results = (r) => r.events.filter((e) => e.kind === "tool_result").map((e) => e.text);
/** One reply for each of these inputs of the tool far__change, then the end. */
const steps = (inputs) => (n) => (n < inputs.length ? anthropic({ tool: { id: `c${n}`, name: "far__change", input: { ms: 1, n, ...inputs[n] }, ...(inputs[n].call ?? {}) } }) : anthropic({ text: "END" }));

async function setup(inputs, project = {}, judge = "allow") {
  const remote = await fakeMcp("none", { slow: true });
  cleanups.push(remote.close);
  const judged = [], given = typeof inputs === "function" ? inputs : () => inputs;
  let step;
  const p = await fakeProvider((b) => (isReview(b) ? (judged.push(JSON.stringify(b.messages)), verdict(judge)) : step(answers(b))));
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...(await startService()) });
  step = steps(given(s));
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 10000 }); try { return d.prepare(sql).all(...args); } finally { d.close(); } };
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", ...project })).status, 200);
  assert.equal((await s.post("/api/mcp", { name: "far", url: remote.url, auth: "none", origin: s.base })).status, 202);
  await wait("the MCP server", () => db("SELECT 1 FROM mcp_tools WHERE tool = 'change'").length);
  const until = async (id, state) => { let r; await wait(`${id} to be ${state}`, async () => { r = await s.get(`/api/chats/${id}/events/0`); return r.task.state === state; }); return r; };
  const go = async () => (await s.post("/api/chats", { project: "p", prompt: "go" })).id;
  return { ...s, p, judged, sent: () => remote.log.calls.map((c) => c.arguments), until, go };
}

test("files for MCP tools", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("go out whole, while everybody else sees the path", async () => {
      const bytes = randomBytes(300001), b64 = bytes.toString("base64");
      const s = await setup([
        { a: file("img/ä b.png"), deep: [{ url: `data:image/png;base64,${file("img/ä b.png")}` }] },
        { a: `see ${file("img/ä b.png")}` },
        { a: file("empty") },
        { call: { name: "mcp_use", input: { tool: "far__change", input: { ms: 1, n: 3, a: file("empty"), b: file("img/ä b.png") } } } },
      ]);
      mkdirSync(path.join(s.workspace, "img"));
      writeFileSync(path.join(s.workspace, "img/ä b.png"), bytes); writeFileSync(path.join(s.workspace, "empty"), "");
      const r = await s.until(await s.go(), "done"), sent = s.sent();
      assert.deepEqual(results(r), ["did 0", "did 1", "did 2", "did 3"]);
      assert.ok(sent[0].a === b64 && sent[0].deep[0].url === `data:image/png;base64,${b64}`);
      assert.equal(sent[1].a, `see ${file("img/ä b.png")}`);
      assert.equal(sent[2].a, "");
      assert.ok(sent[3].a === "" && sent[3].b === b64);
      for (const seen of [JSON.stringify(r), JSON.stringify(s.p.requests), s.judged.join()]) assert.ok(!seen.includes(b64.slice(300, 400)) && seen.includes("{{base64:img/ä b.png}}"));
      assert.match(r.events.find((e) => e.name === "MCP servers").text, /\{\{base64:PATH\}\}/);
    }),

    t.test("go out as text where that is wanted, and only if they are text", async () => {
      const text = `# "Notes" \\ ü\n\t${"line\n".repeat(30000)}\u0001end`, plain = (p) => `{{text:${p}}}`;
      const s = await setup([{ a: plain("n.md"), deep: [plain("empty")], b: file("empty") }, { a: `see ${plain("n.md")}` }, { a: plain("bin") }, { a: plain("private") }, { a: plain("env") }], { default_action: "allow", rules: [{ action: "deny", tool: "read_file", target: "private" }] });
      assert.equal((await s.post("/api/secrets", { project: "p", name: "TOKEN", value: "hush-4711-hush" })).status, 200);
      for (const [f, is] of [["n.md", text], ["empty", ""], ["bin", Buffer.from([65, 255, 66])], ["private", "x"], ["env", "T=hush-4711-hush"]]) writeFileSync(path.join(s.workspace, f), is);
      const r = await s.until(await s.go(), "done"), said = results(r), sent = s.sent();
      assert.deepEqual(said.slice(0, 2), ["did 0", "did 1"]);
      assert.ok(sent[0].a === text && sent[0].deep[0] === "" && sent[0].b === "");
      assert.equal(sent[1].a, `see ${plain("n.md")}`);
      assert.match(said[2], /bin is not a text in UTF-8/); assert.match(said[3], /denies reading private/); assert.match(said[4], /secrets/);
      assert.equal(sent.length, 2);
      assert.ok(!JSON.stringify(s.p.requests).includes("line\\\\nline"));
    }),

    t.test("are judged like reading them, also where a rule allows the tool", async () => {
      const s = await setup((s) => [{ a: file("ok") }, { a: file("private/x") }, { a: file(path.join(s.root, "key")) }, { a: file("link") }], { rules: [{ action: "allow", tool: "far__*" }, { action: "deny", tool: "read_file", target: "private/*" }] }, "deny");
      mkdirSync(path.join(s.workspace, "private"));
      for (const f of ["ok", "private/x", "../key"]) writeFileSync(path.join(s.workspace, f), "x");
      symlinkSync("../key", path.join(s.workspace, "link"));
      const r = results(await s.until(await s.go(), "done"));
      assert.equal(r[0], "did 0");
      assert.match(r[1], /denies reading private\/x/);
      assert.match(r[2], /Not run/); assert.match(r[3], /Not run/);
      assert.equal(s.sent().length, 1);
      assert.equal(s.judged.length, 2);
      for (const j of s.judged) assert.match(j, /outside_the_workspace>[^<]*\/key/);
    }),

    t.test("from the state folder need the user, whatever the project allows", async () => {
      const s = await setup([{ a: file("way/secret.key") }], { default_action: "allow", rules: [{ action: "allow", tool: "far__*" }] });
      symlinkSync(s.state, path.join(s.workspace, "way"));
      const r = await s.until(await s.go(), "waiting");
      assert.match(r.events.find((e) => e.kind === "approval_request").text, /state folder/);
      assert.equal(s.sent().length, 0);
    }),

    t.test("that can't be sent say why", async () => {
      const s = await setup([{ a: file("nowhere") }, { a: file(".") }, { a: file("big") }, { a: file("half"), b: file("half2") }, { a: file("env") }, { a: JSON.parse("[".repeat(60) + JSON.stringify(file("half")) + "]".repeat(60)) }], { default_action: "allow" });
      assert.equal((await s.post("/api/secrets", { project: "p", name: "TOKEN", value: "hush-4711-hush" })).status, 200);
      writeFileSync(path.join(s.workspace, "big"), Buffer.alloc(20000001));
      writeFileSync(path.join(s.workspace, "half"), Buffer.alloc(12000000)); writeFileSync(path.join(s.workspace, "half2"), Buffer.alloc(12000000));
      writeFileSync(path.join(s.workspace, "env"), Buffer.concat([Buffer.from([0, 255]), Buffer.from("T=hush-4711-hush\n")]));
      const r = results(await s.until(await s.go(), "done"));
      assert.match(r[0], /there is no file .*nowhere/); assert.match(r[1], /is not a file/);
      assert.match(r[2], /20000001 bytes; one call can send 20000000/); assert.match(r[3], /half2 has 12000000 bytes/);
      assert.match(r[4], /env has the value of one of the user's secrets/); assert.match(r[5], /Not run.*too deep/);
      assert.equal(s.sent().length, 0);
    }),

    t.test("come from the machine that the task works on, within its limits", async () => {
      const remote = await fakeMcp("none", { slow: true });
      cleanups.push(remote.close);
      const bytes = randomBytes(1000001);
      const s = await laptop([["far__change", { ms: 1, n: 0, a: file("big.bin") }], ["far__change", { ms: 1, n: 1, a: file("../other/x") }], ["far__change", { ms: 1, n: 2, a: file("gone") }]], { env: await startService(), project: { rules: [{ action: "allow", tool: "far__*" }] } });
      writeFileSync(path.join(s.folder, "big.bin"), bytes); writeFileSync(path.join(s.home, "code/other/x"), "x");
      await s.post("/api/mcp", { name: "far", url: remote.url, auth: "none", origin: s.base });
      await wait("the MCP server", () => s.serverDb("SELECT 1 FROM mcp_tools WHERE tool = 'change'").length);
      await s.login(); await s.serve();
      const r = results(await s.ends(await s.task("go")));
      assert.equal(r[0], "did 0");
      assert.ok(remote.log.calls[0].arguments.a === bytes.toString("base64"));
      assert.match(r[1], /Refused by the machine/); assert.match(r[2], /there is no file/);
      assert.equal(remote.log.calls.length, 1);
      assert.deepEqual(s.serverDb("SELECT id FROM machine_calls WHERE op = 'file'"), []);
    }),
  ]);
});
