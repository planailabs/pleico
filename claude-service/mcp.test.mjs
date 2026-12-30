import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMcp, resultText, toolNames } from "./mcp.mjs";
import { createDatabase, ECHO_SCHEMA, fakeMcp, fakePush } from "./fakes.mjs";
import { createPush } from "./push.mjs";

const REDIRECT = "http://localhost:7717/oauth/callback";

async function setup(t, kind) {
  const dir = mkdtempSync(path.join(tmpdir(), "pleico-mcp-"));
  const db = createDatabase(dir);
  const remote = await fakeMcp(kind);
  const mcp = createMcp(dir);
  t.after(async () => { await mcp.close(); remote.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, remote, mcp };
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
  const { db, remote, mcp } = await setup(t, "none");
  await add(mcp, { name: "plain", url: remote.url, auth: "none" });
  const tools = db.prepare("SELECT * FROM mcp_tools ORDER BY name").all();
  assert.deepEqual(tools.map((x) => [x.name, x.tool]), [["plain__echo_item", "echo.item"], ["plain__fail", "fail"]]);
  assert.deepEqual(JSON.parse(tools[0].schema), ECHO_SCHEMA);
  assert.deepEqual(await mcp.call({ server: "plain", tool: "echo.item", input: { item: { tags: ["a"] } } }), { text: 'echo {"item":{"tags":["a"]}}', error: false });
  assert.deepEqual(await mcp.call({ server: "plain", tool: "fail", input: {} }), { text: "it failed", error: true });
  mcp.remove("plain");
  assert.deepEqual([mcp.list(), db.prepare("SELECT * FROM mcp_tools").all()], [[], []]);
});

