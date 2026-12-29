// The terminal interface, driven as a person would: the real program in a terminal of pleico's own, which is
// a real pty with an emulator behind it, so this needs no other program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { anthropic, bin, cleanups, endAll, fakeProvider, isReview, pleico, sleep, start, verdict } from "./helpers.mjs";

const DOWN = "\x1b[B", LEFT = "\x1b[D", TAB = "\t", ESC = "\x1b", ENTER = "\r", PGUP = "\x1b[5~";
const ctrl = (c) => String.fromCharCode(c.charCodeAt(0) - 96);
const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** A shell in a terminal of the server `s`, with what types into it and what looks at its screen. */
async function shell(s, { rows = 24, cols = 100, env = {} } = {}) {
  const { id } = await s.post(`/api/chats/${s.id}/terminal`);
  const type = async (text) => { const r = await s.post(`/api/jobs/${id}/input`, { text }); assert.equal(r.status, 200, r.error); };
  const size = async (r, c) => { const a = await s.post(`/api/jobs/${id}/resize`, { rows: r, cols: c }); assert.equal(a.status, 200, a.error); };
  const look = async () => { const r = await s.get(`/api/jobs/${id}`); return { text: r.text.split("\n").slice(-r.rows - 1).join("\n"), row: r.row, col: r.col }; };
  const sees = async (what) => {
    const ok = typeof what === "function" ? what : (t) => (what instanceof RegExp ? what.test(t) : t.includes(what));
    let now;
    for (let i = 0; i < 300; i++) { now = await look(); if (ok(now.text)) return now.text; await sleep(30); }
    assert.fail(`never saw ${what}; the screen is:\n${now.text}`);
  };
  const raw = () => readFileSync(path.join(s.state, "jobs", `${id}.log`), "utf8");
  await size(rows, cols);
  // Its prompt says that it is there, in words that the typed line doesn't have.
  await type(`PS1='REA''DY '; unset PROMPT_COMMAND; clear${ENTER}`);
  await sees("READY");
  const run = (args, more = {}) => type(`${Object.entries({ TERM: "xterm-256color", ...env, ...more }).map(([k, v]) => `${k}=${quoted(v)}`).join(" ")} bash -c ${quoted(`echo $$ > child; exec ${quoted(bin)} ${args}`)}; echo "LEFT $?"${ENTER}`);
  return { id, type, size, look, sees, raw, run };
}

const here = (s) => ({ PLEICO_DATA: s.state, PLEICO_PORT: new URL(s.base).port });

/** A server with a project, whose model does what `steps` say; `judge` is the approver. */
async function served(steps, { judge = () => "ask", env = {} } = {}) {
  const asked = [];
  const p = await fakeProvider((b) => {
    if (isReview(b)) return verdict(judge(b));
    asked.push(b);
    const step = steps(JSON.stringify(b.messages), b);
    return typeof step === "string" ? anthropic({ text: step }) : anthropic(step);
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...env });
  const folder = path.join(s.root, "shop");
  mkdirSync(folder);
  assert.equal((await s.post("/api/projects", { id: "shop", name: "The shop", folder, devshell: "off" })).status, 200);
  return { ...s, folder, asked };
}

test("on the server: a task from its first words to its end", async () => {
  const call = { name: "shell", input: { script: "echo one > made\necho $'\\e[31m' two" } };
  const s = await served((all) => (all.includes("because it is late") ? "I leave it." : all.includes("tool_result") ? "It is done." : { thinking: "I had better look first.", text: "Let me see.", tool: call }));
  const t = await shell(s, { env: here(s) });
  await t.type(`cd ${quoted(s.folder)}${ENTER}`);
  await t.run("tui");
  await t.sees("· New task");
  await t.type("n");
  await t.sees((x) => /Project\s+The shop \(shop\)/.test(x) && /Machine\s+this one/.test(x));
  await t.type("Fix the dööø 日本 thing");
  await t.type(ENTER);
  const asks = await t.sees("Allow shell?");
  assert.match(asks, /Fix the dööø 日本 thing/);
  assert.match(asks, /Let me see\./);
  // Thinking and the call are a line each; the request has the whole script.
  assert.match(asks, /· Thinking: I had better look first\./);
  assert.match(asks, /→ shell echo one > made \(1 more lines\)/);
  assert.match(asks, /script:\n\s+echo one > made\n\s+echo \$'\\e\[31m' two/);
  await t.type(`yes please${ENTER}`);
  await t.sees("It waits for your word on this call");
  await t.type(ctrl("u"));
  await t.type(`n because it is late${ENTER}`);
  await t.sees("I leave it.");
  await t.sees("done");
  const [task] = (await s.get("/api/chats")).filter((x) => x.project === "shop");
  assert.equal(task.state, "done");
  assert.ok((await s.get(`/api/chats/${task.id}/events/0`)).events.some((e) => e.kind === "user" && !e.by && e.text === "Fix the dööø 日本 thing"));
  await t.type(ESC);
  await t.sees(/✓ Fix the .* done · The shop/);
  await t.type("q");
  await t.sees("LEFT 0");
});

