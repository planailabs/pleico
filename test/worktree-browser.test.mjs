// Worktrees on the page: merging, changes, and the ones a project keeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fakeProvider, anthropic, start } from "./helpers.mjs";
import { open, shot, skip } from "./cdp.mjs";
import { laptop } from "./laptop.mjs";

const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=Me", "-c", "user.email=me@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

/** A project on a repository, and a model that does one step after the other. */
async function setup(steps, project) {
  const p = await fakeProvider((body) => {
    const n = body.messages.filter((m) => m.role === "assistant").length, step = steps[n] ?? "The end.";
    return typeof step === "string" ? anthropic({ text: step }) : anthropic({ tool: { id: `t${n}`, name: step[0], input: step[1] ?? {} } });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  git(s.workspace, "init", "-q", "-b", "main");
  writeFileSync(path.join(s.workspace, "a.txt"), "old line\n");
  git(s.workspace, "add", "-A"); git(s.workspace, "commit", "-qm", "first");
  assert.equal((await s.post("/api/projects", { id: "p", name: "Site", folder: s.workspace, default_action: "allow", merge: "approve", ...project })).status, 200);
  const label = (page, text) => page.until(text, `(() => { const b = document.querySelector('[aria-label="${text}"]'); b?.click(); return !!b; })()`);
  return { ...s, label };
}

const change = (text) => ["shell", { script: `echo '${text}' > a.txt && git add -A && git -c user.name=T -c user.email=t@example.com commit -qm x` }];
const merge = ["worktree_merge", { message: "Changes the line" }];

test("worktrees on the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("a merge is read, sent back with a reason, and done; a denial has a reason, too", async () => {
      const s = await setup([["worktree_start"], change("<b>new</b> line"), merge, change("newer line"), merge, ["shell", { script: "touch no" }], "All right."], { rules: [{ action: "ask", tool: "shell", command: "touch *", target: "" }] });
      const { id } = await s.post("/api/chats", { project: "p", prompt: "go" });
      const page = await open(`${s.base}/#${id}`);
      await page.see("into main?");
      await page.see("Changes the line");
      await page.see("a.txt: 1 added, 1 removed");
      await page.until("the branch", `/, on pleico\\/go-\\w+, for main$/.test(document.getElementById("where").textContent)`);
      assert.deepEqual(await page.js(`[...document.querySelectorAll(".ask .add, .ask .del")].map((l) => [l.className, l.textContent, getComputedStyle(l).borderLeftStyle])`), [["del", "-old line", "dashed"], ["add", "+<b>new</b> line", "solid"]]);
      await page.type(".ask .row-inline input", "without markup");
      await page.click("Send back");
      await page.see("You sent it back: without markup");
      await page.see("+newer line");
      await page.click("Changes");
      await page.until("the diff", `document.querySelector("#other .add")?.textContent === "+newer line"`);
      // Nothing to throw away while the task is at it.
      assert.equal(await page.js(`document.getElementById("other").innerText.includes("Discard")`), false);
      await page.click("Transcript");
      await page.click("Merge");
      await page.see("You: merge");
      await page.see("Allow shell?");
      await page.until("the branch to go", `!document.getElementById("where").textContent.includes("pleico/go")`);
      await page.type(".ask .row-inline input", "I like it as it is");
      await page.click("Deny");
      await page.see("You: deny. I like it as it is");
      await page.see("All right.");
      assert.equal(await page.js(`document.querySelectorAll(".ask button:not(.fork), .ask input").length`), 0);
      assert.equal(git(s.workspace, "show", "main:a.txt"), "newer line");
      page.close();
    }),

    t.test("a stopped merge has no buttons any more, also after a reload, and its work can be discarded", async () => {
      const s = await setup([["worktree_start"], change("new"), merge]);
      const { id } = await s.post("/api/chats", { project: "p", prompt: "go" });
      const page = await open(`${s.base}/#${id}`);
      await page.see("into main?");
      await page.click("Stop");
      await page.see("Stopped.");
      await page.goto(`${s.base}/?again#${id}`);
      await page.see("Stopped.");
      assert.equal(await page.js(`document.querySelectorAll(".ask button:not(.fork)").length`), 0);
      await page.click("Changes");
      await page.click("Discard…");
      await page.see("Work that isn't in main is lost.");
      assert.match(git(s.workspace, "branch"), /pleico\/go/);
      await page.click("Discard for good");
      await page.click("Transcript");
      await page.see("You discarded the branch");
      assert.equal(git(s.workspace, "branch"), "* main");
      page.close();
    }),

    t.test("on another machine: made, looked at, merged and removed", async () => {
      const s = await laptop([change("from there"), "Done there."], { project: { default_action: "allow" } });
      git(s.folder, "init", "-q", "-b", "main");
      writeFileSync(path.join(s.folder, "a.txt"), "old line\n");
      git(s.folder, "add", "-A"); git(s.folder, "commit", "-qm", "first");
      await s.login(); await s.serve();
      const page = await open(s.base);
      await page.visit("project/p/worktrees");
      await page.click("New worktree");
      await page.type("#edit-dialog [name=name]", "far");
      await page.js(`document.querySelector("#edit-dialog [name=machine]").value = "laptop"`);
      await page.click("Save");
      await page.see("far: 0 commits ahead of main, 0 behind · on laptop");
      const { id } = await s.post("/api/chats", { project: "p", prompt: "go", worktree: "far" });
      await s.ends(id);
      await page.visit("project/p/settings");
      await page.visit("project/p/worktrees");
      await page.see("far: 1 commits ahead of main, 0 behind · on laptop");
      await page.click("Changes");
      await page.see("a.txt: 1 added, 1 removed");
      await page.click("Close");
      await page.click("Merge");
      await page.click("Save");
      await page.see("laptop merges it as soon as it can");
      await page.see("far: 0 commits ahead of main, 1 behind");
      assert.equal(git(s.folder, "show", "main:a.txt"), "from there");
      await page.sure("Remove worktree far");
      await page.see("Removed far. Its branch far stays.");
      page.close();
    }),

    t.test("a project's worktrees: made, chosen for a chat, merged, adopted, and removed with a warning", async () => {
      const s = await setup([change("from next")]);
      const page = await open(s.base);
      await page.visit("project/p/settings");
      await page.js(`document.querySelector("#page [name=worktrees]").value = "repo"`);
      assert.equal(await page.js(`document.querySelector("#page [name=merge]").value`), "approve");
      await page.click("Save");
      await page.until("the setting", `fetch("/api/projects").then((r) => r.json()).then((p) => p[0].worktrees === "repo" && p[0].merge === "approve")`);
      await page.click("Worktrees");
      await page.see("None yet. One is a branch");
      await page.click("New worktree");
      await page.type("#edit-dialog [name=name]", "Next");
      await page.click("Save");
      await page.see("may have lowercase letters");
      await page.type("#edit-dialog [name=name]", "next");
      await page.click("Save");
      await page.see("next: 0 commits ahead of main, 0 behind");
      await page.click("New task");
      await page.until("the worktrees", `document.querySelector("#page [name=worktree]")?.checkVisibility()`);
      await page.js(`document.querySelector("#page [name=worktree]").value = "next"`);
      await page.type("[name=prompt]", "do it");
      await page.click("Start");
      await page.until("the folder", `document.getElementById("where")?.textContent.includes(".worktrees/persistent-next")`);
      await page.see("The end.");
      const dir = path.join(s.workspace, ".worktrees/persistent-next");
      await page.visit("project/p/worktrees");
      await page.see("next: 1 commits ahead of main");
      await s.label(page, "Changes worktree next");
      await page.see("+from next");
      await page.js(`document.getElementById("diff-dialog").close()`);
      await s.label(page, "Merge worktree next");
      await page.click("Save");
      await page.see("Merged next into main as");
      assert.equal(git(s.workspace, "show", "main:a.txt"), "from next");
      writeFileSync(path.join(dir, "loose.txt"), "x");
      await page.sure("Remove worktree next");
      await page.see("?? loose.txt");
      assert.ok(existsSync(dir));
      await page.click("Remove it and lose these files");
      await page.see("Removed next. Its branch next stays.");
      assert.ok(!existsSync(dir));
      const mine = path.join(s.root, "mine");
      git(s.workspace, "worktree", "add", "-q", mine, "next");
      await page.visit("project/p/tasks");
      await page.visit("project/p/worktrees");
      await page.click("Adopt one");
      await page.type("#edit-dialog [name=name]", "mine");
      await page.click("Save");
      await page.see("adopted · ");
      await page.sure("Remove worktree mine");
      await page.see("mine is no longer kept here.");
      assert.ok(existsSync(mine));
      page.close();
    }),

    t.test("a merge whose lock is busy says so, and comes later", async () => {
      const s = await setup([["lock_acquire", { name: "deploy" }], ["shell", { script: "while ! test -e go; do sleep 0.05; done" }]], { locking: { merge_locks: ["deploy"] } });
      const dir = path.join(s.root, "side");
      git(s.workspace, "worktree", "add", "-q", "-b", "side", dir);
      writeFileSync(path.join(dir, "a.txt"), "from side\n");
      git(dir, "commit", "-qam", "side");
      await s.post("/api/worktrees/add", { project: "p", name: "side", path: dir });
      await s.post("/api/chats", { project: "p", prompt: "HOLDER" });
      const page = await open(s.base);
      await page.until("the lock", `fetch("/api/locks").then((r) => r.json()).then((l) => l.length === 1)`);
      await page.visit("project/p/worktrees");
      await s.label(page, "Merge worktree side");
      await page.type("#edit-dialog [name=message]", "The side work\nin two lines");
      await page.click("Save");
      await page.see("Not merged yet, because it needs a lock: deploy, held by \"HOLDER\"");
      await page.see("is merged once the lock is free: deploy");
      writeFileSync(path.join(s.workspace, "go"), "");
      await page.until("the merge", `fetch("/api/worktrees", { method: "POST", headers: { "x-pleico": "1" }, body: '{"project":"p"}' }).then((r) => r.json()).then((r) => r.worktrees[0].standing.startsWith("0 commits ahead") && !r.worktrees[0].merge)`);
      assert.equal(git(s.workspace, "show", "main:a.txt"), "from side");
      assert.equal(git(s.workspace, "log", "-1", "--format=%B", "main").trim(), "The side work\nin two lines");
      // The page hears of it by itself.
      await page.see("side: 0 commits ahead of main");
      await s.label(page, "Tasks at once… worktree side");
      await page.js(`document.querySelector("#edit-dialog [name=exclusive]").value = "1"`);
      await shot(page, "worktrees-dialog");
      await page.click("Save");
      await page.see("one task at a time");
      page.close();
    }),
  ]);
});
