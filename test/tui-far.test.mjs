// The terminal interface on another of the user's machines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { bin, cleanups, endAll, pleico } from "./helpers.mjs";
import { DOWN, ENTER, LEFT, TAB, ctrl, quoted, served, shell } from "./terminal.mjs";

test("on another machine: a token that is only good for this, its own folder, and a server that goes away", async () => {
  const s = await served(() => "Hello from the model.");
  const home = path.join(s.root, "far");
  cleanups.push(() => endAll(path.join(home, ".local/state/pleico-local")));
  const folder = path.join(home, "code/shop"), env = { HOME: home, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", PLEICO_DATA: "", TMPDIR: path.join(home, "tmp") };
  for (const d of [path.join(folder, "src"), path.join(home, "tmp")]) mkdirSync(d, { recursive: true });
  const local = (args, input = "") => pleico(s.state, ["local", ...args], { input, env });
  const made = async (...args) => { const r = await pleico(s.state, args); assert.equal(r.code, 0, r.err); return r.out.trim(); };
  const machine = await made("machine", "add", "laptop"), api = await made("token", "add", "agent"), token = await made("token", "add", "laptop", "--terminal");

  assert.match((await local(["tui"])).err, /isn't signed in/);
  assert.equal((await local(["login", s.base], machine)).code, 0);
  assert.equal((await local(["add", folder, "--project", "shop"])).code, 0);
  // Neither the machine's token nor an API token is one for this.
  for (const wrong of [machine, api, "x"]) assert.match((await local(["login", "--interactive"], wrong)).err, /doesn't know this token/);
  assert.equal((await local(["login", "--interactive"], token)).code, 0);
  const file = path.join(home, ".config/pleico-local/config.json"), kept = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([kept.token, kept.terminal, statSync(path.dirname(file)).mode & 0o77], [machine, token, 0]);

  // With a password, as a server that others reach has one: the token opens this one door.
  assert.equal((await pleico(s.state, ["passwd"], { input: "correct horse" })).code, 0);
  const ask = async (p, body, bearer = token) => { const r = await fetch(s.base + p, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "x-pleico": "1" }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  assert.equal((await ask("/terminal", { tool: "look", input: '{"list":true}' })).list.projects.length, 1);
  for (const p of ["/api/chats", "/api/projects", "/api/access/tokens", "/api/secrets/show", "/machine/next", "/mcp"]) assert.equal((await ask(p, { method: "tools/list" })).status, 401, p);
  for (const other of [machine, api, ""]) assert.equal((await ask("/terminal", { tool: "look" }, other)).status, 401);
  for (const tool of ["project_save", "secret_show", "token_add", "config_save", "terminal_open", "trigger_save"]) assert.match((await ask("/terminal", { tool })).error, new RegExp(`can't do ${tool}`));

  // The page needs a login now, so the shell is in a terminal of another server.
  const other = await served(() => "ok"), t = await shell(other, { env });
  await t.type(`cd ${quoted(path.join(folder, "src"))}${ENTER}`);
  await t.run("local tui");
  await t.sees((x) => x.includes(`pleico at ${s.base}`) && x.includes("n new task"));
  await t.type("n");
  await t.sees((x) => /Project\s+The shop/.test(x) && x.includes(`laptop, this one: ${folder.slice(0, 30)}`));
  await t.type(TAB + DOWN + DOWN + LEFT);
  // To the server, so that this needs no `pleico local serve`.
  await t.sees(/Machine\s+‹ the server ›/);
  await t.type(`${DOWN}say hello${ENTER}`);
  await t.sees("Hello from the model.");
  const db = new DatabaseSync(path.join(s.state, "pleico.db"), { readOnly: true });
  assert.deepEqual({ ...db.prepare("SELECT project, machine, origin, phase FROM tasks ORDER BY created DESC LIMIT 1").get() }, { project: "shop", machine: "", origin: "cli", phase: "done" });
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM terminals").all()).includes(token));
  db.close();

  // While the server doesn't answer, what is typed stays.
  s.child.kill("SIGKILL");
  await t.sees("Not connected, trying again");
  await t.type(`more${ENTER}`);
  await t.sees((x) => x.includes("What you typed stays here") && x.includes("> more"));
  const again = spawn(bin, ["serve"], { env: { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: s.state, PLEICO_PORT: new URL(s.base).port }, stdio: "ignore" });
  cleanups.push(() => again.kill("SIGKILL"));
  await t.sees((x) => !x.includes("Not connected") && x.includes("> more"));
  // Taken back, it is over.
  await made("token", "revoke", "laptop");
  await t.sees((x) => x.includes("token isn't valid any more") && x.includes("LEFT 1"));
});

test("in a folder that no project has yet: it is offered, made a project, and the machine begins to take calls", async () => {
  const s = await served((all) => (all.includes("tool_result") ? "Done there." : { tool: { name: "shell", input: { script: "pwd > made" } } }), { judge: () => "allow" });
  const home = path.join(s.root, "far"), far = path.join(home, ".local/state/pleico-local"), env = { HOME: home, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", PLEICO_DATA: "", TMPDIR: path.join(home, "tmp") };
  const folder = path.join(home, "code/My Site"), other = path.join(home, "code/shop");
  for (const d of [path.join(folder, ".git"), path.join(folder, "src"), other, path.join(home, "tmp")]) mkdirSync(d, { recursive: true });
  const local = (args, input = "") => pleico(s.state, ["local", ...args], { input, env }), made = async (...args) => { const r = await pleico(s.state, args); assert.equal(r.code, 0, r.err); return r.out.trim(); };
  cleanups.push(() => endAll(far));
  assert.equal((await local(["login", s.base], await made("machine", "add", "laptop"))).code, 0);
  assert.equal((await local(["login", "--interactive"], await made("token", "add", "laptop", "--terminal"))).code, 0);
  const t = await shell(s, { env }), config = () => JSON.parse(readFileSync(path.join(home, ".config/pleico-local/config.json"), "utf8")), serving = () => readFileSync(path.join(far, "run/serve.pid"), "utf8");

  // Only Enter offers nothing, and the interface comes all the same.
  await t.type(`cd ${quoted(path.join(folder, "src"))}${ENTER}`);
  await t.run("local tui");
  await t.sees((x) => x.includes("My Site isn't offered to pleico yet") && /1\. The shop \(shop\)/.test(x) && x.includes("such as my-site"));
  await t.type(ENTER);
  await t.sees("n new task");
  await t.type("q");
  await t.sees((x) => /This machine now takes calls[^]*LEFT 0/.test(x));
  assert.deepEqual(config().folders, []);
  // What it started goes on without it, and there is one.
  assert.equal((await local(["status"])).code, 0);
  const pid = serving();

  await t.type(`clear${ENTER}`);
  await t.run("local tui");
  await t.sees("such as my-site");
  await t.type(`my-site${ENTER}`);
  await t.sees("n new task");
  assert.deepEqual(config().folders, [{ project: "my-site", folder, also: false }]);
  assert.equal((await s.get("/api/projects")).find((p) => p.id === "my-site").folder, path.join(s.root, "pleico/my-site"));
  await t.type("n");
  await t.sees((x) => /Project\s+my-site/.test(x) && x.includes("laptop, this one"));
  await t.type(`write it down${ENTER}`);
  await t.sees("Done there.");
  assert.equal(readFileSync(path.join(folder, "made"), "utf8"), `${folder}\n`);
  // It is told that it is watched, not in the user's name.
  assert.match(JSON.stringify(s.asked[0].messages), /<message from=[^>]*pleico[^>]*>[^<]*work in the checkout as it is/);
  await t.type(ctrl("c"));
  await t.sees((x) => x.includes("LEFT 0"));
  assert.equal(serving(), pid);

  // Another folder for a project that has one here already: that one stays open to its tasks.
  await t.type(`cd ${quoted(other)}; clear${ENTER}`);
  await t.run("local tui");
  await t.sees(/\d\. my-site, which has .*My Site here/);
  await t.type(`my-site${ENTER}`);
  await t.sees("n new task");
  assert.deepEqual(config().folders.map((f) => [f.folder, f.also]), [[folder, true], [other, false]]);
  await t.type("q");
  await t.sees("LEFT 0");
  assert.equal(serving(), pid);
  assert.equal((await local(["stop"])).code, 0);
  assert.equal((await local(["status"])).code, 3);
});
