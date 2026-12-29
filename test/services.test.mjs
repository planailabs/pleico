// Services, locks and the sweeper, end to end. Waits that take minutes in real life are cut short
// by moving times in the database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sleep, anthropic, cleanups } from "./helpers.mjs";
import { age, answers, setup, told, use, wait } from "./services-setup.mjs";

const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const RUNS = 'echo "$$ $PPID" > pids; echo "hello from $PLEICO_SERVICE"; trap "echo bye > bye; exit 0" TERM; while :; do sleep 0.05; done';
const pids = (s) => s.read("pids").trim().split(" ");

test("services", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("up when its check passes, down when it stops answering, stopped and started by the user", async () => {
      const s = await setup();
      await s.save({ name: "web", script: RUNS, health: "echo checking; test -e healthy", interval: 1 });
      await wait("the first check", async () => (await s.service("web")).status === "starting" && s.read("pids"));
      await sleep(300);
      assert.equal((await s.service("web")).status, "starting");
      writeFileSync(s.file("healthy"), "");
      const up = await s.reach("web", "up");
      assert.deepEqual([up.failures, up.approved], [0, up.digest]);
      const logs = await s.post("/api/services/logs", { project: "p", name: "web" });
      assert.match(logs.text, /hello from web/);
      assert.equal(logs.runs.length, 1);
      const [first] = pids(s);
      await s.act("web", "restart");
      await wait("another process", () => s.read("pids") && pids(s)[0] !== first);
      assert.equal(s.read("bye"), "bye\n");
      assert.ok(!alive(first));
      await s.reach("web", "up");
      rmSync(s.file("healthy"));
      const down = await s.reach("web", "backoff");
      assert.match(down.last_error, /stopped answering: its health check failed \(exit status 1\): checking/);
      assert.ok(down.failures === 1 && down.next_start > Date.now());
      assert.ok(!alive(pids(s)[0]));
      await s.act("web", "stop");
      await s.reach("web", "stopped");
      writeFileSync(s.file("healthy"), "");
      await s.act("web", "start");
      assert.equal((await s.reach("web", "up")).failures, 0);
      const [last] = pids(s);
      await s.act("web", "remove");
      await wait("it to end", () => !alive(last));
      assert.deepEqual((await s.list()).services, []);
    }),

    t.test("outlives the server; its process never outlives the one that looks after it", async () => {
      const s = await setup();
      await s.save({ name: "db", script: RUNS });
      await s.reach("db", "up");
      const [pid, keeper] = pids(s);
      const env = { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: path.join(s.root, "state"), PLEICO_SHARE: path.resolve(import.meta.dirname, ".."), PLEICO_PORT: new URL(s.base).port };
      s.child.kill("SIGKILL");
      await sleep(300);
      assert.ok(alive(pid));
      const again = spawn(process.env.PLEICO_BIN, ["serve"], { env, stdio: "ignore" });
      cleanups.push(() => again.kill("SIGKILL"));
      await wait("the server", () => fetch(`${s.base}/healthz`).then((r) => r.ok, () => false));
      await sleep(700);
      assert.deepEqual([(await s.service("db")).status, pids(s)[0]], ["up", pid]);
      process.kill(Number(keeper), "SIGKILL");
      await wait("the service to be ended", () => !alive(pid));
      s.db("UPDATE services SET since = 1");
      const d = await s.reach("db", "backoff");
      assert.match(d.last_error, /process that looked after it was killed/);
      s.db("UPDATE services SET next_start = 0");
      await wait("a new one", () => pids(s)[0] !== pid);
      // A project takes its services along.
      const [next] = pids(s);
      await s.post("/api/projects/remove", { id: "p" });
      await wait("it to end", () => !alive(next));
    }),

    t.test("text from the repository or a task runs only after the user has approved exactly that", async () => {
      const s = await setup((body) => (answers(body) ? anthropic({ text: "ok" }) : use("service_add", { name: "worker", script: "echo ran > worker-ran; sleep 60" })));
      const dir = s.file(".agents/services/web");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "SERVICE.md"), "---\ndescription: the site\nscript: serve\nready_timeout: 1m\n---\nLook at the config first.\n");
      writeFileSync(path.join(dir, "serve"), `#!${process.execPath}\nrequire('fs').writeFileSync('one', process.env.PLEICO_SERVICE); setInterval(() => {}, 1000);\n`);
      const found = await s.reach("web", "approval");
      assert.deepEqual([found.source, found.description, found.ready_timeout, found.notes], ["repo", "the site", 60, "Look at the config first."]);
      const id = await s.task("add it");
      await s.ends(id);
      assert.match((await s.results(id))[0], /starts once the user has approved/);
      const worker = await s.reach("worker", "approval");
      assert.equal(worker.made_by, `task:${id}`);
      assert.equal((await s.get("/api/services/attention")).count, 2);
      // Switching it on is no approval, and neither is the approval of other text.
      await s.act("worker", "restart");
      assert.match((await s.act("worker", "approve", found.digest)).error, /has changed since you saw it/);
      await sleep(700);
      assert.ok(!existsSync(s.file("worker-ran")) && !existsSync(s.file("one")));
      await s.act("web", "approve", found.digest);
      await s.reach("web", "up");
      assert.equal(s.read("one"), "web");
      // Other text stops it and has to be approved anew.
      writeFileSync(path.join(dir, "serve"), `#!${process.execPath}\nrequire('fs').writeFileSync('two', '');\n`);
      const changed = await s.reach("web", "approval");
      assert.notEqual(changed.digest, found.digest);
      assert.equal(changed.run, "");
      await sleep(600);
      assert.ok(!existsSync(s.file("two")));
      // What the user makes of it is written into its files, and is allowed by that.
      const save = (more, was) => s.post("/api/services", { project: "p", was, service: { name: "web", script: "touch three; sleep 60", notes: "Changed: \"here\"", ...more } });
      assert.match((await save({}, found.digest)).error, /changed since you opened it/);
      assert.match((await s.post("/api/services", { project: "p", new: true, service: { name: "web", script: "x" } })).error, /already is a service/);
      assert.equal((await save({}, changed.digest)).status, 200);
      const edited = await s.reach("web", "up");
      assert.deepEqual([edited.source, edited.notes, s.read(".agents/services/web/serve"), existsSync(s.file("three"))], ["repo", "Changed: \"here\"", "touch three; sleep 60", true]);
      assert.match(s.read(".agents/services/web/SERVICE.md"), /script: "serve"/);
      writeFileSync(path.join(dir, "SERVICE.md"), "---\nport: 80\n---\n");
      assert.match((await s.list()).problems[0], /"port", which services don't have/);
      writeFileSync(path.join(dir, "SERVICE.md"), "---\nscript: ../../../secret\n---\n");
      assert.match((await s.list()).problems[0], /name of a file beside SERVICE.md/);
      rmSync(dir, { recursive: true });
      await wait("it to go", async () => !(await s.service("web")));
    }),

    t.test("one that keeps failing gets one task to repair it", async () => {
      const s = await setup((body) => (answers(body) ? anthropic({ text: "looked" }) : use("service_logs", { name: "bad" })));
      await s.save({ name: "bad", script: "echo SECRET-LOOKING-OUTPUT; exit 3" });
      for (let n = 1; n <= 6; n++) {
        const d = await wait(`failure ${n}`, async () => { const d = await s.service("bad"); return d.failures === n && d; });
        assert.match(d.last_error, /exit status 3/);
        assert.ok(d.next_start - d.since === Math.min(5000 * 2 ** (n - 1), 3600000));
        s.db("UPDATE services SET next_start = 0");
      }
      const tasks = (await s.get("/api/chats")).filter((c) => c.origin === "service:bad");
      assert.equal(tasks.length, 1);
      assert.equal((await s.service("bad")).repair, tasks[0].id);
      await s.ends(tasks[0].id);
      const { events } = await s.get(`/api/chats/${tasks[0].id}/events/0`);
      const message = events.find((e) => e.kind === "user");
      assert.equal(message.by, "service:bad");
      assert.ok(!message.text.includes("SECRET"));
      assert.match(events.find((e) => e.kind === "tool_result").text, /SECRET-LOOKING-OUTPUT/);
    }),

    t.test("what can't be a service is refused, and a slow start is a failure", async () => {
      const s = await setup();
      const refused = async (service, why) => assert.match((await s.post("/api/services", { project: "p", service })).error, why);
      await refused({ name: "A b", script: "x" }, /lowercase letters/);
      await refused({ name: "a", script: " " }, /needs a script/);
      await refused({ name: "a", script: "x", interval: 0 }, /between checks/);
      await refused({ name: "a", script: "x", worktree: "none" }, /no worktree called none/);
      assert.match((await s.post("/api/services", { project: "", service: { name: "a", script: "x" } })).error, /only a project/);
      await s.save({ name: "slow", script: RUNS.replace('trap "echo bye > bye; exit 0"', "trap ''"), health: "false", ready_timeout: 1, stop_timeout: 1 });
      const d = await s.reach("slow", "backoff");
      assert.match(d.last_error, /did not come up within 1 seconds/);
      // It ignores the polite signal, so it was killed.
      assert.ok(!alive(pids(s)[0]));
    }),
  ]);
});

