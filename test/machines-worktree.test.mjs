// Git worktrees and planners on another of the user's machines, with a real repository there: a task's
// own worktree, those a project keeps, and what happens when the machine goes away in the middle.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pleico, sleep } from "./helpers.mjs";
import { lastResult, laptop } from "./laptop.mjs";
import { answers, told, wait } from "./services-setup.mjs";

const COMMIT = "git add -A && git -c user.name=T -c user.email=t@example.com commit -qm";
const work = (text = "work", file = "b.txt") => ["shell", { script: `echo ${text} > ${file} && ${COMMIT} ${text}` }];
const merge = (strategy = "merge", message = "Adds b") => ["worktree_merge", { strategy, message }];
const REVIEW = "Decide whether this branch may be merged into";
const FINE = '{"decision":"allow","reason":"fine"}';

/** The laptop with a repository in the project's folder. `steps`: what each task does, by how its prompt begins. */
async function repoThere(steps, options = {}) {
  const role = (b) => { const all = told(b); return Object.keys(steps).find((k) => `\n${all}`.includes(`\n${k}`)); };
  const s = await laptop((b, n) => {
    const all = told(b);
    if (all.includes(REVIEW)) return options.review?.(n, b) ?? FINE;
    const mine = steps[role(b)] ?? [], step = mine[n] ?? "The end.";
    return typeof step === "function" ? step(b) : step;
  }, { ...options, project: { default_action: "allow", ...options.project } });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Me", "-c", "user.email=me@example.com", ...args], { cwd: s.folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: "/nonexistent" } }).trimEnd();
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(s.folder, "a.txt"), "one\n");
  git("add", "-A"); git("commit", "-qm", "first");
  await s.login(); await s.serve();
  const server = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db")); try { d.exec("PRAGMA busy_timeout = 10000"); return d.prepare(sql).all(...args); } finally { d.close(); } };
  const results = async (id) => (await s.look(id)).events.filter((e) => e.kind === "tool_result").map((e) => e.text);
  /** As the page does: what a machine has to do is asked for until it is done. */
  const settled = async (r) => {
    for (let i = 0; r.call; i++) {
      if (!r.here) throw new Error(r.away);
      assert.ok(i < 400, "the machine never answered");
      await sleep(50);
      r = await s.get(`/api/machines/calls/${r.call}`);
    }
    if (r.error) throw new Error(r.error);
    return r;
  };
  const get = async (p) => settled(await s.get(p)), post = async (p, body) => settled(await s.post(p, body));
  /** The server counts the laptop as away only after a minute. */
  const away = async () => { await s.down(); server("UPDATE machines SET seen = 1"); };
  const asked = async (id, kind, nth = 1) => (await s.until(id, kind, (r) => r.task.state === "waiting" && r.events.filter((e) => e.kind === kind).length === nth)).events.findLast((e) => e.kind === kind);
  const decide = (id, e, decision, reason = "") => s.post(`/api/chats/${id}/decisions`, { id: e.id, decision, reason });
  const trees = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
  const kept = async (name) => (await s.post("/api/worktrees", { project: "p" })).worktrees.find((w) => w.name === name);
  const killTurn = (id) => process.kill(-Number(readFileSync(path.join(s.state, "run", `${id}.pid`), "utf8")), "SIGKILL");
  return { ...s, git, server, resultsOf: results, ask: { get, post }, away, asked, decide, trees, kept, killTurn };
}