test("a long call is read to its end before it can be allowed; questions, unfolding, pausing and resuming", async () => {
  const script = Array.from({ length: 40 }, (_, i) => `echo ${i} >> made`).join("\n");
  const s = await served((all) => (!all.includes("tool_result") ? { thinking: "Hidden\nDEEPTHOUGHT", tool: { name: "shell", input: { script } } } : !all.includes("Which colour") ? { tool: { id: "toolu_2", name: "ask", input: { question: "Which colour?", options: ["red", "blue"] } } } : `I take ${all.match(/blue|red(?!\\)/g).at(-1)}.`));
  const { id } = await s.post("/api/chats", { project: "shop", prompt: "go", title: "Paint it" });
  const t = await shell(s, { env: here(s) });
  await t.run("tui");
  // What waits for the user is on top.
  await t.sees(/^\? Paint it.*waiting for you/m);
  await t.type(ENTER);
  await t.sees((x) => x.includes("Allow shell?") && x.includes("echo 0 ") && !x.includes("echo 39 ") && x.includes("more lines below"));
  await t.type(`y${ENTER}`);
  await t.sees("You haven't seen all of it yet");
  for (let i = 0; i < 4; i++) { await t.type("\x1b[6~"); await sleep(30); }
  await t.sees((x) => x.includes("echo 39 ") && x.includes("y: this once"));
  await t.type(ENTER);
  await t.sees((x) => x.includes("? Which colour?") && x.includes("2. blue"));
  assert.equal(readFileSync(path.join(s.folder, "made"), "utf8").split("\n").length, 41);
  await t.type(`2${ENTER}`);
  await t.sees("I take blue.");
  await t.sees((x) => !x.includes("DEEPTHOUGHT"));
  await t.type(ctrl("o"));
  for (let i = 0; i < 4; i++) await t.type(PGUP);
  await t.sees("DEEPTHOUGHT");
  assert.equal((await s.get(`/api/chats/${id}/events/0`)).task.state, "done");
  await t.type(ctrl("c"));
  await t.sees("LEFT 0");
});

test("a merge longer than what comes along with its task is read to its end before it can be allowed", async () => {
  const work = "for i in $(seq 1 1000); do echo \"line $i $(printf %080d 0)\"; [ $i != 500 ] || echo HIDDEN; done > long.txt; git add -A; git -c user.name=t -c user.email=t@localhost commit -qm work";
  const calls = [["worktree_start"], ["shell", { script: work }], ["worktree_merge", { message: "All of it" }]];
  const s = await served((all) => { const n = all.split('"tool_result"').length - 1; return n < calls.length ? { tool: { id: `t${n}`, name: calls[n][0], input: calls[n][1] ?? {} } } : "Merged."; }, { judge: () => "allow" });
  execFileSync("bash", ["-c", "git init -qb main && git -c user.name=t -c user.email=t@localhost commit -q --allow-empty -m first"], { cwd: s.folder });
  const [shop] = await s.get("/api/projects");
  assert.equal((await s.post("/api/projects", { ...shop, merge: "approve" })).status, 200);
  const { id } = await s.post("/api/chats", { project: "shop", prompt: "go", title: "Long" });
  const t = await shell(s, { env: here(s), rows: 200 });
  await t.run("tui");
  await t.sees(/^\? Long.*waiting for you/m);
  await t.type(ENTER);
  await t.sees((x) => /\? Merge .* into main\?/.test(x) && x.includes("line 100 ") && x.includes("more lines below"));
  await t.type(`y${ENTER}`);
  await t.sees("You haven't seen all of it yet");
  const seen = [];
  for (let i = 0; i < 10; i++) {
    seen.push((await t.look()).text);
    if (seen.at(-1).includes("y: merge")) break;
    const last = seen.at(-1);
    await t.type("\x1b[6~");
    await t.sees((x) => x !== last);
  }
  assert.ok(seen.some((x) => x.includes("HIDDEN")), "the middle of the change was never shown");
  await t.sees("y: merge");
  await t.type(ENTER);
  await t.sees("Merged.");
  assert.match(execFileSync("git", ["show", "main:long.txt"], { cwd: s.folder, encoding: "utf8" }), /HIDDEN/);
  assert.equal((await s.get(`/api/chats/${id}/events/0`)).task.state, "done");
});

