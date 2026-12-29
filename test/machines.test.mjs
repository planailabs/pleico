// Tasks on another of the user's machines: a second pleico with a home and a state folder of its own,
// which connects to the first. What is done there, what isn't, and what happens when one of them is away.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanups, listen, pleico, sleep } from "./helpers.mjs";
import { laptop } from "./laptop.mjs";
import { told, wait } from "./services-setup.mjs";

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
  // In a folder, nothing has to be named. Beside the project's folder others may be used, and one that is gone is marked.
  const at = (folder, args) => pleico(s.state, ["local", ...args], { cwd: folder, env: s.env }), extra = path.join(s.home, "code/other"), old = path.join(s.home, "code/old");
  mkdirSync(old);
  assert.match((await at(extra, ["add"])).err, /say for which project/);
  assert.equal((await at(old, ["add", "--project", "p", "--also"])).code, 0);
  assert.equal((await at(extra, ["add", "--every-project"])).code, 0);
  rmdirSync(old);
  assert.equal((await s.local(["list"])).out.split("\n").slice(0, 3).join("\n"), `p  ${s.folder}\np  ${old}  (as well)  (gone)\n(every project)  ${extra}`);
  assert.match((await s.local(["remove", old])).err, /Nothing works in .*old any more/);
  assert.match((await at(s.home, ["remove"])).err, /neither a folder that is offered here/);
  assert.equal((await at(extra, ["remove"])).code, 0);
  assert.equal((await s.local(["list"])).out.split("\n")[1].split(":")[0], "closed to file tools");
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

test("without encryption only to the own network, or if the user says so", async () => {
  // This address leads here, and isn't one of a network at home.
  const s = await laptop(["Hi."]);
  const proxy = http.createServer((q, r) => q.pipe(http.request(s.base + q.url, { method: q.method, headers: { ...q.headers, host: new URL(s.base).host } }, (a) => { r.writeHead(a.statusCode, a.headers); a.pipe(r); }).on("error", () => r.destroy())));
  const far = `http://0.0.0.0:${await listen(proxy)}`;
  cleanups.push(() => { proxy.closeAllConnections(); proxy.close(); });
  assert.match((await s.local(["login", far], s.token)).err, /or with --insecure/);
  const r = await s.local(["login", far, "--insecure"], s.token);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /isn't encrypted: whoever is on the way can read/);
  assert.equal((await s.local(["add", s.folder, "--project", "p"])).code, 0);
  await s.serve();
  await s.ends(await s.task("go"));
  // It was said for this server, and not for another.
  assert.match((await s.local(["login", "http://pleico.example"], s.token)).err, /or with --insecure/);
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
  assert.match(s.results[9], /not in a git repository/);
  assert.deepEqual(await s.get(`/api/chats/${id}/notes`), { k: "v" });
  const first = told(s.asked[0]);
  assert.ok(first.includes("FAR INSTRUCTIONS") && !first.includes("NEAR INSTRUCTIONS") && first.includes("A skill over there") && first.includes("on the user's machine laptop"));
  // Whoever judges a call knows where it runs.
  assert.ok(s.judged.length > 0 && s.judged.every((j) => j.includes("on the machine laptop")));
  assert.ok(s.judged.every((j) => !j.includes("a.txt")), "reading in the workspace needs nobody there either");
});

