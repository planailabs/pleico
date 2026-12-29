// The terminal interface on the server's machine. tui-far.test.mjs has it on another.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sleep } from "./helpers.mjs";
import { ENTER, ESC, PGUP, ctrl, here, quoted, served, shell } from "./terminal.mjs";

test("on the server: a task from its first words to its end", async () => {
  const call = { name: "shell", input: { script: "echo one > made\necho $'\\e[31m' two" } };
  const s = await served((all) => (all.includes("because it is late") ? "I leave it." : all.includes("tool_result") ? "It is done." : { thinking: "I had better look first.", text: "Let me see.", tool: call }));
  const t = await shell(s, { env: here(s), cols: 90 });
  await t.type(`cd ${quoted(s.folder)}${ENTER}`);
  await t.run("tui");
  // The tasks of the folder's project, and all once they are asked for.
  await t.sees("No tasks in The shop yet");
  await t.type("a");
  await t.sees((x) => x.includes("· New task") && x.includes("a only The shop"));
  await t.type("a");
  await t.sees("No tasks in The shop yet");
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
  await t.sees(/pleico · The shop[^]*✓ Fix the .* done · \d+ s/);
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
  const t = await shell(s, { env: here(s), rows: 200, cols: 140 });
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
