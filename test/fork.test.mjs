// Forks: a new task from any point of a conversation, with the files as they were then, as they are now, or in the same folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";

const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const log = (s, id) => s.get(`/api/chats/${id}/events/0`);
const say = (text) => anthropic({ text });
const plan = (...steps) => (body) => steps[answers(body)] ?? say("END");
/** The number of the nth event that fits. */
const find = async (s, id, f, n = 1) => { const r = await log(s, id); return r.numbers[r.events.map((e, i) => [e, i]).filter(([e]) => f(e))[n - 1][1]]; };
const result = (name) => (e) => e.kind === "tool_result" && e.name === name;
const fork = (s, id, at, files) => s.post(`/api/chats/${id}/fork`, { at, files });
const repo = (s) => { git(s.workspace, "init", "-q", "-b", "main"); writeFileSync(s.file("a.txt"), "one\n"); writeFileSync(s.file(".gitignore"), "ignored\n"); git(s.workspace, "add", "-A"); git(s.workspace, "commit", "-qm", "first"); };
const at = (dir, name) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : null);

test("forking a task", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("brings back the files of that point, and leaves the original alone", async () => {
      const s = await setup(plan(
        use("write_file", { path: "a.txt", content: "two\n" }), use("write_file", { path: "new.txt", content: "new\n" }),
        use("note_set", { key: "k", value: "early" }), use("write_file", { path: "a.txt", content: "three\n" }), use("note_set", { key: "k", value: "late" }), say("DONE")), { default_action: "allow" });
      repo(s);
      const id = await s.task("go");
      await s.ends(id);
      const before = [git(s.workspace, "status", "--porcelain"), git(s.workspace, "branch", "--list")];
      // After the third call, before the fourth.
      const r = await fork(s, id, await find(s, id, result("note_set")), "then");
      assert.equal(r.status, 201, r.error);
      const m = await s.state(r.id);
      assert.deepEqual([m.state, m.base, m.forked], ["new", "main", id]);
      assert.match(m.branch, /^pleico\//);
      assert.deepEqual([at(m.workspace, "a.txt"), at(m.workspace, "new.txt")], ["two\n", "new\n"]);
      assert.equal(git(m.workspace, "status", "--porcelain"), "M a.txt\n?? new.txt");
      assert.equal(at(s.workspace, "a.txt"), "three\n");
      assert.deepEqual([git(s.workspace, "status", "--porcelain"), git(s.workspace, "branch", "--list").split("\n").filter((b) => !b.includes("pleico/")).join("\n")], before);
      assert.deepEqual(await s.get(`/api/chats/${r.id}/notes`), { k: "early" });
      // It was paid for there, and goes on with all that was said up to here.
      const copy = await log(s, r.id);
      assert.equal(copy.events.reduce((n, e) => n + e.cost, 0), 0);
      const asked = s.requests.length;
      await s.post(`/api/chats/${r.id}/messages`, { text: "another way" });
      await s.ends(r.id);
      const body = s.requests[asked].body, text = JSON.stringify(body.messages);
      assert.match(text, /forked this conversation[^]*as they were at this point[^]*another way/);
      assert.doesNotMatch(text, /three|late/);
      // The prompt cache of the original still fits: what comes first is the same.
      const old = s.requests.find((x) => answers(x.body) === 3).body, plain = (m) => JSON.stringify(m).replace(/,?"cache_control":\{[^}]*\}/g, "");
      assert.equal(JSON.stringify(body.tools), JSON.stringify(old.tools));
      for (let i = 0; i < 5; i++) assert.equal(plain(body.messages[i]), plain(old.messages[i]));
    }),

    t.test("or takes them as they are now, or works in the same folder", async () => {
      const s = await setup(plan(use("write_file", { path: "a.txt", content: "two\n" }), say("DONE")), { default_action: "allow" });
      repo(s);
      const id = await s.task("go");
      await s.ends(id);
      writeFileSync(s.file("later.txt"), "later\n"); writeFileSync(s.file("ignored"), "x");
      const first = await find(s, id, (e) => e.kind === "user"), now = await s.state((await fork(s, id, first, "now")).id), same = await s.state((await fork(s, id, first, "same")).id);
      assert.deepEqual([at(now.workspace, "a.txt"), at(now.workspace, "later.txt"), at(now.workspace, "ignored")], ["two\n", "later\n", null]);
      assert.deepEqual([same.workspace, same.branch], [s.workspace, ""]);
      const then = await s.state((await fork(s, id, first, "then")).id);
      assert.deepEqual([at(then.workspace, "a.txt"), at(then.workspace, "later.txt")], ["one\n", null]);
      assert.equal((await fork(s, id, 999999, "now")).status, 400);
    }),

    t.test("of a task in its own worktree, with commits, goes back to where that one does", async () => {
      const commit = "git add -A && git -c user.name=T -c user.email=t@e commit -qm x";
      const s = await setup(plan(use("worktree_start", {}), use("shell", { script: `echo b > b.txt; ${commit}` }), use("shell", { script: "echo c > c.txt" }), say("DONE"), say("Leave it")), { default_action: "allow" });
      repo(s);
      const id = await s.task("go");
      await s.ends(id);
      const own = await s.state(id), m = await s.state((await fork(s, id, await find(s, id, result("shell")), "then")).id);
      assert.notEqual(m.workspace, own.workspace);
      assert.deepEqual([m.base, at(m.workspace, "b.txt"), at(m.workspace, "c.txt"), git(m.workspace, "status", "--porcelain")], ["main", "b\n", null, ""]);
      assert.equal(git(m.workspace, "rev-list", "--count", "main..HEAD"), "1");
    }),

    t.test("in the middle of a call, which isn't run again", async () => {
      const s = await setup((b) => (told(b).includes("on then") ? say("END") : plan(use("shell", { script: "echo x >> ran.txt" }), say("DONE"))(b)), { default_action: "allow" });
      const id = await s.task("go");
      await s.ends(id);
      const cut = await find(s, id, (e) => e.calls?.length);
      // Not a repository, so there is only the same folder.
      const no = await fork(s, id, cut, "now");
      assert.match(no.error, /not in a git repository/);
      assert.match((await fork(s, id, cut, "then")).error, /weren't kept/);
      assert.equal((await s.get("/api/chats")).filter((c) => c.project).length, 1);
      const { id: f } = await fork(s, id, cut, "same");
      await s.post(`/api/chats/${f}/messages`, { text: "on then" });
      await s.ends(f);
      assert.match((await s.results(f))[0], /forked before the call had a result/);
      assert.equal(s.read("ran.txt"), "x\n");
    }),

    t.test("the goal of that point comes along, paused", async () => {
      const s = await setup(plan(say("one"), use("goal_update", { action: "reached", why: "x" }), say("DONE")));
      const id = await s.task("/goal Ship it");
      await s.ends(id);
      const f = (await fork(s, id, await find(s, id, (e) => e.name === "goal-round"), "same")).id, g = (await s.state(f)).goal;
      assert.deepEqual([g.text, g.state, g.rounds], ["Ship it", "paused", 1]);
      // What was said before the fork is found once.
      const hits = (await wait("the search", async () => { const r = await s.post("/api/search", { text: "Ship it" }); return !r.again && r; }));
      assert.doesNotMatch(JSON.stringify(hits), new RegExp(f));
      const end = (await fork(s, id, (await log(s, id)).numbers.at(-1), "same")).id;
      assert.equal((await s.state(end)).goal, null);
      // Without a message it goes on from what was said.
      await s.post(`/api/chats/${f}/retry`);
      await s.ends(f);
    }),
  ]);
});