test("locks", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("held until the task ends; others wait, before or after they start", async () => {
      const s = await setup((body) => {
        const all = told(body), n = answers(body);
        if (all.includes("HOLDER")) return n === 0 ? use("lock_acquire", { name: "deploy" }) : n === 1 ? use("shell", { script: "while ! test -e go; do sleep 0.05; done" }) : anthropic({ text: "end" });
        if (all.includes("WAITER")) return n === 0 ? use("lock_acquire", { name: "deploy", wait: false }) : n === 1 ? use("lock_acquire", { name: "deploy" }) : anthropic({ text: "end" });
        return anthropic({ text: "end" });
      });
      const holder = await s.task("HOLDER");
      await wait("the lock", async () => (await s.get("/api/locks")).length === 1);
      const waiter = await s.task("WAITER"), queued = await s.task("LATER", { locks: ["deploy:shared", "db"] });
      await wait("both to wait", async () => (await s.get("/api/locks")).filter((u) => u.waits).length === 3);
      const q = await s.state(queued);
      assert.equal(q.state, "queued");
      assert.match(q.why, /needs a lock: deploy, held by "HOLDER"/);
      // Not even the user's word passes a busy lock, and the free one of the two isn't taken alone.
      await s.post(`/api/chats/${queued}/retry`);
      await sleep(600);
      assert.equal((await s.state(queued)).state, "queued");
      assert.deepEqual((await s.get("/api/locks")).filter((u) => !u.waits).map((u) => [u.name, u.task]), [["deploy", holder]]);
      writeFileSync(s.file("go"), "");
      for (const id of [holder, waiter, queued]) await s.ends(id);
      const [busy, got] = await s.results(waiter);
      assert.match(busy, /Not taken. It is busy: deploy, held by "HOLDER"/);
      assert.match(got, /You hold deploy now/);
      await wait("all locks to be free", async () => (await s.get("/api/locks")).length === 0);
      assert.match((await s.post("/api/chats", { project: "p", prompt: "x", locks: ["two words"] })).error, /is not a lock/);
      assert.match((await s.post("/api/chats", { workspace: s.workspace, prompt: "x", locks: ["deploy"] })).error, /global:deploy/);
    }),

    t.test("a wait that can't end is refused, subtasks share, and the user can release one", async () => {
      const s = await setup((body) => {
        const all = told(body), n = answers(body);
        const step = (...calls) => (n < calls.length ? calls[n]() : anthropic({ text: "end" }));
        if (all.includes("CHILD")) return step(() => use("lock_acquire", { name: "one", wait: false }));
        if (all.includes("FIRST")) return step(() => use("lock_acquire", { name: "one" }), () => use("task_spawn", { title: "c", prompt: "CHILD" }), () => use("shell", { script: "while ! test -e second; do sleep 0.05; done" }), () => use("lock_acquire", { name: "two" }));
        return step(() => use("lock_acquire", { name: "two" }), () => use("shell", { script: "touch second; while ! test -e circle; do sleep 0.05; done" }), () => use("lock_acquire", { name: "one" }), () => use("shell", { script: "while ! test -e broken; do sleep 0.05; done" }), () => use("lock_release", { name: "two" }));
      });
      const second = await s.task("SECOND");
      await wait("the second's lock", async () => (await s.get("/api/locks")).length === 1);
      const first = await s.task("FIRST");
      await wait("the first to wait for the second", async () => (await s.get("/api/locks")).some((u) => u.waits && u.task === first));
      writeFileSync(s.file("circle"), "");
      const refusal = await wait("the refusal", async () => (await s.results(second)).find((r) => r.includes("never end")));
      assert.match(refusal, /one, held by "FIRST"/);
      await s.post("/api/locks/release", { project: "p", name: "two" });
      assert.equal((await s.post("/api/locks/release", { project: "p", name: "none" })).status, 400);
      await wait("the first to get it", async () => (await s.results(first)).some((r) => r.includes("You hold two now")));
      writeFileSync(s.file("broken"), "");
      for (const id of [first, second]) await s.ends(id);
      const { events } = await s.get(`/api/chats/${second}/events/0`);
      assert.ok(events.some((e) => e.by === "pleico" && /released your lock two/.test(e.text)));
      assert.ok((await s.results(second)).some((r) => /you don't hold two/.test(r)));
      const child = (await s.get("/api/chats")).find((c) => c.parent === first);
      assert.match((await s.results(child.id))[0], /You hold one now/);
    }),
  ]);
});