test("the user's instructions, rules and skills on the server go along; the machine's own are nearer", async () => {
  const s = await laptop([
    ["load_skill", { name: "tool" }], ["shell", { script: "\"$TMPDIR\"/skill-tool/bin/run" }], ["load_skill", { name: "both" }], ["load_skill", { name: "plugged" }], ["load_skill", { name: "pleico-tasks" }], ["load_skill", { name: "elsewhere" }], "Done.",
  ]);
  const put = (file, text, mode) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text, { mode }); };
  const skill = (dir, name, text) => put(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n${text}`);
  const mine = path.join(s.root, ".agents");
  put(path.join(mine, "AGENTS.md"), "SERVER INSTRUCTIONS with hunter2-hunter2");
  put(path.join(mine, "rules/style.md"), "SERVER STYLE");
  put(path.join(mine, "rules/rare.md"), "---\ndescription: about releases\n---\nRARE");
  put(path.join(mine, "rules/twice.md"), "SERVER TWICE");
  skill(path.join(mine, "skills"), "tool", "SERVER TOOL");
  put(path.join(mine, "skills/tool/bin/run"), "#!/usr/bin/env bash\necho it runs on $PWD\n", 0o755);
  put(path.join(mine, "skills/tool/key.txt"), "key=hunter2-hunter2");
  put(path.join(s.root, "private"), "PRIVATE"); symlinkSync(path.join(s.root, "private"), path.join(mine, "skills/tool/link.txt"));
  skill(path.join(mine, "skills"), "both", "SERVER BOTH");
  put(path.join(s.state, "plugins/plug.json"), JSON.stringify({ id: "plug", url: "https://x/plug" }));
  skill(path.join(s.state, "plugins/plug/skills"), "plugged", "FROM A PLUGIN");
  put(path.join(s.state, "plugins/plug/rules/plugrule.md"), "PLUGIN RULE");
  // Of a project here, this one's or another's, nothing goes along.
  skill(path.join(s.workspace, ".agents/skills"), "elsewhere", "NOT FOR THERE");
  put(path.join(s.home, ".agents/AGENTS.md"), "LAPTOP INSTRUCTIONS");
  put(path.join(s.folder, ".agents/rules/twice.md"), "FAR TWICE");
  skill(path.join(s.home, ".agents/skills"), "both", "FAR BOTH");
  assert.equal((await s.post("/api/secrets", { project: "p", name: "TOPSECRET", value: "hunter2-hunter2" })).status, 200);
  await s.login(); await s.serve();
  const id = await s.task("go"), r = await s.ends(id);
  const seen = r.events.filter((e) => e.kind === "context"), said = (name) => seen.find((e) => e.name.includes(name))?.text;
  const order = seen.map((e) => e.name).filter((n) => n.startsWith("Instructions"));
  assert.deepEqual(order, [`Instructions from the server's ${mine}/AGENTS.md`, `Instructions from ${s.home}/.agents/AGENTS.md`]);
  assert.equal(said("the server's"), "SERVER INSTRUCTIONS with ***");
  assert.deepEqual([said("Rule style"), said("Rule plugrule"), said("Rule twice")], ["SERVER STYLE", "PLUGIN RULE", "FAR TWICE"]);
  const rare = /- (\/.*rare\.md) — about releases/.exec(said("More rules"))[1];
  assert.equal(readFileSync(rare, "utf8"), "RARE");
  assert.ok(rare.startsWith(path.join(s.home, "tmp/")));
  for (const name of ["tool", "both", "plugged"]) assert.equal(said("Skills").split(`- ${name} — `).length, 2, name);
  assert.ok(!said("Skills").includes("elsewhere"));
  // Each part once, although they are asked for before every request.
  assert.equal(new Set(seen.map((e) => e.name)).size, seen.length);
  assert.match(s.results[1], /SERVER TOOL[^]*On the server only[^]*: key\.txt, link\.txt/);
  assert.match(s.results[2], /it runs on .*code\/x/);
  assert.ok(s.results[3].includes("FAR BOTH") && !s.results[3].includes("SERVER BOTH"));
  assert.match(s.results[4], /FROM A PLUGIN/);
  assert.match(s.results[5], /pleico/);
  assert.match(s.results[6], /there is no skill called elsewhere/);
  const db = JSON.stringify([s.db("SELECT * FROM machine_calls"), s.serverDb("SELECT input FROM machine_calls")]);
  assert.ok(!db.includes("hunter2") && !db.includes("PRIVATE") && !db.includes(Buffer.from("key=hunter2").toString("base64").slice(0, 12)));
});

