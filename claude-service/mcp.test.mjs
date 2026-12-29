import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMcp, resultText, toolNames } from "./mcp.mjs";
import { ECHO_SCHEMA, fakeMcp } from "./fakes.mjs";

const REDIRECT = "http://localhost:7717/oauth/callback";

async function setup(t, kind) {
  const dir = mkdtempSync(path.join(tmpdir(), "pleico-mcp-"));
  const remote = await fakeMcp(kind);
  t.after(() => { remote.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, remote, mcp: createMcp(dir) };
}

const add = async (mcp, s) => { mcp.save(s); if (s.auth !== "oauth") await mcp.refresh(s.name); };
const finish = (mcp, back) => mcp.complete(mcp.take(back.state), back.code);

/** Follows the sign-in page to where it sends the browser back. */
async function approve(url) {
  const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location"));
  assert.equal(back.origin + back.pathname, REDIRECT);
  return Object.fromEntries(back.searchParams);
}

test("no auth: tools of all pages are kept, calls and tool errors come through", async (t) => {
  const { dir, remote, mcp } = await setup(t, "none");
  await add(mcp, { name: "plain", url: remote.url, auth: "none" });
  const tools = JSON.parse(readFileSync(path.join(dir, "mcp-tools.json"), "utf8"));
  assert.deepEqual(tools.map((x) => [x.name, x.tool]), [["plain__echo_item", "echo.item"], ["plain__fail", "fail"]]);
  assert.deepEqual(JSON.parse(tools[0].schema), ECHO_SCHEMA);
  assert.deepEqual(await mcp.call({ server: "plain", tool: "echo.item", input: { item: { tags: ["a"] } } }), { text: 'echo {"item":{"tags":["a"]}}', error: false });
  assert.deepEqual(await mcp.call({ server: "plain", tool: "fail", input: {} }), { text: "it failed", error: true });
  mcp.remove("plain");
  assert.deepEqual([mcp.list(), readFileSync(path.join(dir, "mcp-tools.json"), "utf8")], [[], "[]"]);
});

test("bearer: a right token works and is stored privately, a wrong one is reported", async (t) => {
  const { dir, remote, mcp } = await setup(t, "bearer");
  await add(mcp, { name: "good", url: remote.url, auth: "bearer", token: "sesame" });
  assert.equal(mcp.list()[0].tools.length, 2);
  assert.equal(statSync(path.join(dir, "mcp.json")).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(mcp.list()).includes("sesame"));
  await assert.rejects(add(mcp, { name: "bad", url: remote.url, auth: "bearer", token: "wrong" }), /bad refused the credentials/);
  assert.match(mcp.list().find((s) => s.name === "bad").problem, /refused/);
});

test("OAuth: registration, sign-in, silent refresh, and asking again when that fails", async (t) => {
  const { dir, remote, mcp } = await setup(t, "oauth");
  await add(mcp, { name: "auth", url: remote.url, auth: "oauth" });
  assert.deepEqual([mcp.list()[0].signedIn, mcp.list()[0].tools], [false, []]);
  const back = await approve(await mcp.signIn("auth", REDIRECT));
  assert.throws(() => mcp.take("forged"), /unknown or too old/);
  assert.equal(await finish(mcp, back), "auth");
  assert.throws(() => mcp.take(back.state), /unknown or too old/);
  assert.deepEqual([mcp.list()[0].signedIn, mcp.list()[0].tools.length], [true, 2]);
  assert.deepEqual(remote.log.registrations[0].redirect_uris, [REDIRECT]);

  remote.expire(false);
  // Another process, as after a restart: everything it needs is in the file.
  const later = createMcp(dir);
  assert.equal((await later.call({ server: "auth", tool: "echo.item", input: {} })).text, "echo {}");
  assert.equal(remote.log.refreshes, 1);

  remote.expire(true);
  await assert.rejects(later.call({ server: "auth", tool: "echo.item", input: {} }), /sign in/);
  assert.equal(remote.log.calls.length, 1);
  await finish(later, await approve(await later.signIn("auth", REDIRECT)));
  assert.equal((await later.call({ server: "auth", tool: "echo.item", input: {} })).error, false);
  assert.equal(remote.log.registrations.length, 1);
});

test("bad input is refused", async (t) => {
  const { mcp } = await setup(t, "none");
  const save = (change) => () => mcp.save({ name: "x", url: "https://example.invalid/mcp", auth: "none", ...change });
  assert.throws(save({ name: "Bad Name" }), /lowercase/);
  assert.throws(save({ url: "http://example.com/mcp" }), /https/);
  assert.throws(save({ url: "https://u:p@example.com/" }), /token field/);
  assert.throws(save({ auth: "bearer", token: "a\nb" }), /token/);
  assert.deepEqual(mcp.list(), []);
});

test("names stay unique and short, results become text", () => {
  const long = "x".repeat(80);
  const names = toolNames("srv", [long + "1", long + "2", "a.b", "a_b"]);
  assert.equal(new Set(names).size, 4);
  assert.ok(names.every((n) => /^[a-zA-Z0-9_-]{1,50}$/.test(n)));
  assert.equal(resultText({ content: [{ type: "text", text: "a" }, { type: "image", data: "", mimeType: "x" }] }), "a\n[image left out]");
  assert.equal(resultText({ structuredContent: { n: 1 } }), '{"n":1}');
});