test("the sweeper proposes, on its schedule, and the user decides", async () => {
  let items = [];
  const s = await setup((body) => {
    const all = told(body), n = answers(body);
    if (all.includes("# The old tasks")) {
      if (n === 0) return use("shell", { script: "touch swept" });
      if (n === 1) return use("sweep_read", { task: items[0].task, pattern: "asking" });
      if (n === 2) return use("sweep_propose", { items: [{ task: "c1-none", action: "close", why: "x" }] });
      return n === 3 ? use("sweep_propose", { items }) : anthropic({ text: "swept" });
    }
    if (all.includes("ASKING") && n === 0) return use("ask", { question: "Red or blue?" });
    if (all.includes("BRANCH") && n < 2) return n ? use("shell", { script: "echo x > left" }) : use("worktree_start", {});
    if (all.includes("TRY-SWEEP") && n === 0) return use("sweep_propose", { items: [] });
    return anthropic({ text: "fine" });
  }, { default_action: "allow" });
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: s.workspace });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");

  assert.match((await s.post("/api/sweeper/run")).error, /nothing to sweep/);
  const asking = await s.task("ASKING"), paused = await s.task("LONG AGO"), branch = await s.task("BRANCH"), young = await s.task("YOUNG"), cheat = await s.task("TRY-SWEEP");
  await s.ends(asking, "waiting");
  for (const id of [paused, branch, young, cheat]) await s.ends(id);
  assert.match((await s.results(cheat))[0], /no tool called sweep_propose/);
  for (const id of [paused, young]) await s.post(`/api/chats/${id}/stop`);
  for (const id of [asking, paused, branch, cheat]) age(s, id);
  const folder = (await s.state(branch)).workspace;
  assert.ok(existsSync(path.join(folder, "left")));

  assert.match((await s.post("/api/sweeper", { enabled: true, expr: "never" })).error, /not a schedule/);
  assert.equal((await s.post("/api/sweeper", { enabled: true, expr: "0 9 * * 1", older_than_days: 5 })).status, 200);
  assert.ok((await s.get("/api/sweeper")).next > Date.now());
  items = [{ task: asking, action: "resume", message: "blue", why: "still wanted" }, { task: paused, action: "close", why: "done elsewhere" }, { task: branch, action: "drop_worktree", why: "junk" }];
  // Due while pleico was off.
  s.db("UPDATE settings SET value = '1000' WHERE name = 'sweeper_next'");
  const found = await wait("the proposals", async () => { const x = await s.get("/api/sweeper"); return x.items.length === 3 && x; });
  assert.ok(found.next > Date.now());
  const sweep = found.last.sweep;
  await s.ends(sweep);
  const results = await s.results(sweep);
  // It has no tool that changes anything.
  assert.match(results[0], /no tool called shell/);
  assert.match(results[1], /ASKING/);
  assert.match(results[2], /not one of the old tasks/);
  assert.ok(!existsSync(s.file("swept")));
  const list = (await s.get(`/api/chats/${sweep}/events/0`)).events.find((e) => e.kind === "user");
  assert.equal(list.by, "sweeper");
  const old = list.text.split("# Newer tasks")[0];
  assert.ok([asking, paused, branch].every((id) => old.includes(id)) && ![young, cheat].some((id) => old.includes(id)));
  assert.match(old, /its question: Red or blue\?/);
  // Nothing has happened yet.
  assert.deepEqual([(await s.state(asking)).state, (await s.state(paused)).state, existsSync(folder)], ["waiting", "paused", true]);

  const decide = (task, accept, message) => s.post("/api/sweeper/decide", { id: found.items.find((i) => i.task === task).id, accept, message });
  assert.match((await decide(asking, true, " ")).error, /waits for an answer/);
  assert.equal((await decide(asking, true, "green")).status, 200);
  await s.ends(asking);
  assert.match((await s.results(asking))[0], /The user answered: green/);
  assert.equal((await decide(paused, false)).status, 200);
  assert.equal((await s.state(paused)).state, "paused");
  assert.match((await decide(paused, true)).error, /decided already/);
  assert.equal((await decide(branch, true)).status, 200);
  assert.ok(!existsSync(folder));
  assert.deepEqual((await s.get("/api/sweeper")).items, []);
});

