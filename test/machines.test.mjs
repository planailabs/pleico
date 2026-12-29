// Tasks on another of the user's machines: a second pleico with a home and a state folder of its own,
// which connects to the first. What is done there, what isn't, and what happens when one of them is away.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { anthropic, bin, cleanups, fakeProvider, isReview, pleico, sleep, start, verdict } from "./helpers.mjs";
import { answers, told, use } from "./services-setup.mjs";

const lastResult = (b) => b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").at(-1)?.content ?? "";

/** A server, and a machine called laptop with a folder for the project p. `steps`: what the model does. */
async function laptop(steps, { judge = () => "allow", project = {} } = {}) {
  const judged = [], results = [], asked = [];
  const p = await fakeProvider((b) => {
    if (isReview(b)) { judged.push(JSON.stringify(b.messages)); return verdict(judge(JSON.stringify(b.messages))); }
    const n = answers(b);
    asked.push(b); results[n] = lastResult(b);
    const step = typeof steps === "function" ? steps(b, n) : steps[n] ?? "The end.";
    return typeof step === "string" ? anthropic({ text: step }) : Array.isArray(step) ? use(step[0], step[1] ?? {}) : step;
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", ...project })).status, 200);
  const home = path.join(s.root, "far home"), folder = path.join(home, "code/x"), env = { HOME: home, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", PLEICO_DATA: "", TMPDIR: path.join(home, "tmp") };
  for (const d of [folder, path.join(home, "code/other"), path.join(home, "tmp"), path.join(home, ".ssh")]) mkdirSync(d, { recursive: true });
  const local = (args, input = "") => pleico(s.state, ["local", ...args], { input, env });
  const added = await pleico(s.state, ["machine", "add", "laptop"]);
  assert.equal(added.code, 0, added.err);
  const token = added.out.trim(), config = path.join(home, ".config/pleico-local/config.json"), far = path.join(home, ".local/state/pleico-local");
  let child;
  const serve = async () => {
    child = spawn(bin, ["local", "serve"], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", (d) => { said += d; });
    const mine = child;
    for (let i = 0; i < 200 && !said.includes("Connected"); i++) { if (mine.exitCode !== null) break; await sleep(25); }
    return { said: () => said, code: () => mine.exitCode };
  };
  const down = () => new Promise((r) => { if (!child || child.exitCode !== null) return r(); child.once("exit", r); child.kill("SIGKILL"); });
  cleanups.push(() => { child?.kill("SIGKILL"); });
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(far, "pleico.db")); try { d.exec("PRAGMA busy_timeout = 10000"); return d.prepare(sql).all(...args); } finally { d.close(); } };
  const login = async () => {
    const r = await local(["login", s.base], token);
    assert.equal(r.code, 0, r.err);
    const a = await local(["add", folder, "--project", "p"]);
    assert.equal(a.code, 0, a.err);
  };
  const task = async (prompt, more = {}) => { const r = await s.post("/api/chats", { project: "p", machine: "laptop", prompt, ...more }); assert.equal(r.status, 201, r.error); return r.id; };
  const look = (id) => s.get(`/api/chats/${id}/events/0`);
  const until = async (id, what, ok) => { for (let i = 0; i < 400; i++) { const r = await look(id); if (ok(r)) return r; await sleep(50); } assert.fail(`timed out waiting for ${what}: ${JSON.stringify((await look(id)).events.map((e) => [e.kind, e.name, (e.text ?? "").slice(0, 300)]), null, 1)}`); };
  const ends = (id, state = "done") => until(id, state, (r) => r.task.state === state);
  return { ...s, p, judged, results, asked, home, folder, local, token, config, far, serve, down, db, login, task, look, until, ends };
}

test("connecting, and what the token is good for", async () => {
  const s = await laptop([]);
  assert.match((await s.local(["status"])).err, /isn't connected to a pleico/);
  assert.match((await s.local(["login", s.base], "machine_wrong")).err, /doesn't know this machine's token/);
  assert.match((await s.local(["login", "http://pleico.example"], s.token)).err, /has to start with https/);
  await s.login();
  assert.match((await s.local(["add", s.folder, "--project", "nope"])).err, /no project nope/);
  assert.match((await s.local(["add", path.join(s.home, ".ssh"), "--project", "p"])).err, /which is closed/);
  assert.match((await s.local(["add", s.home, "--project", "p"])).err, /contains pleico's settings/);
  assert.match((await s.local(["list"])).out, /^p {2}.*code\/x\n/);
  assert.equal((await s.local(["status"])).code, 3);
  await s.serve();
  assert.equal((await s.local(["status"])).code, 0);
  const [m] = await s.get("/api/machines");
  assert.deepEqual([m.name, m.here, m.checkouts], ["laptop", true, [{ project: "p", machine: "laptop", folder: s.folder, secrets: false }]]);
  assert.match(m.system, /\w+ \w+/);
  // Not an API token, no session, and nobody else's calls.
  const ask = (p, body, token = s.token) => fetch(s.base + p, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.equal((await ask("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await ask("/api/chats", { prompt: "x" })).status, 403);
  assert.equal((await ask("/machine/next", { wait: false }, "x")).status, 401);
  const before = (await s.get(`/api/chats/${s.id}/events/0`)).task.messages.length;
  assert.equal((await ask("/machine/answer", { news: [{ id: "n1", task: s.id, text: "do it", from: "job:1" }, { id: "n2", task: s.id, text: "do it", from: "" }] })).status, 200);
  assert.equal((await s.get(`/api/chats/${s.id}/events/0`)).task.messages.length, before);
  // Its settings are nobody else's to read, and a new token ends the old one.
  assert.equal(statSync(path.dirname(s.config)).mode & 0o77, 0);
  assert.equal((await pleico(s.state, ["machine", "renew", "laptop"])).code, 0);
  for (let i = 0; i < 100 && (await s.local(["status"])).code === 0; i++) await sleep(50);
  assert.match((await s.local(["status"])).err, /`pleico local login` takes a new one/);
});

test("files, commands and instructions are the machine's; the rest stays here", async () => {
  const s = await laptop([
    ["read_file", { path: "a.txt" }], ["write_file", { path: "b.txt", content: "new\n" }], ["edit_file", { path: "b.txt", old_text: "new", new_text: "newer" }], ["search", { pattern: "far" }],
    ["shell", { script: "pwd; cat b.txt; echo $GREETING; env | grep -c '^TOPSECRET' " }], ["load_skill", { name: "farskill" }], ["note_set", { key: "k", value: "v" }], ["read_file", { path: "../link/id" }], ["worktree_start"], "Done there.",
  ], { project: { env: [{ name: "GREETING", value: "hello" }] } });
  writeFileSync(path.join(s.folder, "a.txt"), "far away\n");
  writeFileSync(path.join(s.folder, "AGENTS.md"), "FAR INSTRUCTIONS");
  writeFileSync(path.join(s.workspace, "a.txt"), "near\n");
  writeFileSync(path.join(s.workspace, "AGENTS.md"), "NEAR INSTRUCTIONS");
  mkdirSync(path.join(s.folder, ".agents/skills/farskill"), { recursive: true });
  writeFileSync(path.join(s.folder, ".agents/skills/farskill/SKILL.md"), "---\nname: farskill\ndescription: A skill over there\n---\nFAR SKILL");
  writeFileSync(path.join(s.home, ".ssh/id"), "PRIVATE");
  symlinkSync(path.join(s.home, ".ssh"), path.join(s.home, "code/link"));
  assert.equal((await s.post("/api/secrets", { project: "p", name: "TOPSECRET", value: "hunter2-hunter2" })).status, 200);
  await s.login(); await s.serve();
  const id = await s.task("go"), r = await s.ends(id);
  assert.equal(r.task.workspace, s.folder);
  assert.match(s.results[1], /far away/);
  assert.equal(readFileSync(path.join(s.folder, "b.txt"), "utf8"), "newer\n");
  assert.ok(!existsSync(path.join(s.workspace, "b.txt")));
  assert.match(s.results[4], /a\.txt/);
  assert.ok(s.results[5].includes(`${s.folder}\nnewer\nhello\n0\n`), s.results[5]);
  assert.match(s.results[6], /FAR SKILL/);
  assert.match(s.results[8], /Refused by the machine: this machine keeps .*\.ssh closed/);
  assert.match(s.results[9], /don't work on other machines yet/);
  assert.deepEqual(await s.get(`/api/chats/${id}/notes`), { k: "v" });
  const first = told(s.asked[0]);
  assert.ok(first.includes("FAR INSTRUCTIONS") && !first.includes("NEAR INSTRUCTIONS") && first.includes("A skill over there") && first.includes("on the user's machine laptop"));
  // Whoever judges a call knows where it runs.
  assert.ok(s.judged.length > 0 && s.judged.every((j) => j.includes("on the machine laptop")));
  assert.ok(s.judged.every((j) => !j.includes("a.txt")), "reading in the workspace needs nobody there either");
});

test("secrets go there only if the user says so, and stay hidden", async () => {
  const s = await laptop((b, n) => (n % 2 ? "ok" : ["shell", { script: `echo "[$TOPSECRET]" | tee seen${told(b).includes("TWO") ? 2 : 1}` }]));
  await s.post("/api/secrets", { project: "p", name: "TOPSECRET", value: "hunter2-hunter2" });
  await s.login(); await s.serve();
  await s.ends(await s.task("ONE"));
  assert.equal(readFileSync(path.join(s.folder, "seen1"), "utf8"), "[]\n");
  assert.equal((await pleico(s.state, ["machine", "secrets", "laptop", "p", "on"])).code, 0);
  const r = await s.ends(await s.task("TWO"));
  assert.equal(readFileSync(path.join(s.folder, "seen2"), "utf8"), "[hunter2-hunter2]\n");
  assert.ok(!JSON.stringify(r.events).includes("hunter2") && JSON.stringify(r.events).includes("[***]"));
  assert.ok(!JSON.stringify(s.db("SELECT * FROM machine_calls")).includes("hunter2") && !JSON.stringify(s.db("SELECT * FROM secrets")).includes("hunter2"));
});

test("the machine's own limits", async () => {
  const s = await laptop([["shell", { script: "git push origin" }], ["shell", { script: "cat ~/.config/pleico-local/config.json" }], ["read_file", { path: "/etc/hostname" }], ["shell", { script: "true", cwd: "../other" }], "ok"], { project: { default_action: "allow" } });
  await s.login();
  const c = JSON.parse(readFileSync(s.config, "utf8"));
  writeFileSync(s.config, JSON.stringify({ ...c, never: ["git push*"] }));
  await s.serve();
  await s.ends(await s.task("go"));
  assert.match(s.results[1], /never runs such a command/);
  assert.match(s.results[2], /names pleico's own settings/);
  assert.match(s.results[3], /outside the folders/);
  assert.match(s.results[4], /exit status 0/);
});

test("a machine that is away, a command that outlives the connection, and nothing done twice", async () => {
  const s = await laptop([["shell", { script: "echo x >> ran; while [ ! -e go ]; do sleep 0.05; done; echo LATE" }], "ok"]);
  await s.login();
  const id = await s.task("go");
  await sleep(600);
  // Nobody is there: the task waits, and nothing has failed.
  assert.equal((await s.look(id)).running, true);
  await s.serve();
  for (let i = 0; i < 200 && !existsSync(path.join(s.folder, "ran")); i++) await sleep(50);
  // The connection ends, and so does the turn; the command goes on.
  await s.down();
  process.kill(-Number(readFileSync(path.join(s.state, "run", `${id}.pid`), "utf8")), "SIGKILL");
  await s.until(id, "another turn", (r) => r.events.some((e) => e.name === "revived"));
  writeFileSync(path.join(s.folder, "go"), "");
  await sleep(500);
  await s.serve();
  await s.ends(id);
  assert.match(s.results[1], /LATE[^]*exit status 0/);
  assert.equal(readFileSync(path.join(s.folder, "ran"), "utf8"), "x\n");
  for (let i = 0; i < 100 && s.db("SELECT id FROM machine_calls").length; i++) await sleep(50);
  assert.equal(s.db("SELECT id FROM machine_calls").length, 0);
});

test("Stop ends the command there, and a background job reports from there", async () => {
  const s = await laptop((b, n) => (told(b).includes("SLOW") ? ["shell", { script: "echo $$ > pid; sleep 60" }] : told(b).includes("ended: exit status 0") ? "heard it" : n === 0 ? ["job_start", { script: "sleep 0.5; echo BACK" }] : "waiting"));
  await s.login(); await s.serve();
  const slow = await s.task("SLOW"), file = path.join(s.folder, "pid");
  for (let i = 0; i < 200 && !(existsSync(file) && readFileSync(file, "utf8")); i++) await sleep(50);
  const pid = Number(readFileSync(file, "utf8")), lives = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(lives());
  await s.post(`/api/chats/${slow}/stop`);
  for (let i = 0; i < 100 && lives(); i++) await sleep(50);
  assert.equal(lives(), false);
  const id = await s.task("BACKGROUND");
  const r = await s.until(id, "the job's news", (r) => r.events.some((e) => e.kind === "assistant" && e.text === "heard it"));
  const news = r.events.filter((e) => e.kind === "user" && e.by?.startsWith("job:"));
  assert.equal(news.length, 1);
  assert.match(news[0].text, /BACK/);
});

test("subtasks work where their task does, and elsewhere only if the user says so", async () => {
  const s = await laptop((b, n) => {
    const all = told(b);
    if (all.includes("KID")) return n ? "kid done" : ["shell", { script: "pwd > kid" }];
    return n === 0 ? ["task_spawn", { prompt: "KID one" }] : n === 1 ? ["task_spawn", { prompt: "KID two", machine: "desktop" }] : "ok";
  });
  await s.login(); await s.serve();
  const id = await s.task("PARENT"), r = await s.until(id, "the question", (r) => r.events.some((e) => e.kind === "approval_request"));
  assert.match(r.events.find((e) => e.kind === "approval_request").text, /another machine of yours, desktop/);
  await s.post(`/api/chats/${id}/decisions`, { id: r.events.find((e) => e.kind === "approval_request").id, decision: "deny", reason: "" });
  for (let i = 0; i < 200 && !existsSync(path.join(s.folder, "kid")); i++) await sleep(50);
  assert.equal(readFileSync(path.join(s.folder, "kid"), "utf8"), `${s.folder}\n`);
  assert.match((await s.post("/api/chats", { project: "p", machine: "nowhere", prompt: "x" })).error, /has no folder for the project p/);
  assert.match((await s.post("/api/machines/remove", { name: "nowhere" })).error, /no machine/);
});