test("bearer: a right token works and is never shown, a wrong one is reported", async (t) => {
  const { remote, mcp } = await setup(t, "bearer");
  await add(mcp, { name: "good", url: remote.url, auth: "bearer", token: "sesame" });
  assert.equal(mcp.list()[0].tools.length, 2);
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

/** Keeps a secret the way src/outreach_secrets.blood does. */
function keepSecret(dir, db, project, name, value) {
  const file = path.join(dir, "secret.key");
  let key;
  try { key = Buffer.from(readFileSync(file, "utf8").trim(), "hex"); } catch { key = randomBytes(32); writeFileSync(file, `${key.toString("hex")}\n`); }
  const nonce = randomBytes(12), c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(`secret\n${project ?? ""}\n${name}`));
  const sealed = Buffer.concat([nonce, c.update(value), c.final(), c.getAuthTag()]).toString("hex");
  db.prepare("DELETE FROM secrets WHERE project IS ? AND name = ?").run(project, name);
  db.prepare("INSERT INTO secrets (project, name, value, updated) VALUES (?, ?, ?, 1)").run(project, name, sealed);
}

const addProject = (db, id, folder) => db.prepare("INSERT INTO projects (id, name, folder) VALUES (?, ?, ?)").run(id, id, folder);
const fake = new URL("./fakes.mjs", import.meta.url).pathname;
const local = (more) => ({ name: "local", auth: "command", command: process.execPath, args: [fake, "one arg"], env: [], ...more });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const about = async (mcp) => JSON.parse((await mcp.call({ server: "local", tool: "about", input: {} })).text);

test("a header takes its value from a secret, and an answer that repeats it doesn't give it away", async (t) => {
  const { dir, db, remote, mcp } = await setup(t, "header");
  const server = { name: "keyed", url: remote.url, auth: "header", header: "X-Api-Key", headerValue: "Token $API_KEY" };
  assert.throws(() => mcp.save(server), /no secret called API_KEY/);
  keepSecret(dir, db, null, "API_KEY", "wrong-key");
  assert.throws(() => mcp.save({ ...server, headerValue: "Token abc" }), /from a secret/);
  assert.throws(() => mcp.save({ ...server, header: "X: y" }), /header's name/);
  await assert.rejects(add(mcp, server), (e) => /not Token \*\*\*/.test(e.message) && !e.message.includes("wrong-key"));
  assert.ok(!JSON.stringify(mcp.list()).includes("wrong-key"));
  // The next call takes the secret as it is then.
  keepSecret(dir, db, null, "API_KEY", "sesame");
  await mcp.refresh("keyed");
  assert.deepEqual([mcp.list()[0].tools.length, mcp.list()[0].header], [2, "X-Api-Key: Token $API_KEY"]);
});

test("OAuth asks for the scopes the user named", async (t) => {
  const { remote, mcp } = await setup(t, "oauth");
  mcp.save({ name: "auth", url: remote.url, auth: "oauth", scopes: " read  write " });
  await finish(mcp, await approve(await mcp.signIn("auth", REDIRECT)));
  assert.deepEqual(remote.log.scopes, ["read write"]);
  assert.equal(remote.log.registrations[0].scope, "read write");
});

test("a program gets its arguments, folder and secrets, but no keys of ours, and ends when it is not wanted", async (t) => {
  const { dir, db, mcp } = await setup(t, "none");
  process.env.ANTHROPIC_API_KEY = "ours";
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  addProject(db, "p", dir);
  keepSecret(dir, db, null, "TOKEN", "everyones");
  keepSecret(dir, db, "p", "TOKEN", "the-projects");
  assert.throws(() => mcp.save(local({ project: "q" })), /no project called q/);
  assert.throws(() => mcp.save(local({ command: " " })), /program to run/);
  assert.throws(() => mcp.save(local({ env: [{ name: "A", value: "$NOBODY" }] })), /no secret called NOBODY/);
  mcp.save(local({ project: "p", description: " Local\nthings ", env: [{ name: "MY_TOKEN", value: "x-${TOKEN}" }] }));
  await mcp.refresh("local");
  const it = await about(mcp);
  assert.deepEqual([it.cwd, it.args, it.env.MY_TOKEN, it.env.ANTHROPIC_API_KEY, it.env.TOKEN], [dir, ["one arg"], "x-the-projects", undefined, undefined]);
  const s = mcp.list()[0];
  assert.deepEqual([s.project, s.description, s.env, s.tools], ["p", "Local things", ["MY_TOKEN"], ["about"]]);
  // It refuses a call and lives on.
  await assert.rejects(mcp.call({ server: "local", tool: "other", input: {} }), /no such tool/);
  assert.equal((await about(mcp)).pid, it.pid);
  // Another secret means another process.
  keepSecret(dir, db, "p", "TOKEN", "a-new-one");
  const later = await about(mcp);
  assert.equal(later.env.MY_TOKEN, "x-a-new-one");
  const ends = async (pid) => { for (let i = 0; i < 160 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(!alive(pid)); };
  await ends(it.pid);
  mcp.disable("local");
  await ends(later.pid);
  await assert.rejects(about(mcp), /switched off/);
  assert.equal(mcp.list()[0].enabled, false);
  mcp.start.enable("local");
  while (mcp.list()[0].busy) await new Promise((r) => setTimeout(r, 20));
  const again = await about(mcp);
  // The project goes, with its server; nobody tells this service.
  db.prepare("DELETE FROM projects").run();
  assert.deepEqual(mcp.list(), []);
  await ends(again.pid);
});

test("a program that doesn't start says why, without its secrets", async (t) => {
  const { dir, db, mcp } = await setup(t, "none");
  keepSecret(dir, db, null, "TOKEN", "very-secret");
  mcp.save(local({ env: [{ name: "REFUSE", value: "$TOKEN" }] }));
  await assert.rejects(mcp.refresh("local"), /did not start[^]*I refuse \*\*\*/);
  mcp.save(local({ name: "missing", command: "/no/such/program" }));
  await assert.rejects(mcp.refresh("missing"), /missing did not start: .*ENOENT/);
});

test("push: keys are made once, the browser can read the message, and a gone one is told apart", async (t) => {
  const { dir } = await setup(t, "none");
  const browser = await fakePush();
  t.after(browser.close);
  const push = createPush(dir), { key } = push.key();
  assert.equal(createPush(dir).key().key, key);
  assert.equal(Buffer.from(key, "base64url").length, 65);
  const send = () => push.send({ subscription: browser.subscription, payload: JSON.stringify({ title: "Hällo" }), subject: "mailto:a@example.com", urgent: true });
  assert.deepEqual(await send(), { gone: false });
  assert.equal(browser.got[0].message.title, "Hällo");
  assert.ok(browser.got[0].headers.authorization.includes(key) && browser.got[0].headers.urgency === "high");
  browser.status = 410;
  assert.deepEqual(await send(), { gone: true });
  browser.status = 500;
  await assert.rejects(send(), /answered 500: so be it/);
  await assert.rejects(push.send({ subscription: { endpoint: "http://127.0.0.1/" } }), /https/);
});

test("a changed server keeps what isn't shown, but never for another address", async (t) => {
  const { mcp, remote, db } = await setup(t, "bearer"), other = await fakeMcp("bearer"), row = () => db.prepare("SELECT * FROM mcp_servers").get();
  t.after(() => other.close());
  await add(mcp, { name: "s", url: remote.url, auth: "bearer", token: "sesame", description: "one" });
  const change = (b) => mcp.start.change({ name: "s", url: remote.url, auth: "bearer", ...b }), idle = async () => { while (mcp.list()[0].phase === "busy") await new Promise((r) => setTimeout(r, 10)); return mcp.list()[0]; };
  assert.deepEqual([mcp.list()[0].form.token, JSON.stringify(mcp.list()).includes("sesame")], [true, false]);
  change({ description: "two" });
  assert.deepEqual([(await idle()).phase, (await idle()).description, row().token], ["ready", "two", "sesame"]);
  assert.throws(() => change({ url: other.url }), /only for the old address/);
  assert.throws(() => change({ url: "ftp://x" }), /https/);
  assert.deepEqual([row().url, row().token, (await idle()).tools.length], [remote.url, "sesame", 2]);
  change({ url: other.url, token: "wrong" });
  assert.deepEqual([(await idle()).phase, (await idle()).tools], ["problem", []]);
  assert.throws(() => mcp.start.change({ name: "gone", url: other.url, auth: "none" }), /no MCP server called gone/);
  // Nor does another way to sign in bring the token back.
  change({ auth: "none" });
  await idle();
  assert.equal(row().token, "");
  assert.throws(() => change({}), /only for the old address/);
  // A program: what isn't the name of a secret is named, but not shown.
  mcp.remove("s");
  const program = { name: "s", auth: "command", command: process.execPath, args: [path.join(import.meta.dirname, "fakes.mjs")] };
  mcp.save({ ...program, env: [{ name: "KEY", value: "typed-in" }, { name: "MODE", value: "x" }] });
  assert.deepEqual(mcp.list()[0].form.env, [{ name: "KEY" }, { name: "MODE" }]);
  mcp.start.change({ ...program, env: [{ name: "MODE", value: "y" }], keepEnv: ["KEY"] });
  await idle();
  assert.deepEqual(JSON.parse(row().env), [{ name: "MODE", value: "y" }, { name: "KEY", value: "typed-in" }]);
  assert.throws(() => mcp.start.change({ ...program, args: ["other.mjs"], env: [], keepEnv: ["KEY"] }), /Enter the value of KEY again/);
  assert.throws(() => mcp.start.change({ ...program, env: [], keepEnv: ["NOPE"] }), /Not a NAME=value line: NOPE/);
});

test("OAuth: another address gets neither the sign-in, nor one that was begun before", async (t) => {
  const { mcp, remote, db } = await setup(t, "oauth"), other = await fakeMcp("oauth"), row = () => db.prepare("SELECT * FROM mcp_servers").get();
  t.after(() => other.close());
  const idle = async () => { while (mcp.list()[0].phase === "busy") await new Promise((r) => setTimeout(r, 10)); return mcp.list()[0].phase; };
  await add(mcp, { name: "auth", url: remote.url, auth: "oauth" });
  await finish(mcp, await approve(await mcp.signIn("auth", REDIRECT)));
  const tokens = row().tokens, change = (b) => mcp.start.change({ name: "auth", url: remote.url, auth: "oauth", redirect: REDIRECT, ...b });
  change({ description: "words" });
  assert.deepEqual([await idle(), row().tokens, row().description], ["ready", tokens, "words"]);
  const begun = await approve(await mcp.signIn("auth", REDIRECT));
  change({ url: other.url });
  assert.deepEqual([row().tokens, row().registration, row().client_secret], ["", "", ""]);
  assert.equal(await idle(), "signing-in");
  assert.throws(() => mcp.take(begun.state), /unknown or too old/);
  await finish(mcp, await approve(mcp.list()[0].signInUrl));
  assert.equal(await idle(), "ready");
  // A client of one's own, whose secret goes with the address, too.
  change({ url: other.url, clientId: "mine", clientSecret: "hush" });
  assert.deepEqual([row().tokens, row().client_id, row().client_secret], ["", "mine", "hush"]);
  await idle();
  change({ url: other.url, clientId: "mine", description: "more" });
  assert.equal(row().client_secret, "hush");
  await idle();
  change({ url: remote.url, clientId: "mine" });
  assert.equal(row().client_secret, "");
  assert.ok(!JSON.stringify(mcp.list()).includes("hush"));
  await idle();
});

test("each state of a server, and work that is overtaken", async (t) => {
  const { mcp, remote } = await setup(t, "oauth");
  mcp.save({ name: "auth", url: remote.url, auth: "oauth" });
  const phase = () => mcp.list()[0]?.phase;
  const idle = async () => { while (phase() === "busy") await new Promise((r) => setTimeout(r, 10)); return phase(); };
  assert.equal(phase(), "signed-out");
  mcp.start.signIn("auth", REDIRECT);
  assert.equal(phase(), "busy");
  assert.throws(() => mcp.start.refresh("auth"), /still busy/);
  assert.equal(await idle(), "signing-in");
  assert.match(mcp.list()[0].signInUrl, /^http/);
  await finish(mcp, await approve(mcp.list()[0].signInUrl));
  assert.deepEqual([await idle(), mcp.list()[0].signInUrl], ["ready", ""]);
  mcp.disable("auth");
  assert.equal(phase(), "off");
  // Removed while it is being asked: that has no say about a new one with the same name.
  mcp.start.enable("auth");
  mcp.remove("auth");
  mcp.save({ name: "auth", url: "http://127.0.0.1:9/mcp", auth: "none" });
  assert.equal(phase(), "ready");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([phase(), mcp.list()[0].tools], ["ready", []]);
  mcp.start.refresh("auth");
  assert.equal(await idle(), "problem");
});