test("pause, stop, resume and cancel", async () => {
  const s = await served((all) => (all.split("tool_result").length > 2 ? "Finished." : { tool: { name: "shell", input: { script: "while [ ! -e go ]; do sleep 0.05; done" } } }), { judge: () => "allow" });
  const { id } = await s.post("/api/chats", { project: "shop", prompt: "go", title: "Slow" });
  const state = async (what) => { for (let i = 0; i < 200; i++) { const now = (await s.get(`/api/chats/${id}/events/0`)).task.state; if (now === what) return; await sleep(30); } assert.fail(`it never was ${what}`); };
  await state("running");
  const t = await shell(s, { env: here(s) });
  await t.run("tui");
  await t.sees("Slow");
  await t.type(ENTER);
  await t.sees("→ shell while");
  await t.type(ctrl("p"));
  await t.sees("It pauses once the call that is running has ended");
  writeFileSync(path.join(s.folder, "go"), "");
  await t.sees(/‖ Slow · paused/);
  await state("paused");
  rmSync(path.join(s.folder, "go"));
  await t.type(ctrl("x"));
  await t.sees("It isn't at work.");
  await t.type(ctrl("r"));
  await t.sees(/▶ Slow · working/);
  await t.type(ctrl("x"));
  // A task that is stopped by hand is paused, but its command is gone.
  await t.sees(/‖ Slow · paused/);
  await state("paused");
  await t.type(ctrl("k"));
  await t.sees("Ctrl-K again ends this task");
  await t.type(ctrl("k"));
  await t.sees(/– Slow · cancelled/);
  await state("cancelled");
});

test("the terminal is as it was, however the interface ends", async () => {
  const s = await served(() => "ok"), t = await shell(s, { env: here(s) });
  // Not with a signal that dumps core: Blood reserves so much address space that the dump fills a disk.
  for (const name of ["q", "TERM", "HUP"]) {
    await t.type(`clear; stty -a | md5sum > before; echo REA''DY${ENTER}`);
    await t.sees("READY\n");
    const mark = t.raw().length;
    await t.run("tui");
    await t.sees("Enter open");
    assert.ok(t.raw().slice(mark).includes("\x1b[?1049h"));
    if (name === "q") await t.type("q"); else process.kill(Number(readFileSync(path.join(s.workspace, "child"), "utf8")), `SIG${name}`);
    // In what came since: the last round's may still stand on the screen.
    await t.sees(() => /LEFT \d/.test(t.raw().slice(mark)));
    // The shell has modes of its own again once it is back.
    const all = t.raw().slice(mark), said = all.slice(0, all.search(/LEFT \d/));
    for (const off of ["\x1b[?1049l", "\x1b[?2004l", "\x1b[?25h", "\x1b[?1004l"]) assert.ok(said.lastIndexOf(off) > said.lastIndexOf(off.slice(0, -1) + (off.endsWith("l") ? "h" : "l")), `${name} leaves ${JSON.stringify(off)} out`);
    await t.type(`stty -a | md5sum | cmp - before && echo SA''ME${ENTER}`);
    await t.sees("SAME");
  }
});

test("other sizes, no colours, and nothing in it that commands the terminal", async () => {
  const evil = "\x1b]52;c;ZXZpbA==\x07\x1b[2J\x9b31mEND";
  const s = await served(() => `Look: ${evil} ${"wide 日本語 words ".repeat(20)}`);
  const { id } = await s.post("/api/chats", { project: "shop", prompt: `start ${evil}`, title: `Bad ${evil}` });
  for (let i = 0; i < 200 && (await s.get(`/api/chats/${id}/events/0`)).task.state !== "done"; i++) await sleep(30);
  const t = await shell(s, { env: { ...here(s), NO_COLOR: "1" } });
  const mark = t.raw().length;
  await t.run("tui");
  await t.sees("Bad <001b>]52;c;");
  await t.type(ENTER);
  await t.sees("Look: <001b>]52");
  // Narrower: it is laid out anew, and what is typed stays.
  await t.type("half a mess");
  await t.sees("> half a mess");
  await t.size(12, 30);
  const small = await t.sees((x) => x.includes("> half a mess") && x.includes("wide 日本語"));
  assert.ok(small.split("\n").every((l) => [...l].reduce((n, c) => n + (c > "\u2e80" ? 2 : 1), 0) <= 30), small);
  for (const [r, c] of [[5, 20], [40, 160]]) await t.size(r, c);
  await t.sees((x) => x.includes("Enter send · Ctrl-O unfold · Ctrl-N new · PgUp/PgDn · Tab next task · Esc list") && x.includes("> half a mess"));
  await t.type(ctrl("c"));
  await t.sees("LEFT 0");
  const all = t.raw().slice(mark);
  assert.ok(!all.includes("\x1b]52") && !all.includes("\x9b") && !all.includes("\x1b[2J\x9b"));
  // Bold, dim and reverse are fine without colours.
  assert.doesNotMatch(all.slice(all.indexOf("\x1b[?1049h"), all.indexOf("\x1b[?1049l")), /\x1b\[(\d+;)*(3[0-7]|38|9[0-7]|4[0-7]|48)[;m]/);
});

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