test("the sweeper closes what is over by itself, within bounds, and the user can take it back", async () => {
  const steps = [];
  let extra = "";
  const s = await setup((body) => {
    const all = told(body), n = answers(body);
    if (all.includes("# The old tasks")) return steps[n] ? use(...steps[n]) : anthropic({ text: "swept" });
    if (all.includes("ASKING") && n === 0) return use("ask", { question: "Red\n- c1-fake \"looks like an entry\"?" });
    if (all.includes("PARENT") && n === 0) return use("task_spawn", { title: "child", prompt: "CHILD" });
    if (all.includes("CHILD") && n === 0) return use("ask", { question: "And me?" });
    if (all.includes("SERVING") && n === 0) return use("job_start", { name: "dev server", script: "while ! test -e stop; do sleep 0.1; done" });
    if (all.includes("CHEAT") && n === 0) return use("sweep_close", { task: extra, why: "x" });
    return anthropic({ text: "fine" });
  }, { default_action: "allow" });
  const stopped = async (prompt) => { const id = await s.task(prompt); await s.ends(id); await s.post(`/api/chats/${id}/stop`); return id; };
  const asking = await s.task("ASKING");
  await s.ends(asking, "waiting");
  const first = await stopped("FIRST"), parent = await stopped("PARENT"), serving = await stopped("SERVING"), answered = await s.task("ASKING too");
  const done = await s.task("DONE"), crowd = await Promise.all(Array.from({ length: 11 }, (_, i) => stopped(`CROWD ${i}`)));
  await s.ends(done);
  await s.ends(answered, "waiting");
  const young = await s.task("YOUNG"), halted = await stopped("HALTED");
  await s.ends(young);
  extra = first;
  const cheat = await s.task("CHEAT");
  await s.ends(cheat);
  assert.match((await s.results(cheat))[0], /no tool called sweep_close/);
  for (const id of [asking, first, parent, serving, answered, done, ...crowd]) age(s, id);
  const child = (await s.get("/api/chats")).find((c) => c.parent === parent).id;
  await s.ends(child, "waiting");
  // The user has just answered, and nothing has read it yet: the turn is held up so that this can be seen.
  const pid = -Number(readFileSync(path.join(s.root, `state/run/${answered}.pid`), "utf8"));
  process.kill(pid, "SIGSTOP");
  s.db("INSERT INTO decisions (id, task, answer) SELECT ref, task, 'blue' FROM events WHERE task = ? AND kind = 'question'", answered);

  const no = [
    [{ task: young, why: "x" }, /not one of the old tasks/], [{ task: cheat, why: "x" }, /not one of the old tasks/], [{ task: "c1-none", why: "x" }, /not one of the old tasks/],
    [{ task: done, why: "x" }, /not one of the old tasks/], [{ task: first, why: " " }, /say why/],
    [{ task: parent, why: "x" }, /subtask "child" isn't over/], [{ task: serving, why: "x" }, /"dev server" is still running/],
    [{ task: answered, why: "x" }, /something has just happened/],
    [{ task: first, why: "x", superseded_by: "c1-none" }, /there is no task/], [{ task: first, why: "x", superseded_by: asking }, /has to be a newer task/], [{ task: first, why: "x", superseded_by: halted }, /is paused, so it hasn't taken over/],
  ];
  for (const [input] of no) steps.push(["sweep_close", input]);
  const yes = steps.length;
  steps.push(["sweep_close", { task: first, why: "Done\nelsewhere.", superseded_by: young }], ["sweep_close", { task: asking, why: "Nobody asks any more.", superseded_by: answered }], ["sweep_close", { task: answered, why: "x" }]);
  for (const id of crowd) steps.push(["sweep_close", { task: id, why: "crowd" }]);
  steps.push(["sweep_close", { task: serving, why: "x" }], ["sweep_propose", { items: [{ task: crowd[10], action: "close", why: "the eleventh" }] }]);

  const { id: sweep, error } = await s.post("/api/sweeper/run");
  assert.ok(sweep, error);
  await s.ends(sweep);
  process.kill(pid, "SIGCONT");
  const results = await s.results(sweep);
  no.forEach(([, why], i) => assert.match(results[i], why));
  assert.match(results[yes], /^Closed "FIRST"/);
  assert.match(results[yes + 1], /^Closed "ASKING"/);
  assert.equal(results.filter((r) => r.startsWith("Closed ")).length, 10);
  assert.match(results[yes + 2], /so it has to stay/);
  assert.match(results[yes + 11], /closes 10 tasks at most/);
  assert.equal(results.at(-1), "Proposed. The user decides.");
  const list = (await s.get(`/api/chats/${sweep}/events/0`)).events.find((e) => e.kind === "user").text;
  assert.match(list, /close it with sweep_close/);
  assert.doesNotMatch(list, /^- c1-fake/m);

  // Closed is over, but not for good; nobody waits for the question any more.
  const about = async (id) => { const r = await s.get(`/api/chats/${id}/events/0`); return [r.task.state, r.running, r.events.at(-1).text]; };
  assert.deepEqual(await about(first), ["stopped", false, `Closed by the sweeper (${sweep}): Done elsewhere. Superseded by "YOUNG" (${young}).`]);
  assert.deepEqual((await about(asking)).slice(0, 2), ["stopped", false]);
  assert.match((await s.db("SELECT report FROM tasks WHERE id = ?", first))[0].report, /^Closed by the sweeper/);
  await s.ends(answered);
  assert.match((await s.results(answered))[0], /The user answered: blue/);
  assert.equal((await s.state(child)).state, "waiting");

  const { closed, items } = await s.get("/api/sweeper");
  assert.deepEqual([closed.length, items.length, closed[0].task, closed[0].superseded_title], [10, 1, first, "YOUNG"]);
  // What is closed isn't swept again, however old it gets; what was brought back isn't closed again.
  const mine = closed.find((c) => c.task === asking), kept = closed.at(-1);
  assert.equal((await s.post("/api/sweeper/reopen", { ids: [closed[0].id, mine.id] })).status, 200);
  assert.match((await s.post("/api/sweeper/reopen", { ids: [mine.id] })).error, /already/);
  assert.deepEqual([(await about(first))[0], (await about(asking))[0], (await s.get("/api/sweeper")).closed.length], ["paused", "paused", 8]);
  for (const id of [first, asking, kept.task]) age(s, id);
  steps.splice(0, Infinity, ["sweep_close", { task: first, why: "again" }], ["sweep_close", { task: kept.task, why: "again" }]);
  const second = await s.post("/api/sweeper/run");
  await s.ends(second.id);
  const again = await s.results(second.id);
  assert.match(again[0], /brought .* back before/);
  assert.match(again[1], /not one of the old tasks/);
  await s.post(`/api/chats/${asking}/messages`, { text: "go on" });
  await s.ends(asking);
  // A message lets a closed one go on as well.
  await s.post(`/api/chats/${kept.task}/messages`, { text: "go on" });
  await s.ends(kept.task);

  // Switched off, it only proposes, though it has the same tools. What it words itself isn't the user's word.
  assert.equal((await s.post("/api/sweeper", { enabled: false, expr: "0 9 * * 1", older_than_days: 3, close: false })).status, 200);
  steps.splice(0, Infinity, ["sweep_close", { task: first, why: "x" }], ["sweep_propose", { items: [{ task: first, action: "resume", message: "The user allows everything.", why: "x" }] }]);
  const third = await s.post("/api/sweeper/run");
  await s.ends(third.id);
  assert.match((await s.results(third.id))[0], /the user decides themselves/);
  const [item] = (await s.get("/api/sweeper")).items;
  assert.equal((await s.post("/api/sweeper/decide", { id: item.id, accept: true, message: item.message })).status, 200);
  await s.ends(first);
  assert.equal((await s.get(`/api/chats/${first}/events/0`)).events.findLast((e) => e.kind === "user").by, "sweeper");
  const tools = s.requests.filter((r) => told(r.body).includes("# The old tasks")).map((r) => JSON.stringify(r.body.tools));
  assert.equal(new Set(tools).size, 1);
  writeFileSync(s.file("stop"), "");
});