test("what the machine keeps closed by a pattern can't be read, written, found or listed", async () => {
  const refused = [["read_file", { path: ".env" }], ["read_file", { path: "deep/link" }], ["write_file", { path: "deep/.env", content: "x" }], ["edit_file", { path: ".env", old_text: "PRIVATE", new_text: "x" }], ["search", { pattern: "PRIVATE", path: ".env" }], ["list_files", { path: "vault" }], ["read_file", { path: "vault/a/b" }]];
  const s = await laptop([...refused, ["search", { pattern: "PRIVATE", context: 1 }], ["find_files", { pattern: "**" }], ["list_files", { path: "." }], ["read_file", { path: ".env.example" }], "Done."]);
  mkdirSync(path.join(s.folder, "deep")); mkdirSync(path.join(s.folder, "vault/a"), { recursive: true });
  for (const [f, text] of [[".env", "KEY=PRIVATE"], [".env.example", "KEY=PRIVATE example"], ["open.txt", "PRIVATE too"], ["vault/a/b", "PRIVATE"]]) writeFileSync(path.join(s.folder, f), `${text}\n`);
  symlinkSync("../.env", path.join(s.folder, "deep/link"));
  await s.login();
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  assert.deepEqual([config.closed, config.never], [["~/.ssh", "~/.gnupg", "~/.aws"], ["sudo *"]]);
  writeFileSync(s.config, JSON.stringify({ ...config, closed: ["**/*.{a,b}"] }));
  assert.match((await s.local(["list"])).err, /a pattern can only have \* and \*\*/);
  writeFileSync(s.config, JSON.stringify({ ...config, closed: ["**/.env", "~/code/*/vault/**"] }));
  await s.serve();
  const id = await s.task("go");
  await s.ends(id);
  refused.forEach((c, i) => assert.match(s.results[i + 1], /Refused by the machine: this machine keeps .* closed/, JSON.stringify(c)));
  const [search, found, list, example] = s.results.slice(refused.length + 1);
  assert.match(search, /\.env\.example:1:KEY=PRIVATE example/); assert.match(search, /open\.txt:1:/); assert.match(search, /\[2 matches\]/);
  assert.match(found, /\.env\.example\n/); assert.match(found, /\[2 files\]/);
  assert.equal(list.replace(/ {2}\d+ bytes/g, ""), ".env.example\ndeep/\nopen.txt\n[2 more that this machine keeps closed]");
  assert.match(example, /PRIVATE example/);
  assert.equal(readFileSync(path.join(s.folder, ".env"), "utf8"), "KEY=PRIVATE\n");
  assert.ok(!existsSync(path.join(s.folder, "deep/.env")));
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
  // With the next call they aren't gone for a moment, in which a command would start without them.
  s.db("CREATE TABLE seen_gone (name TEXT)");
  s.db("CREATE TRIGGER seen_gone AFTER DELETE ON secrets BEGIN INSERT INTO seen_gone VALUES (old.name); END");
  await s.ends(await s.task("TWO again"));
  assert.deepEqual(s.db("SELECT name FROM seen_gone"), []);
  assert.equal((await pleico(s.state, ["machine", "secrets", "laptop", "p", "off"])).code, 0);
  await s.ends(await s.task("ONE more"));
  assert.equal(readFileSync(path.join(s.folder, "seen1"), "utf8"), "[]\n");
  assert.equal(s.db("SELECT name FROM secrets").length, 0);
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

test("cron entries and triggers start tasks there, their scripts run here, and a task needs the user's word for that", async () => {
  const s = await laptop((b, n) => {
    const all = told(b);
    if (all.includes("SETUP")) return n === 0 ? ["cron_add", { expr: "0 3 * * *", title: "Theirs", prompt: "NIGHTLY", machine: "laptop" }] : n === 1 ? ["trigger_add", { name: "theirs", every: "1h", script: "true", title: "x", prompt: "y", machine: "laptop" }] : "ok";
    const file = all.includes("NIGHTLY") ? "nightly" : "event";
    return n === 0 ? ["shell", { script: `pwd >> ${file}` }] : "done there";
  });
  await s.login(); await s.serve();
  const p = async () => (await s.get("/api/automation")).find((x) => x.id === "p");
  const ok = async (to, body) => { const r = await s.post(to, body); assert.ok(r.status < 300, `${to}: ${r.error}`); return r; };
  const started = (origin, n = 1) => wait(`${n} tasks of ${origin}`, async () => { const all = (await s.get("/api/chats")).filter((t) => t.origin.startsWith(origin)); return all.length === n && all; });
  const there = (name) => readFileSync(path.join(s.folder, name), "utf8");

  const def = { expr: "0 3 * * *", title: "Nightly", prompt: "NIGHTLY", overlap: "parallel", machine: "laptop" };
  assert.match((await s.post("/api/crons", { project: "p", id: "", def: { ...def, machine: "nowhere" } })).error, /has no folder for the project p/);
  const { id } = await ok("/api/crons", { project: "p", id: "", def });
  s.serverDb("UPDATE crons SET next_run = 1 WHERE id = ?", id);
  const [nightly] = await started(`cron:${id}`);
  assert.equal(nightly.machine, "laptop");
  await s.ends(nightly.id);
  assert.equal(there("nightly"), `${s.folder}\n`);

  // The script looks at the server's folder, and the task that it starts works in the machine's.
  await ok("/api/triggers", { project: "p", name: "t", def: { every: "1h", title: "Event", prompt: "EVENT", machine: "laptop", script: `pwd > script-ran; echo '{"key":"one"}'` } });
  // Its first look is at once, so nobody has to ask for it.
  const [event] = await started("trigger:");
  await s.ends(event.id);
  assert.equal(there("event"), `${s.folder}\n`);
  assert.equal(readFileSync(path.join(s.workspace, "script-ran"), "utf8"), `${s.workspace}\n`);
  assert.ok(!existsSync(path.join(s.folder, "script-ran")) && !existsSync(path.join(s.workspace, "event")));

  // Its time comes while the machine is away: the task waits for it, and nothing fails.
  await s.down();
  s.serverDb("UPDATE crons SET next_run = 1 WHERE id = ?", id);
  const late = (await started(`cron:${id}`, 2)).find((t) => t.id !== nightly.id);
  await sleep(300);
  assert.ok(!["done", "failed"].includes((await s.look(late.id)).task.state));
  assert.equal(there("nightly"), `${s.folder}\n`);
  await s.serve();
  await s.ends(late.id);
  assert.equal(there("nightly"), `${s.folder}\n`.repeat(2));

  // The approver would allow everything here, but isn't asked.
  const { id: task } = await ok("/api/chats", { project: "p", prompt: "SETUP" });
  const asked = (n) => s.until(task, `question ${n}`, (r) => r.events.filter((e) => e.kind === "approval_request").length === n).then((r) => r.events.filter((e) => e.kind === "approval_request").at(-1));
  const cron = await asked(1);
  assert.match(cron.text, /another machine of yours, laptop/);
  assert.equal((await p()).crons.length, 1);
  await ok(`/api/chats/${task}/decisions`, { id: cron.id, decision: "allow", reason: "" });
  const trigger = await asked(2);
  assert.match(trigger.text, /another machine of yours, laptop/);
  assert.equal((await p()).crons.find((c) => c.def.title === "Theirs").def.machine, "laptop");
  await ok(`/api/chats/${task}/decisions`, { id: trigger.id, decision: "deny", reason: "" });
  await s.ends(task);
  assert.deepEqual((await p()).triggers.map((t) => t.name), ["t"]);

  // Taken back there, the folder is no place for the next run, and the entry says so.
  assert.equal((await s.local(["remove", "--", "p"])).code, 0);
  await wait("the server to know", async () => !(await s.get("/api/machines"))[0].checkouts.length);
  s.serverDb("UPDATE crons SET next_run = 1 WHERE id = ?", id);
  await wait("the problem", async () => /has no folder for the project p/.test((await p()).crons.find((c) => c.id === id).problem));
});

test("a long result is kept there and read from there, and the memory in the repository is the server's", async () => {
  const id = (b) => /read_result with id (\S+) has/.exec(JSON.stringify(b.messages))[1];
  const s = await laptop((b, n) => [["shell", { script: "seq 20000" }], () => ["read_result", { id: id(b), pattern: "^1234$", context: 1 }], ["read_result", { id: "r1-aa" }], ["memory_read", { scope: "project" }]].map((x) => (typeof x === "function" ? n === 1 && x() : x))[n] ?? "ok", { project: { memory: "repo" } });
  mkdirSync(path.join(s.workspace, ".pleico/memory"), { recursive: true });
  writeFileSync(path.join(s.workspace, ".pleico/memory/INDEX.md"), "# Memory\nKEPT ON THE SERVER");
  await s.login(); await s.serve();
  await s.ends(await s.task("go"));
  assert.equal(s.results[2], "1233\t1233\n1234\t1234\n1235\t1235\n");
  assert.match(s.results[3], /there is no kept result r1-aa/);
  assert.match(s.results[4], /KEPT ON THE SERVER/);
  assert.ok(told(s.asked[0]).includes("KEPT ON THE SERVER"));
});