describe("worktrees and planners on another machine", { concurrency: true }, () => {

test("a fork there, with the files as they were", async () => {
  const s = await repoThere({ go: [["write_file", { path: "a.txt", content: "two\n" }], (b) => (told(b).includes("forked this") ? "Forked." : ["write_file", { path: "a.txt", content: "three\n" }]), "Done."] });
  const id = await s.task("go");
  await s.ends(id);
  const r = await s.look(id), at = r.numbers[r.events.findIndex((e) => e.kind === "tool_result")];
  const { id: fork } = await s.post(`/api/chats/${id}/fork`, { at, files: "then" });
  // It waits for its files, also with a message.
  await s.post(`/api/chats/${fork}/messages`, { text: "on" });
  await s.ends(fork);
  const { task } = await s.look(fork);
  assert.match(task.branch, /^pleico\//);
  assert.ok(task.workspace.startsWith(realpathSync(path.join(s.far, "worktrees/p"))), task.workspace);
  assert.equal(readFileSync(path.join(task.workspace, "a.txt"), "utf8"), "two\n");
  assert.equal(readFileSync(path.join(s.folder, "a.txt"), "utf8"), "three\n");
  assert.match(told(s.p.requests.at(-1).body), /as they were at this point[^]*on/);
});

test("a task's own worktree there: work, review, merge", async () => {
  const s = await repoThere({ go: [["worktree_start"], ["shell", { script: "pwd" }], work(), ["worktree_status"], ["worktree_diff"], merge(), "Merged."] }, { project: { merge: "review" }, review: (n) => (n ? FINE : ["shell", { script: "pwd > ../reviewed" }]) });
  const id = await s.task("go"), r = await s.ends(id), said = await s.resultsOf(id);
  assert.match(said[0], /on the new branch pleico\/go-\w{6} from main\./);
  const tree = said[1].split("\n").find((l) => l.startsWith("/"));
  assert.ok(tree.startsWith(realpathSync(path.join(s.far, "worktrees/p"))), said[1]);
  assert.match(said[3], /1 commits ahead of main, 0 behind\.\nNothing uncommitted/);
  assert.match(said[4], /\+work/);
  assert.match(said[5], /^Merged into main as \w+\. The worktree is gone/);
  assert.deepEqual([r.task.branch, r.task.workspace], ["", s.folder]);
  assert.equal(s.git("log", "-1", "--format=%s"), "Adds b");
  assert.deepEqual(s.trees(), [s.folder]);
  assert.equal(s.git("branch", "--format=%(refname:short)"), "main");
  // The reviewer worked there, too, and saw the commits.
  assert.equal(readFileSync(path.join(path.dirname(tree), "reviewed"), "utf8"), `${tree}\n`);
  assert.match(told(s.p.requests.find((q) => told(q.body).includes(REVIEW)).body), /Commits:\n\w+ work\n/);
  // Nothing of it was done here.
  assert.ok(!existsSync(path.join(s.state, "worktrees/p")) && !existsSync(path.join(s.workspace, "b.txt")));
});

test("conflicts and a dirty base change nothing there; the page shows the change", async () => {
  const s = await repoThere({ go: [
    ["worktree_start", { branch: "mine" }], work("theirs", "a.txt"), merge("merge"), merge("squash"), merge("rebase"), merge("merge", "again"), "Giving up.", "Still giving up.",
  ] }, { project: { merge: "approve" } });
  const id = await s.task("go");
  const first = await s.asked(id, "merge_request");
  assert.match(first.input, /\+theirs/);
  assert.match((await s.ask.get(`/api/chats/${id}/diff`)).text, /-one\n\+theirs/);
  writeFileSync(path.join(s.folder, "a.txt"), "ours\n"); s.git("commit", "-qam", "ours");
  await s.decide(id, first, "allow");
  for (const nth of [2, 3]) await s.decide(id, await s.asked(id, "merge_request", nth), "allow");
  const last = await s.asked(id, "merge_request", 4);
  writeFileSync(path.join(s.folder, "a.txt"), "open\n");
  await s.decide(id, last, "allow");
  const r = await s.ends(id), said = await s.resultsOf(id);
  for (const i of [2, 3, 4]) assert.match(said[i], /conflicts in:\na\.txt\nIt was taken back/);
  assert.match(said[5], /has uncommitted changes, so nothing can be merged into main there/);
  assert.equal(s.git("log", "--format=%s"), "ours\nfirst");
  assert.equal(s.git("status", "--porcelain"), " M a.txt");
  assert.equal(r.task.branch, "mine");
  const told = r.events.filter((e) => e.by === "pleico");
  assert.equal(told.length, 1);
  assert.match(told[0].text, /1 commits on mine/);
});

test("a merge that the machine died in is made once, and answered", { skip: !existsSync("/proc/self/stat") }, async (t) => {
  await Promise.all([["merge", "post-merge"], ["squash", "post-commit"], ["rebase", "post-merge"]].map(([strategy, hook]) => t.test(strategy, async () => {
    const s = await repoThere({ go: [["worktree_start"], work("one"), work("two", "c.txt"), merge(strategy, "Adds  both\n\nand more"), "ok"] }, { project: { merge: "approve" } });
    const id = await s.task("go"), e = await s.asked(id, "merge_request");
    writeFileSync(path.join(s.folder, "aside"), "x"); s.git("add", "-A"); s.git("commit", "-qm", "aside");
    // As if the computer went down right after the commit: git's parent is the process that does the call.
    const file = path.join(s.folder, ".git/hooks", hook);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\nrm "$0"\ntouch '${s.home}/died'\nkill -9 $(cut -d' ' -f4 /proc/$PPID/stat)\n`);
    chmodSync(file, 0o755);
    await s.decide(id, e, "allow");
    await wait("the machine to die", () => existsSync(path.join(s.home, "died")));
    await s.down();
    // The turn that waited for the answer is gone as well.
    s.killTurn(id);
    await s.until(id, "another turn", (r) => r.events.some((x) => x.name === "revived"));
    await s.serve();
    const r = await s.ends(id), said = await s.resultsOf(id);
    assert.match(said[3], /^Merged into main as \w+\. The worktree is gone/);
    assert.equal(s.git("rev-parse", "--short", "HEAD"), said[3].match(/as (\w+)\./)[1]);
    assert.equal(s.git("log", "--first-parent", "--format=%s"), { merge: "Adds  both\naside\nfirst", squash: "Adds  both\naside\nfirst", rebase: "two\none\naside\nfirst" }[strategy]);
    assert.deepEqual([r.task.branch, r.task.workspace, s.trees()], ["", s.folder, [s.folder]]);
    assert.equal(s.git("status", "--porcelain"), "");
    assert.equal(r.events.filter((x) => x.kind === "merge_request").length, 1);
  })));
});

test("a merge that has begun counts, even if the task was stopped meanwhile; one that never began is taken back", async () => {
  const s = await repoThere({ go: [["worktree_start"], work(), merge(), "ok"], later: [["worktree_start"], work("x", "x.txt"), merge(), "ok"] }, { project: { merge: "approve" } });
  const id = await s.task("go"), e = await s.asked(id, "merge_request");
  // It takes long enough to go away in the middle of it.
  const hook = path.join(s.folder, ".git/hooks/pre-merge-commit");
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch '${s.home}/began'\nwhile [ ! -e '${s.home}/go' ]; do sleep 0.05; done\n`); chmodSync(hook, 0o755);
  await s.decide(id, e, "allow");
  await wait("the merge to begin", () => existsSync(path.join(s.home, "began")));
  await s.down();
  // Its answer reaches nobody.
  const config = readFileSync(s.config, "utf8");
  writeFileSync(s.config, config.replace(s.base, "http://127.0.0.1:1"));
  await s.post(`/api/chats/${id}/stop`);
  assert.notEqual((await s.look(id)).task.branch, "");
  writeFileSync(path.join(s.home, "go"), "");
  await wait("the merge to end", () => s.db("SELECT id FROM machine_calls WHERE op = 'tree_merge' AND state = 'done'").length);
  assert.notEqual((await s.look(id)).task.branch, "");
  writeFileSync(s.config, config);
  await s.serve();
  await wait("the server to hear of it", async () => (await s.look(id)).task.branch === "");
  assert.equal(s.git("log", "-1", "--format=%s"), "Adds b");
  // Stopped before the machine heard of it.
  const two = await s.task("later"), q = await s.asked(two, "merge_request");
  await s.away();
  await s.decide(two, q, "allow");
  await wait("the call", () => s.server("SELECT id FROM machine_calls WHERE task = ? AND op = 'tree_merge' AND state = 'waiting'", two).length);
  await s.post(`/api/chats/${two}/stop`);
  await s.serve();
  assert.match((await s.ask.get(`/api/chats/${two}/diff`)).text, /\+x/);
  assert.equal(s.git("log", "-1", "--format=%s"), "Adds b");
});

test("cancelled with unmerged work, and discarded, while the machine is away", async () => {
  const s = await repoThere({ go: [["worktree_start"], work(), "Not merging.", "Really."], empty: [["worktree_start"], "ok"], drop: [["worktree_start"], work(), ["worktree_drop"], ["worktree_drop", { discard: true }], "ok"] });
  const id = await s.task("go"), empty = await s.task("empty");
  await s.ends(id); await s.ends(empty);
  await s.away();
  for (const x of [id, empty]) assert.equal((await s.post(`/api/chats/${x}/cancel`)).status, 200);
  await sleep(300);
  // Nobody has said that anything is gone.
  for (const x of [id, empty]) assert.notEqual((await s.look(x)).task.branch, "");
  await assert.rejects(s.ask.get(`/api/chats/${id}/diff`), /laptop is away, so this can't be shown now/);
  assert.equal(s.trees().length, 3);
  await s.serve();
  const r = await s.until(id, "the word about its worktree", (r) => r.events.some((e) => e.text?.includes("stays: 1 commits on")));
  assert.notEqual(r.task.branch, "");
  await wait("the empty one to go", async () => (await s.look(empty)).task.branch === "");
  assert.equal(s.trees().length, 2);
  await s.away();
  await assert.rejects(s.ask.post(`/api/chats/${id}/discard`), /This is done once it is back/);
  const [a, b] = [await s.post(`/api/chats/${id}/discard`), await s.post(`/api/chats/${id}/discard`)];
  assert.equal(a.call, b.call);
  await s.serve();
  await s.until(id, "the discard", (r) => r.events.some((e) => e.text?.startsWith("You discarded the branch")) && r.task.branch === "");
  assert.deepEqual(s.trees(), [s.folder]);
  // Given up by the task itself.
  const three = await s.task("drop"), q = await s.asked(three, "approval_request");
  assert.match(q.input, /b\.txt/);
  await s.decide(three, q, "allow");
  await s.ends(three);
  const said = await s.resultsOf(three);
  assert.match(said[2], /it has work that isn't in main: 1 commits/);
  assert.match(said[3], /The worktree is gone, and you are back in/);
  assert.equal(s.git("branch", "--format=%(refname:short)"), "main");
});

test("a task that goes on while its worktree is being discarded waits for that", async () => {
  const s = await repoThere({ go: [["worktree_start"], work(), "one", "two", ["shell", { script: "pwd" }], "three"] });
  const id = await s.task("go");
  await s.ends(id);
  await s.away();
  await s.post(`/api/chats/${id}/discard`);
  await s.post(`/api/chats/${id}/messages`, { text: "go on" });
  await s.until(id, "the queue", (r) => r.task.state === "queued" && /being removed on laptop/.test(r.task.why));
  await s.serve();
  await s.until(id, "the end", (r) => r.events.some((e) => e.kind === "assistant" && e.text === "three"));
  assert.ok((await s.resultsOf(id)).at(-1).includes(`${s.folder}\n`));
});

test("the machine's limits hold for worktrees", async () => {
  const s = await repoThere({ go: [["worktree_start"], work(), merge(), "ok", "ok"], repo: [["worktree_start"], ["shell", { script: "pwd" }], "ok"] }, { project: { merge: "auto", worktrees: "repo" } });
  await s.ends(await s.task("repo"));
  assert.ok(s.trees()[1].startsWith(path.join(s.folder, ".worktrees/")));
  assert.equal(s.git("status", "--porcelain"), "");
  // The base is checked out where the machine lets nobody work.
  const outside = path.join(s.home, "elsewhere");
  s.git("checkout", "-q", "--detach"); s.git("worktree", "add", "-q", outside, "main");
  await assert.rejects(s.ask.post("/api/worktrees/add", { project: "p", name: "out", path: outside, base: "main", machine: "laptop" }), /Refused by the machine: .*elsewhere isn't a folder/);
  const there = await s.ask.post("/api/worktrees/there", { project: "p", machine: "laptop" });
  assert.deepEqual(there.adoptable, []);
  s.git("checkout", "-q", "-b", "side");
  assert.equal((await s.ask.post("/api/worktrees/add", { project: "p", name: "kept", base: "main", machine: "laptop" })).error, undefined);
  writeFileSync(path.join((await s.kept("kept")).path, "k"), "k"); execFileSync("bash", ["-c", `${COMMIT} k`], { cwd: (await s.kept("kept")).path });
  assert.match((await s.post("/api/worktrees/merge", { project: "p", name: "kept" })).waits, /laptop has to do it/);
  await wait("the refusal", async () => /the last merge failed: Refused by the machine: main is checked out in .*elsewhere/.test((await s.kept("kept")).merge));
  assert.ok(!existsSync(path.join(outside, "k")));
});

test("persistent worktrees there: made, worked in, merged, adopted, removed", async () => {
  const s = await repoThere({ one: [work("one", "one.txt"), ["shell", { script: "pwd" }], "ok"], two: [work("two", "two.txt"), "ok"] });
  await s.ask.post("/api/worktrees/add", { project: "p", name: "feature", machine: "laptop", exclusive: true });
  assert.match((await s.post("/api/worktrees/add", { project: "p", name: "feature", machine: "laptop" })).error, /already is a worktree called feature/);
  const w = await s.kept("feature");
  assert.deepEqual([w.machine, w.branch, w.base, w.standing], ["laptop", "feature", "main", ""]);
  assert.ok(w.path.startsWith(realpathSync(s.far)));
  const id = await s.task("one", { machine: "", worktree: "feature" });
  const r = await s.ends(id);
  assert.equal(r.task.workspace, w.path);
  assert.ok((await s.resultsOf(id))[1].includes(`${w.path}\n`));
  assert.match((await s.post("/api/chats", { project: "p", prompt: "x", machine: "desktop", worktree: "feature" })).error, /feature is on laptop/);
  assert.deepEqual((await s.ask.post("/api/worktrees/there", { project: "p", machine: "laptop" })).standing, ["1 commits ahead of main, 0 behind"]);
  assert.match((await s.ask.post("/api/worktrees/diff", { project: "p", name: "feature" })).text, /\+one/);
  assert.match((await pleico(s.state, ["worktree", "list", "--project", "p"], { env: { PLEICO_PORT: new URL(s.base).port } })).out, /feature {2}feature {2}1 commits ahead of main, 0 behind, on laptop, one task at a time/);
  // Git sync and services stay on the server.
  const sync = await pleico(s.state, ["sync", "run", "--project", "p", "--worktree", "feature"], { env: { PLEICO_PORT: new URL(s.base).port } });
  assert.match(sync.err, /feature is on laptop, where only tasks can work/);
  assert.match((await s.post("/api/services", { project: "p", service: { name: "web", script: "sleep 9", worktree: "feature" } })).error, /is on laptop, where only tasks can work/);
  // Merged by a process of its own, also twice as one commit.
  await s.post("/api/worktrees/merge", { project: "p", name: "feature", strategy: "squash" });
  await wait("the merge", () => existsSync(path.join(s.folder, "one.txt")));
  await wait("its note to go", async () => (await s.kept("feature")).merge === "");
  await s.ends(await s.task("two", { machine: "", worktree: "feature" }));
  // While the machine is away, the merge waits.
  await s.away();
  await s.post("/api/worktrees/merge", { project: "p", name: "feature", strategy: "squash", message: "Two at last" });
  await wait("the note", async () => /is merged once laptop is back/.test((await s.kept("feature")).merge));
  assert.match((await pleico(s.state, ["worktree", "list", "--project", "p"], { env: { PLEICO_PORT: new URL(s.base).port } })).out, /on laptop, which is away/);
  await s.serve();
  await wait("the second merge", () => existsSync(path.join(s.folder, "two.txt")));
  await wait("the merge to be over", async () => (await s.kept("feature")).merge === "");
  assert.equal(s.git("log", "--format=%s"), "Two at last\nMerge feature\nfirst");
  assert.equal((await s.post("/api/worktrees/share", { project: "p", name: "feature", exclusive: false })).status, 200);
  writeFileSync(path.join(w.path, "lost"), "x");
  await s.post("/api/worktrees/merge", { project: "p", name: "feature" });
  await wait("the refusal", async () => /failed: it has uncommitted changes:\n\?\? lost/.test((await s.kept("feature")).merge));
  await assert.rejects(s.ask.post("/api/worktrees/remove", { project: "p", name: "feature" }), /uncommitted files, which would be lost:\n\?\? lost/);
  await s.ask.post("/api/worktrees/remove", { project: "p", name: "feature", force: true });
  assert.ok(!existsSync(w.path) && !(await s.kept("feature")));
  assert.equal((await s.look(id)).task.workspace, s.folder);
  // One that git knows already, in a folder that the machine offers.
  const mine = path.join(s.folder, "mine"); s.git("worktree", "add", "-q", "-b", "mine", mine);
  const there = await s.ask.post("/api/worktrees/there", { project: "p", machine: "laptop" });
  assert.deepEqual(there.adoptable.map((a) => [a.path, a.branch]), [[mine, "mine"]]);
  const cli = await pleico(s.state, ["worktree", "adopt", "mine", mine, "--project", "p", "--machine", "laptop"], { env: { PLEICO_PORT: new URL(s.base).port } });
  assert.equal(cli.code, 0, cli.err);
  assert.deepEqual((({ adopted, branch }) => [adopted, branch])(await s.kept("mine")), [true, "mine"]);
  assert.equal((await s.post("/api/worktrees/remove", { project: "p", name: "mine" })).status, 200);
  assert.ok(existsSync(mine));
});

test("a planner there, from the plan to the merged result", async () => {
  const results = [];
  const plan = [
    ["plan_set", { outcome: "A greeting" }], ["goal_add", { title: "It greets", criteria: [{ text: "greet.txt says hello", kind: "command", command: "grep -q hello greet.txt" }, { text: "It reads well", kind: "verifier" }] }],
    ["plan_agree"], ["goal_work", { goal: "g1" }], "Waiting.",
    ["goal_check", { goal: "g1" }], ["worktree_merge", { message: "Greet" }], "All there.",
  ];
  const worker = [["shell", { script: `pwd > ../worker; echo hello > greet.txt && ${COMMIT} x` }], ["worktree_merge", { message: "Greet" }], "I did it."];
  const s = await laptop((b, n) => {
    const all = told(b);
    if (all.includes(REVIEW) || all.includes("Find out whether this is true:")) return n ? FINE : ["shell", { script: "cat greet.txt; pwd" }];
    if (all.includes("Reach this goal:")) return worker[n] ?? "Really.";
    results[n] = lastResult(b);
    return plan[n] ?? "The end.";
  }, { project: { default_action: "allow", merge: "review" } });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Me", "-c", "user.email=me@example.com", ...args], { cwd: s.folder, encoding: "utf8" }).trimEnd();
  git("init", "-q", "-b", "main"); writeFileSync(path.join(s.folder, "a.txt"), "one\n"); git("add", "-A"); git("commit", "-qm", "first");
  await s.login(); await s.serve();
  const id = await s.task("Make it greet.", { kind: "planner" });
  const q = (await s.until(id, "the question", (r) => r.task.state === "waiting")).events.findLast((e) => e.kind === "question");
  await s.post(`/api/chats/${id}/answer`, { id: q.id, text: "Start" });
  const r = await s.until(id, "the end", (r) => r.task.state === "done" && r.events.some((e) => e.kind === "assistant" && e.text === "All there."));
  assert.match(results[4], /works on g1/);
  assert.match(results[6], /^g1 is proven/);
  assert.match(results[7], /^Merged into main/);
  assert.equal(git("show", "main:greet.txt"), "hello");
  assert.deepEqual([r.task.branch, r.task.workspace], ["", s.folder]);
  // All of it was there, and nothing is left: not the checkout of the checks either.
  assert.equal(git("worktree", "list").split("\n").length, 1);
  assert.equal(git("branch", "--format=%(refname:short)"), "main");
  const seen = s.p.requests.flatMap((x) => JSON.stringify(x.body.messages)).join("\n");
  assert.ok(seen.includes(`${path.join(realpathSync(s.far), "worktrees/p", `${id}-check`)}`));
  const goals = (await s.get(`/api/chats/${id}/plan`)).goals;
  assert.deepEqual(goals.map((g) => [g.state, g.stale, g.criteria.map((c) => c.result)]), [["proven", false, ["met", "met"]]]);
});

});
