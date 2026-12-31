// Worktrees, with real git repositories: a task's own and how it gets merged, and persistent ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sdkClient } from "../claude-service/fakes.mjs";
import { cleanups, sleep, REVIEWER, fakeProvider, anthropic, verdict, isReview, start, startService } from "./helpers.mjs";

const ME = ["-c", "user.name=Me", "-c", "user.email=me@example.com"];
const git = (dir, ...args) => execFileSync("git", [...ME, ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: "/nonexistent" } }).trimEnd();
const COMMIT = "git add -A && git -c user.name=T -c user.email=t@example.com commit -qm";
const texts = (body) => body.messages.flatMap((m) => m.content).map((c) => c.text ?? c.content ?? "").join("\n");
const MERGE_REVIEW = "Decide whether this branch may be merged into";

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "first");
  return realpathSync(dir);
}

/**
 * A server with a project on a repository, in folders with spaces, and a model that follows `plan`:
 * for each task, found by how its prompt begins, what it does step by step: [tool, input] or a text.
 * A step may be a function of the conversation. `review(n, body)` answers the merge reviews.
 * `plan` may be a function of the repository's folder.
 */
async function setup(plan, { project = {}, review = () => "", change, env = {} } = {}) {
  let reviews = 0;
  const root = mkdtempSync(path.join(tmpdir(), "pleico wt "));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = makeRepo(path.join(root, "my repo"));
  if (typeof plan === "function") plan = plan(repo);
  const p = await fakeProvider((body) => {
    if (isReview(body)) return verdict("allow");
    const all = texts(body);
    if (all.includes(MERGE_REVIEW)) { const r = review(++reviews, body); return typeof r === "string" ? anthropic({ text: r }) : r; }
    const n = body.messages.filter((m) => m.role === "assistant").length;
    const steps = plan[Object.keys(plan).find((k) => `\n${all}`.includes(`\n${k}`))] ?? [];
    let step = steps[n] ?? "The end.";
    if (typeof step === "function") step = step(all, body);
    return typeof step === "string" ? anthropic({ text: step }) : anthropic({ tool: { id: `t${n}`, name: step[0], input: step[1] ?? {} } });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url, PLEICO_DATA: path.join(root, "the state"), ...env }, change);
  const save = async (more) => { const r = await s.post("/api/projects", { id: "p", folder: repo, default_action: "allow", ...project, ...more }); assert.equal(r.status, 200, r.error); };
  await save({});
  const add = async (prompt, more = {}) => { const r = await s.post("/api/chats", { project: "p", prompt, ...more }); assert.equal(r.status, 201, r.error); return r.id; };
  const look = async (id) => { const r = await s.get(`/api/chats/${id}/events/0`); return { ...r.task, events: r.events, results: r.events.filter((e) => e.kind === "tool_result") }; };
  const wait = async (id, what, ok) => {
    for (let i = 0; i < 300; i++) { const r = await look(id); if (ok(r)) return r; await sleep(50); }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify([await look(id), await chats()], null, 1)}`);
  };
  const ended = (id, state = "done") => wait(id, state, (r) => r.state === state);
  const asked = async (id, kind = "merge_request", nth = 1) => (await wait(id, kind, (r) => r.state === "waiting" && r.events.filter((e) => e.kind === kind).length === nth)).events.findLast((e) => e.kind === kind);
  const decide = (id, e, decision, reason = "") => s.post(`/api/chats/${id}/decisions`, { id: e.id, decision, reason });
  const trees = () => git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
  const chats = () => s.get("/api/chats");
  return { ...s, p, root, repo, save, add, look, wait, ended, asked, decide, trees, chats, state: path.join(root, "the state") };
}

const work = (text = "work", file = "b.txt") => ["shell", { script: `echo ${text} > ${file} && ${COMMIT} ${text}` }];
const merge = (strategy = "merge", message = "Adds b") => ["worktree_merge", { strategy, message }];


test("a task's own worktree", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("merged by itself, with each strategy, into a base that moved on", async () => {
      const aside = (repo, name) => ["shell", { script: `cd '${repo}' && echo x > aside-${name} && ${COMMIT} aside` }];
      const steps = (repo, name) => [["worktree_start"], work(name, `${name}.txt`), work("two", `${name}-2.txt`), ["worktree_status"], aside(repo, name), merge(name, `Adds ${name}`)];
      const w = await setup((repo) => ({ "merge please": steps(repo, "merge"), "squash please": steps(repo, "squash"), "rebase please": steps(repo, "rebase") }), { project: { merge: "auto" } });
      const parents = { merge: 2, squash: 1, rebase: 1 }, log = { merge: "Adds merge\naside", squash: "Adds squash\naside", rebase: "two\nrebase\naside" };
      for (const strategy of ["merge", "squash", "rebase"]) {
        const before = git(w.repo, "rev-parse", "HEAD");
        const r = await w.ended(await w.add(`${strategy} please`));
        assert.match(r.results[0].text, /on the new branch pleico\/\w+-please-\w{6} from main/);
        assert.match(r.results[3].text, /2 commits ahead of main, 0 behind\.\nNothing uncommitted/);
        assert.match(r.results.at(-1).text, /^Merged into main as \w+\. The worktree is gone/);
        assert.deepEqual([r.branch, r.workspace], ["", w.repo]);
        assert.ok(existsSync(path.join(w.repo, `${strategy}-2.txt`)));
        assert.equal(git(w.repo, "status", "--porcelain"), "");
        assert.deepEqual(w.trees(), [w.repo]);
        assert.equal(git(w.repo, "branch", "--format=%(refname:short)"), "main");
        assert.equal(git(w.repo, "log", "-1", "--format=%P").split(" ").length, parents[strategy]);
        assert.equal(git(w.repo, "log", "--first-parent", "--format=%s", `${before}..`), log[strategy]);
        // git has no name to commit with here, so pleico uses its own.
        assert.equal(git(w.repo, "log", "-1", "--format=%cn"), "pleico");
        assert.ok(!r.events.some((e) => e.by === "pleico"));
      }
    }),

    t.test("conflicts are named and taken back; a dirty base and a failing hook change nothing", async () => {
      const w = await setup((repo) => ({ go: [
        ["worktree_start", { branch: "mine" }], work("theirs", "a.txt"),
        ["shell", { script: `cd '${repo}' && echo ours > a.txt && ${COMMIT} ours` }],
        merge("merge"), merge("squash"), merge("rebase"),
        ["shell", { script: `git -C '${repo}' reset -q --hard HEAD~1 && echo open > '${repo}/a.txt'` }], merge(),
        ["shell", { script: `cd '${repo}' && git checkout -q a.txt && printf '#!/bin/sh\necho hook says no; exit 1\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit && cp .git/hooks/pre-commit .git/hooks/pre-merge-commit` }],
        merge("squash"), merge("merge"),
        "Giving up.", "Still giving up.",
      ] }), { project: { merge: "auto" } });
      const id = await w.add("go");
      const r = await w.ended(id);
      const said = r.results.map((e) => e.text);
      for (const i of [3, 4, 5]) assert.match(said[i], /conflicts in:\na\.txt\nIt was taken back/, said[i]);
      assert.match(said[7], /my repo has uncommitted changes/);
      for (const i of [9, 10]) assert.match(said[i], /failed: [^]*hook says no/, said[i]);
      assert.equal(git(w.repo, "status", "--porcelain"), "");
      assert.equal(git(w.repo, "log", "--format=%s"), "first");
      assert.equal(git(r.workspace, "status"), "On branch mine\nnothing to commit, working tree clean");
      // Told once that work is left, and the second time its word is taken for it.
      const told = r.events.filter((e) => e.by === "pleico");
      assert.equal(told.length, 1);
      assert.match(told[0].text, /isn't merged: 1 commits on mine\nCommit/);
      assert.equal(r.events.at(-1).text, "Still giving up.");
      // The same state again in a later turn: nothing new to say. Another state: once more.
      await w.post(`/api/chats/${id}/messages`, { text: "and?" });
      await w.wait(id, "the next end", (x) => x.state === "done" && x.events.at(-1).text === "The end.");
      assert.equal((await w.look(id)).events.filter((e) => e.by === "pleico").length, 1);
      writeFileSync(path.join(r.workspace, "new file"), "x");
      await w.post(`/api/chats/${id}/messages`, { text: "and now?" });
      const again = await w.wait(id, "the reminder", (x) => x.state === "done" && x.events.filter((e) => e.by === "pleico").length === 2);
      assert.match(again.events.findLast((e) => e.by === "pleico").text, /uncommitted:\n\?\? "new file"/);
    }),

    t.test("from another branch than the one that is checked out, but not out of somebody's worktree", async () => {
      const w = await setup({
        "go ": [["worktree_start", { base: "nope" }], ["worktree_start", { base: "-x" }], ["worktree_start", { base: "release" }], ["shell", { script: "ls" }], work(), merge(), "ok"],
        kept: [["worktree_start", { base: "main" }], ["worktree_start", { base: "keep" }], "ok", "ok"],
        parent: [["worktree_start"], ["task_spawn", { title: "kid", prompt: "kid" }], (all) => ["task_wait", { task: /Started subtask (c\S+)\./.exec(all)[1] }], "ok", "ok"],
        kid: [["worktree_start", { base: "main" }], "ok"],
      }, { project: { merge: "auto" } });
      git(w.repo, "branch", "release"); writeFileSync(path.join(w.repo, "main-only"), ""); git(w.repo, "add", "-A"); git(w.repo, "commit", "-qm", "on main");
      const r = await w.ended(await w.add("go "));
      assert.match(r.results[0].text, /there is no branch nope to start from/);
      assert.match(r.results[1].text, /not a usable branch name/);
      assert.match(r.results[2].text, /on the new branch \S+ from release\./);
      assert.doesNotMatch(r.results[3].text, /main-only/);
      assert.match(r.results[5].text, /^Merged into release as/);
      assert.equal(git(w.repo, "log", "-1", "--format=%s", "release"), "Adds b");
      assert.ok(!existsSync(path.join(w.repo, "b.txt")));
      assert.equal((await w.post("/api/worktrees/add", { project: "p", name: "keep" })).status, 200);
      const kept = await w.ended(await w.add("kept", { worktree: "keep" }));
      assert.match(kept.results[0].text, /only start from that and go back into it/);
      assert.match(kept.results[1].text, /from keep\./);
      await w.ended(await w.add("parent"));
      const kid = await w.ended((await w.chats()).find((c) => c.title === "kid").id);
      assert.match(kid.results[0].text, /you work in a worktree on pleico\/parent/);
    }),

    t.test("commands get the dev shell of the worktree, whose branch may have changed it", async () => {
      const bin = mkdtempSync(path.join(tmpdir(), "pleico-nix-"));
      cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
      // Stands in for nix: says whose shell it was asked for, and runs the command.
      writeFileSync(path.join(bin, "nix"), '#!/bin/sh\nwhile [ "$1" != develop ]; do shift; done\necho "SHELL $2"\nwhile [ "$1" != --command ]; do shift; done\nshift\nexec "$@"\n'); chmodSync(path.join(bin, "nix"), 0o755);
      const w = await setup((repo) => ({
        go: [["shell", { script: "echo here" }], ["worktree_start"], ["shell", { script: "pwd", cwd: "sub" }], ["shell", { script: "git rm -q flake.nix" }], ["shell", { script: "true" }], ["shell", { script: "true", cwd: path.join(repo, "..", "other") }], ["shell", { script: "true", devshell: false }], "ok", "ok"],
      }), { env: { PATH: `${bin}:${process.env.PATH}` }, project: { devshell: "auto" } });
      for (const d of [path.join(w.repo, "sub"), path.join(w.root, "other")]) { mkdirSync(d); writeFileSync(path.join(d, "f"), ""); }
      writeFileSync(path.join(w.repo, "flake.nix"), "{}"); git(w.repo, "add", "-A"); git(w.repo, "commit", "-qm", "flake");
      git(path.join(w.root, "other"), "init", "-q"); writeFileSync(path.join(w.root, "other/flake.nix"), "{}");
      const r = await w.ended(await w.add("go")), shell = r.results.filter((e) => e.name === "shell").map((e) => /^SHELL (.*)/.exec(e.text)?.[1]);
      assert.deepEqual(shell, [w.repo, r.workspace, r.workspace, w.repo, w.repo, undefined]);
    }),

    t.test("a base that is checked out nowhere, and leftovers of a killed merge", async () => {
      const w = await setup((repo) => ({ go: [["worktree_start"], work(), ["shell", { script: `git -C '${repo}' checkout -q --detach` }], merge("merge"), "ok"], again: [["worktree_start"], work("s", "s.txt"), ["shell", { script: `git -C '${repo}' checkout -q --detach` }], merge("squash"), "ok"] }), { project: { merge: "auto" } });
      const left = path.join(realpathSync(w.state), "run/merge-old");
      git(w.repo, "worktree", "add", "-q", "--detach", left);
      const r = await w.ended(await w.add("go"));
      assert.match(r.results.at(-1).text, /^Merged into main/);
      assert.equal(git(w.repo, "show", "main:b.txt"), "work");
      // What the user looks at didn't change, and nothing temporary is left.
      assert.ok(!existsSync(path.join(w.repo, "b.txt")) && !existsSync(left));
      assert.deepEqual(w.trees(), [w.repo]);
      git(w.repo, "checkout", "-q", "main");
      await w.ended(await w.add("again"));
      assert.equal(git(w.repo, "show", "main:s.txt"), "s");
    }),

    t.test("approve: the user sends it back with a reason, sees the change, and merges", async () => {
      const w = await setup({ go: [["worktree_start"], work(), merge("merge", "Adds a file"), (all) => (all.includes("name it c") ? work("c", "c.txt") : "lost"), merge(), merge(), "ok"] }, { project: { merge: "approve" } });
      const id = await w.add("go");
      const first = await w.asked(id);
      assert.equal(first.text, "Adds a file");
      assert.match(first.name, /^pleico\/go-\w+ into main$/);
      assert.match(first.input, /\+\+\+ b\/b\.txt\n@@[^]*\n\+work/);
      assert.match((await w.get(`/api/chats/${id}/diff`)).text, /\+work/);
      await w.decide(id, first, "deny", "name it c");
      const second = await w.asked(id, "merge_request", 2);
      assert.equal((await w.look(id)).results[2].text, "The user sent it back: name it c");
      // The branch moves while the user reads: what they saw is not what would be merged.
      const { workspace } = await w.look(id);
      writeFileSync(path.join(workspace, "sneaky"), "x");
      git(workspace, "add", "-A"); git(workspace, "commit", "-qm", "sneaky");
      await w.decide(id, second, "allow");
      const third = await w.asked(id, "merge_request", 3);
      assert.match((await w.look(id)).results.at(-1).text, /branch changed while the merge was being decided/);
      assert.equal(git(w.repo, "log", "--format=%s"), "first");
      assert.match(third.input, /sneaky/);
      await w.decide(id, third, "allow");
      const r = await w.ended(id);
      assert.ok(existsSync(path.join(w.repo, "sneaky")));
      assert.deepEqual(r.events.filter((e) => e.kind === "approval").map((e) => e.text), ["You sent it back: name it c", "You: merge", "You: merge"]);
      // Nobody waits any more, so a late click doesn't pretend to do something.
      assert.match((await w.decide(id, third, "deny")).error, /isn't waiting/);
      assert.match((await w.get(`/api/chats/${id}/diff`)).error, /no worktree/);
    }),

    t.test("review: denied with a reason, allowed, or unclear, with room for one task only", async () => {
      const answers = ['Look at b.\n{"decision":"deny","reason":"a test is missing"}', 'Good.\n```json\n{"decision":"allow","reason":"fine now"}\n```', "I can't say."];
      const w = await setup({
        first: [["worktree_start"], work(), merge("merge", "Adds b"), (all) => (all.includes("a test is missing") ? work("test", "b.test") : "lost"), merge("merge", "With a test"), "ok"],
        other: [["worktree_start"], work("o", "o.txt"), merge(), "ok"],
      }, { review: (n, body) => (body.messages.at(-1).content.at(-1).type === "tool_result" || n !== 1 ? answers.shift() : anthropic({ tool: { name: "shell", input: { script: "git diff main...HEAD" } } })), change: (c) => { c.max_tasks = 1; } });
      const id = await w.add("first WISH");
      const r = await w.ended(id);
      assert.match(r.results[2].text, /^The reviewer sent it back: a test is missing/);
      assert.match(r.results[4].text, /^Merged into main/);
      assert.deepEqual(r.events.filter((e) => e.kind === "approval").map((e) => e.text), ["Reviewer: send it back. a test is missing", "Reviewer: merge. fine now"]);
      // Its verdict came as the result, not as a message as well.
      assert.deepEqual([r.events.filter((e) => e.kind === "user").length, r.messages.length], [1, 0]);
      const asks = w.p.requests.filter((q) => texts(q.body).includes(MERGE_REVIEW));
      assert.match(texts(asks[0].body), /What the user asked for:\n- first WISH[^]*The merge message:\nAdds b[^]*Commits:\n\w+ work/);
      assert.ok(asks[0].body.tools.every((x) => !/^(write|edit|worktree|task_spawn)/.test(x.name)));
      // The reviewer worked in the task's worktree and saw the change there.
      assert.match(texts(asks[1].body), /\+work/);
      const kids = (await w.chats()).filter((c) => c.parent === id);
      assert.deepEqual(kids.map((c) => [c.title, c.kind, c.state, c.workspace]), Array(2).fill(["Review: first WISH", "review", "done", w.repo]));
      const other = await w.add("other");
      const e = await w.asked(other);
      assert.match((await w.look(other)).events.findLast((x) => x.kind === "approval").text, /you decide\. The review ended without a clear decision/);
      await w.decide(other, e, "allow");
      await w.ended(other);
      assert.ok(existsSync(path.join(w.repo, "o.txt")));
    }),

    t.test("a review that can't start or fails leaves it to the user", async () => {
      const w = await setup({ go: [["worktree_start"], work(), merge(), merge(), "ok"] }, { review: () => ({ status: 400, error: { error: { message: "no credit" } } }), change: (c) => { c.kinds = c.kinds.filter((k) => k.name !== "review"); } });
      const id = await w.add("go");
      const e = await w.asked(id);
      assert.match((await w.look(id)).events.at(-2).text, /you decide\. The review did not finish/);
      // The day's budget runs out: a review would wait until tomorrow.
      await w.configure((c, p) => { p("anthropic").price_input = 1000000; });
      await w.decide(id, e, "deny");
      await w.wait(id, "a cost", (r) => r.events.some((x) => x.cost > 0));
      await w.save({ daily_cost: 1 });
      const second = await w.asked(id, "merge_request", 2);
      assert.match((await w.look(id)).events.at(-2).text, /could not start: the project's budget for today is used up/);
      await w.decide(id, second, "allow");
      await w.ended(id);
      assert.ok(existsSync(path.join(w.repo, "b.txt")));
    }),

    t.test("Stop, a death and a pause while a merge waits; the next turn asks again", async () => {
      let slow = true;
      const w = await setup({ go: [["worktree_start"], work(), merge(), merge(), merge(), "ok"] }, { review: () => (slow ? anthropic({ tool: { name: "shell", input: { script: "sleep 30" } } }) : "?") });
      const id = await w.add("go");
      const kid = async (state) => { for (let i = 0; i < 200; i++) { const k = (await w.chats()).find((c) => c.parent === id && c.state === state); if (k) return k; await sleep(50); } assert.fail(`no review is ${state}`); };
      const first = await kid("running");
      await w.post(`/api/chats/${id}/stop`);
      // Nobody needs the review any more, and nobody is told about it.
      const stopped = await w.ended(id, "paused");
      assert.equal((await w.chats()).find((c) => c.id === first.id).state, "cancelled");
      assert.deepEqual(stopped.messages, []);
      assert.match(stopped.results.at(-1).text, /Interrupted/);
      assert.match(stopped.branch, /^pleico\//);
      slow = false;
      await w.post(`/api/chats/${id}/retry`);
      const e = await w.asked(id);
      process.kill(-Number(readFileSync(path.join(w.state, "run", `${id}.pid`), "utf8")), "SIGKILL");
      // Another turn takes over and asks for the merge again, as nothing of it had begun.
      const again = await w.asked(id, "merge_request", 2);
      assert.notEqual(again.id, e.id);
      assert.equal(git(w.repo, "log", "--format=%s"), "first");
      await w.post(`/api/chats/${id}/pause`);
      await w.decide(id, again, "allow");
      const r = await w.ended(id, "paused");
      assert.match(r.results.at(-1).text, /^Merged into main/);
    }),

    t.test("drop: without work at once, with work only if the user agrees", async () => {
      const w = await setup({ go: [["worktree_start"], ["worktree_drop"], ["worktree_start"], work(), ["worktree_drop"], ["worktree_drop", { discard: true }], ["worktree_drop", { discard: true }], ["worktree_drop"], "ok"] });
      const id = await w.add("go");
      const first = await w.asked(id, "approval_request");
      const { results } = await w.look(id);
      assert.match(results[1].text, /^The worktree is gone/);
      assert.match(results[4].text, /1 commits[^]*drop it with discard/);
      assert.match(first.text, /throws away 1 commits/);
      assert.match(first.input, /b\.txt/);
      // A rule can't agree for the user, now or later.
      assert.match((await w.decide(id, first, "always")).error, /allow it once/);
      await w.decide(id, first, "deny", "I need it");
      const second = await w.asked(id, "approval_request", 2);
      assert.equal((await w.look(id)).results[5].text, "The user wants to keep it. I need it");
      assert.equal(w.trees().length, 2);
      await w.decide(id, second, "allow");
      const r = await w.ended(id);
      assert.match(r.results[6].text, /^The worktree is gone/);
      assert.match(r.results[7].text, /no worktree of your own/);
      assert.deepEqual(w.trees(), [w.repo]);
      assert.equal(git(w.repo, "branch", "--format=%(refname:short)"), "main");
    }),

    t.test("subtasks work in their parent's worktree, and one with its own comes back there first", async () => {
      const spawn = (prompt) => ["task_spawn", { title: prompt, prompt }];
      const waitFor = (all) => ["task_wait", { task: [...all.matchAll(/Started subtask (\S+)\. /g)].at(-1)[1] }];
      const w = await setup({
        SUB1: [["shell", { script: `until [ -e "$(git rev-parse --git-dir)/released" ]; do sleep 0.1; done; pwd; echo s > sub.txt` }], "sub one"],
        SUB2: [["worktree_start"], work("n", "nested.txt"), merge(), "sub two"],
        go: [["worktree_start"], work(), spawn("SUB1"), merge(), ["shell", { script: 'touch "$(git rev-parse --git-dir)/released"' }], waitFor, ["shell", { script: `${COMMIT} sub` }], spawn("SUB2"), waitFor, merge(), "ok"],
      }, { project: { merge: "auto", worktrees: "repo" } });
      const id = await w.add("go");
      const r = await w.ended(id);
      assert.match(r.results[3].text, /task "SUB1" \(\S+\) is still at work in this worktree/);
      const kids = (await w.chats()).filter((c) => c.parent === id).reverse();
      const one = await w.look(kids[0].id), two = await w.look(kids[1].id);
      assert.match(one.results[0].text, new RegExp(`my repo/\\.worktrees/${id}\n`));
      // Beside its parent's, not in it, where removing that would take it along.
      assert.match(two.results[0].text, new RegExp(`my repo/\\.worktrees/${kids[1].id} now`));
      assert.match(two.results[2].text, /^Merged into pleico\/go-\w+ as/);
      assert.match(r.results.at(-1).text, /^Merged into main/);
      assert.ok(["b.txt", "sub.txt", "nested.txt"].every((f) => existsSync(path.join(w.repo, f))));
      // They can go on where their folder went.
      assert.deepEqual([one.workspace, two.workspace], [w.repo, w.repo]);
    }),

    t.test("in the repo, worktrees stay out of git's sight; a project may be a folder in it", async () => {
      const w = await setup({ go: [["worktree_start"], ["shell", { script: `pwd && ${COMMIT} none --allow-empty && echo x > inner.txt` }], ["worktree_diff"], "ok", "ok"] });
      mkdirSync(path.join(w.repo, "sub/dir"), { recursive: true });
      writeFileSync(path.join(w.repo, "sub/dir/x"), "x");
      git(w.repo, "add", "-A"); git(w.repo, "commit", "-qm", "sub");
      await w.save({ id: "sub", folder: path.join(w.repo, "sub/dir"), worktrees: "repo" });
      for (let i = 0; i < 2; i++) {
        const id = await w.add("go", { project: "sub" });
        const r = await w.ended(id);
        assert.match(r.results[1].text, new RegExp(`my repo/\\.worktrees/${id}/sub/dir\n`));
        assert.match(r.results[2].text, /New files that aren't added yet:\nsub\/dir\/inner\.txt/);
        assert.equal(git(w.repo, "status", "--porcelain"), "");
      }
      assert.equal(readFileSync(path.join(w.repo, ".git/info/exclude"), "utf8").split("/.worktrees/").length, 2);
    }),

    t.test("cancelling keeps work and says where; it can be discarded; a clone starts at home", async () => {
      const w = await setup({ clean: [["worktree_start"], ["ask", { question: "?" }]], dirty: [["worktree_start"], work(), ["ask", { question: "?" }]] });
      const clean = await w.add("clean");
      await w.asked(clean, "question");
      await w.post(`/api/chats/${clean}/cancel`);
      assert.equal((await w.look(clean)).branch, "");
      assert.deepEqual(w.trees(), [w.repo]);
      const dirty = await w.add("dirty");
      await w.asked(dirty, "question");
      assert.match((await w.post(`/api/chats/${dirty}/discard`)).error, /still at work/);
      await w.post(`/api/chats/${dirty}/cancel`);
      const r = await w.look(dirty);
      assert.match(r.events.at(-1).text, /worktree .* stays: 1 commits on pleico\/dirty-\w+ aren't in main/);
      // Bytes that aren't UTF-8, and more than fits.
      writeFileSync(path.join(r.workspace, "a.txt"), Buffer.concat([Buffer.from([0xe4, 10]), Buffer.from("long line\n".repeat(200000))]));
      const { text } = await w.get(`/api/chats/${dirty}/diff`);
      assert.match(text, /-one\n\+\ufffd\n\+long line/);
      assert.match(text, /bytes left out[^]*\+work/);
      const copy = await w.post(`/api/chats/${dirty}/clone`);
      await w.asked(copy.id, "question");
      assert.match((await w.look(copy.id)).results[0].text, /from main\./);
      assert.equal((await w.post(`/api/chats/${dirty}/discard`)).status, 200);
      assert.ok(!existsSync(r.workspace) && w.trees().length === 2);
    }),

    t.test("calls that name the task's own worktree are ordinary; the state folder still isn't", async () => {
      const w = await setup({ go: [["worktree_start"], (all) => ["shell", { script: `cd '${/You work in (.*) now/.exec(all)[1]}' && ls` }], ["shell", { script: "ls ../../../run # ../../../pleico.db" }], ["shell", { script: "ls ../../../run # ../../../pleico.db" }], "ok"] });
      const id = await w.add("go");
      const e = await w.asked(id, "approval_request");
      assert.match(e.input, /pleico\.db/);
      assert.match((await w.look(id)).results[1].text, /a\.txt/);
      assert.match((await w.look(id)).results[2].text, /^Not run\. .*history_read/);
      await w.decide(id, e, "deny");
      await w.ended(id);
    }),

    t.test("a Claude subscription moves along, and its session is found again", async () => {
      const seen = [];
      const query = async function* ({ prompt, options }) {
        seen.push({ prompt, cwd: options.cwd, resume: options.resume });
        // Like Claude Code: a session is only known in the folder it was started in.
        assert.ok(!options.resume || options.resume === `s:${options.cwd}`);
        yield { type: "system", subtype: "init", session_id: options.resume ?? `s:${options.cwd}` };
        let text = "plain";
        if (options.systemPrompt.startsWith(REVIEWER)) text = '{"decision":"allow","reason":"ok"}';
        else if (prompt.includes("go now") || prompt.includes("finish")) {
          const client = await sdkClient(options);
          text = "";
          const calls = prompt.includes("go now") ? [["worktree_start", {}], ["shell", { script: `pwd; echo x > c.txt; ${COMMIT} c` }]] : [merge()];
          for (const [name, args] of calls) text += (await client.callTool({ name, arguments: args })).content[0].text;
        }
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
        yield { type: "result", subtype: "success", result: text };
      };
      const service = await startService(query);
      const w = await setup({}, { env: service, change: (c) => { c.default_profile = "claude"; }, project: { merge: "auto" } });
      const id = await w.add("go now");
      const r = await w.ended(id);
      assert.match(r.results[1].text, new RegExp(`worktrees/p/${id}\n`));
      assert.equal(r.events.filter((e) => e.by === "pleico").length, 1);
      await w.post(`/api/chats/${id}/messages`, { text: "finish" });
      const done = await w.wait(id, "the merge", (x) => x.state === "done" && x.results.length === 3);
      assert.match(done.results[2].text, /^Merged into main/);
      await w.post(`/api/chats/${id}/messages`, { text: "thanks" });
      await w.wait(id, "the last word", (x) => x.state === "done" && x.events.at(-1).text === "plain" && seen.at(-1).prompt.includes("thanks"));
      assert.deepEqual([...new Set(seen.map((x) => x.cwd))], [w.repo]);
      assert.ok(seen.slice(1).every((x) => x.resume));
    }),
  ]);
});

test("a project's persistent worktrees", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("made, worked in, merged with each strategy, and removed", async () => {
      const w = await setup({ direct: [work("d", "d.txt"), "ok"], own: [["worktree_start"], work("o", "o.txt"), merge(), "ok"], idle: ["ok"] }, { project: { merge: "auto", worktrees: "repo" } });
      const act = (what, more) => w.post(`/api/worktrees/${what}`, { project: "p", name: "next", ...more });
      const list = async () => w.post("/api/worktrees", { project: "p" });
      for (const [more, why] of [[{ name: "No" }, /lowercase/], [{ base: "nope" }, /no branch nope/], [{ branch: "main" }, /another branch than main/], [{ branch: "-x" }, /not a usable/], [{ path: "/no/such" }, /no folder/], [{ path: w.repo }, /git knows no worktree/]]) assert.match((await act("add", more)).error, why);
      assert.equal((await act("add", { branch: "feature/next" })).status, 200);
      assert.match((await act("add")).error, /already is a worktree called next/);
      const [tree] = (await list()).worktrees;
      assert.deepEqual([tree.branch, tree.base, tree.path, tree.standing], ["feature/next", "main", path.join(w.repo, ".worktrees/persistent-next"), "0 commits ahead of main, 0 behind"]);
      assert.equal(git(w.repo, "status", "--porcelain"), "");
      assert.match((await act("merge")).error, /nothing to merge/);
      assert.match((await w.post("/api/chats", { project: "p", worktree: "gone", prompt: "x" })).error, /no worktree called gone/);

      const direct = await w.ended(await w.add("direct", { worktree: "next" }));
      assert.deepEqual([direct.workspace, direct.branch], [tree.path, ""]);
      // Its own worktree starts from there, and goes back there.
      const own = await w.ended(await w.add("own", { worktree: "next" }));
      assert.match(own.results.at(-1).text, /^Merged into feature\/next as/);
      assert.equal(own.workspace, tree.path);
      assert.ok(!existsSync(path.join(w.repo, "o.txt")));
      assert.match((await act("diff")).text, /\+d\n[^]*\+o/);
      writeFileSync(path.join(tree.path, "loose"), "x");
      assert.match((await act("merge")).error, /uncommitted changes:\n\?\? loose/);
      assert.match((await act("remove")).error, /would be lost:\n\?\? loose/);
      rmSync(path.join(tree.path, "loose"));
      assert.ok((await act("merge", { strategy: "squash" })).commit);
      assert.ok(existsSync(path.join(w.repo, "o.txt")));
      // More work after a squash merges without conflicts.
      writeFileSync(path.join(tree.path, "d.txt"), "d2\n"); git(tree.path, "commit", "-qam", "d2");
      assert.ok((await act("merge")).commit);
      assert.equal(readFileSync(path.join(w.repo, "d.txt"), "utf8"), "d2\n");
      writeFileSync(path.join(tree.path, "e.txt"), "e\n"); git(tree.path, "add", "-A"); git(tree.path, "commit", "-qm", "e");
      const rebased = await act("merge", { strategy: "rebase" });
      assert.ok(rebased.commit, rebased.error);
      assert.ok(existsSync(path.join(w.repo, "e.txt")));
      writeFileSync(path.join(tree.path, "loose"), "x");
      assert.equal((await act("remove", { force: true })).status, 200);
      assert.ok(!existsSync(tree.path));
      assert.match(git(w.repo, "branch", "--format=%(refname:short)"), /feature\/next/);
      assert.deepEqual((await list()).worktrees, []);
      // Its tasks go on in the project's folder.
      assert.equal((await w.chats()).find((c) => c.title === "direct").workspace, w.repo);
    }),

    t.test("adopted: only what git knows and no task has; removing forgets it", async () => {
      const w = await setup({ own: [["worktree_start"], work(), "ok", "ok"] });
      const mine = path.join(w.root, "by hand");
      git(w.repo, "worktree", "add", "-q", "-b", "hand", mine);
      const own = await w.ended(await w.add("own"));
      const act = (what, more) => w.post(`/api/worktrees/${what}`, { project: "p", name: "hand", ...more });
      assert.deepEqual((await w.post("/api/worktrees", { project: "p" })).adoptable, [{ path: realpathSync(mine), branch: "hand" }]);
      assert.match((await act("add", { path: own.workspace })).error, /not in use/);
      assert.equal((await act("add", { path: mine })).status, 200);
      const r = await w.post("/api/worktrees", { project: "p" });
      assert.deepEqual([r.worktrees[0].branch, r.worktrees[0].adopted, r.adoptable], ["hand", true, []]);
      assert.equal((await act("remove")).status, 200);
      assert.ok(existsSync(mine));
      // A project outside of git says so instead of an empty offer.
      mkdirSync(path.join(w.root, "plain"));
      await w.save({ id: "plain", folder: path.join(w.root, "plain") });
      assert.match((await w.post("/api/worktrees", { project: "plain" })).problem, /not in a git repository/);
    }),

    t.test("a task puts a subtask into one of its own project, which waits if somebody works alone there", async () => {
      const spawn = (more) => ["task_spawn", { title: "kid", prompt: "kid", ...more }], waits = (all) => ["task_wait", { task: /Started subtask (c\S+)\./.exec(all)[1], timeout_s: 1 }];
      const w = await setup({
        boss: [spawn({ worktree: "none" }), spawn({ worktree: "solo", project: "q" }), spawn({ worktree: "solo" }), waits, ["ask", { question: "Go on?" }], "ok"],
        inside: [spawn({ worktree: "solo" }), (all) => ["task_wait", { task: /Started subtask (c\S+)\./.exec(all)[1], timeout_s: 30 }], "ok"],
        kid: [["shell", { script: "pwd" }], "kid is done"], slow: [["ask", { question: "Ready?" }], "ok"], after: ["ok"],
      });
      await w.save({ id: "q", folder: w.root });
      assert.equal((await w.post("/api/worktrees/add", { project: "p", name: "solo", exclusive: true })).status, 200);
      const [{ path: dir }] = (await w.post("/api/worktrees", { project: "p" })).worktrees;
      const slow = await w.add("slow", { worktree: "solo" }), e = await w.asked(slow, "question");
      const boss = await w.add("boss");
      const other = await w.asked(boss, "approval_request");
      assert.match(other.text, /another project, q/);
      await w.decide(boss, other, "allow");
      const q = await w.asked(boss, "question"), said = (await w.look(boss)).results.map((x) => x.text);
      assert.match(said[0], /no worktree called none; there are solo/);
      assert.match(said[1], /only get a persistent worktree of your own project/);
      assert.match(said[3], /Still at work after 1 seconds: \S+ {2}queued \(another task works alone in the worktree solo\)/);
      const kid = (await w.chats()).find((c) => c.title === "kid").id;
      assert.equal((await w.look(kid)).state, "queued");
      await w.post(`/api/chats/${slow}/answer`, { id: e.id, text: "yes" });
      const done = await w.ended(kid);
      assert.equal(done.workspace, dir);
      assert.match(done.results[0].text, new RegExp(`^${dir}\n`));
      await w.post(`/api/chats/${boss}/answer`, { id: q.id, text: "yes" });
      await w.ended(boss);
      // One that works alone there itself has its subtasks beside it, and doesn't wait for itself.
      const inside = await w.ended(await w.add("inside", { worktree: "solo" }));
      assert.match(inside.results[1].text, /kid is done/);
    }),

    t.test("an exclusive one takes one task at a time, and none may be pulled away under a task", async () => {
      const w = await setup({ slow: [["ask", { question: "Go on?" }], "ok"], other: ["ok"], home: ["ok"], own: [["worktree_start"], work(), "ok", "ok"] });
      const act = (what, more) => w.post(`/api/worktrees/${what}`, { project: "p", name: "solo", ...more });
      assert.equal((await act("add", { exclusive: true })).status, 200);
      const [{ path: dir }] = (await w.post("/api/worktrees", { project: "p" })).worktrees;
      const slow = await w.add("slow", { worktree: "solo" });
      const e = await w.asked(slow, "question");
      const other = await w.add("other", { worktree: "solo" });
      assert.match((await w.wait(other, "the queue", (r) => r.state === "queued")).why, /works alone in the worktree solo/);
      await w.ended(await w.add("home"));
      writeFileSync(path.join(dir, "x"), "x"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "x");
      assert.match((await act("remove", { force: true })).error, /"slow" is at work/);
      assert.match((await act("merge", { strategy: "rebase" })).error, /"slow" is at work/);
      await w.post(`/api/chats/${slow}/answer`, { id: e.id, text: "yes" });
      await w.ended(slow);
      await w.ended(other);
      // A task whose own worktree goes back there keeps it from being removed as well.
      const own = await w.add("own", { worktree: "solo" });
      await w.ended(own);
      assert.match((await act("remove", { force: true })).error, /"own" has a worktree that goes back into it/);
      await w.post(`/api/chats/${own}/discard`);
      assert.equal((await act("remove", { force: true })).status, 200);
    }),
  ]);
});
