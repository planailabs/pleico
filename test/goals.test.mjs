// The planner: goals with criteria that pleico checks itself, on commits, by workers with branches of
// their own; what it can't do on its own; and what the user hears in the end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic, fakeProvider, isReview, pleico, sleep, start, verdict } from "./helpers.mjs";
import { answers, told, use } from "./services-setup.mjs";

const ENV = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const COMMIT = "git add -A && git -c user.name=T -c user.email=t@example.com commit -qm x";
const lastResult = (b) => b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").at(-1)?.content ?? "";

/** A project, a planner that goes through `steps`, and what others answer: `work(prompt, n)` and `verify(prompt, n)`. */
async function planner(steps, { work = () => "Done.", verify = () => '{"decision":"allow","reason":"seen"}', repo = true, judge = () => "allow", project = {}, more = {} } = {}) {
  const judged = [], results = [];
  const p = await fakeProvider((b) => {
    const text = told(b), n = answers(b);
    if (isReview(b)) { judged.push(JSON.stringify(b.messages)); return verdict(judge(JSON.stringify(b.messages))); }
    if (text.includes("Decide whether this branch")) return anthropic({ text: '{"decision":"allow","reason":"fine"}' });
    const role = text.includes("Find out whether this is true:") ? verify : text.includes("Reach this goal:") ? work : null;
    if (!role) results[n] = lastResult(b);
    let step = role ? role(text, n) : steps[n] ?? "The end.";
    if (typeof step === "function") step = step(b);
    return typeof step === "string" ? anthropic({ text: step }) : use(step[0], step[1] ?? {});
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url }), git = (...args) => execFileSync("git", args, { cwd: s.workspace, encoding: "utf8", env: ENV }).trim();
  if (repo) { writeFileSync(path.join(s.workspace, "a.txt"), "one\n"); git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "first"); }
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", ...project })).status, 200);
  const made = await s.post("/api/chats", { project: "p", kind: "planner", prompt: "Make it greet.", ...more });
  assert.equal(made.status, 201, made.error);
  const id = made.id, look = (t = id) => s.get(`/api/chats/${t}/events/0`), plan = () => s.get(`/api/chats/${id}/plan`);
  const wait = async (what, ok) => {
    for (let i = 0; i < 500; i++) { const r = await look(); if (ok(r)) return r; await sleep(50); }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify((await look()).events.map((e) => [e.kind, e.name, (e.text ?? "").slice(0, 400)]), null, 1)}\n${JSON.stringify(await s.get("/api/chats"))}`);
  };
  const question = (nth = 1) => wait(`question ${nth}`, (r) => r.task.state === "waiting" && r.events.filter((e) => e.kind === "question").length === nth).then((r) => r.events.findLast((e) => e.kind === "question"));
  const answer = async (q, text) => { const r = await s.post(`/api/chats/${id}/answer`, { id: q.id, text }); assert.ok(r.status < 300, r.error); };
  // Its turn is over each time it waits for a worker, so what counts is what it says last.
  const over = (said) => wait(said, (r) => r.task.state === "done" && r.events.some((e) => e.kind === "assistant" && e.text === said) && r.events.at(-1).kind === "assistant");
  return { ...s, p, id, git, judged, results, look, plan, wait, question, answer, over };
}

const GREET = { title: "It greets", criteria: [{ text: "greet.txt says hello", kind: "command", command: "grep -q hello greet.txt" }, { text: "a.txt is still there", kind: "command", command: "test -f a.txt", fails_first: false }] };
const PLAN = ["plan_set", { outcome: "A greeting", limits: ["No network"], outside: ["Colours"], assumptions: ["English"] }];
const writes = (script) => (text, n) => [["shell", { script: `${script} && ${COMMIT}` }], ["finding_add", { text: "The file is new", evidence: "ls shows it" }], ["worktree_merge", { message: "Greet" }], "I did it."][n] ?? "Really.";

test("from the plan to the user's branch: checks run on commits, before and after the work", async () => {
  const s = await planner([
    PLAN, ["goal_add", GREET], ["goal_add", { title: "It is polite", needs: ["g1"], criteria: [{ text: "The greeting is polite", kind: "verifier" }] }],
    ["goal_work", { goal: "g1" }], ["plan_agree"], ["goal_work", { goal: "g2" }], ["goal_work", { goal: "g1" }], ["goal_check", { goal: "g1" }], "Waiting.",
    ["goal_check", { goal: "g1" }], ["goal_work", { goal: "g2" }], "Waiting.",
    ["goal_check", { goal: "g2" }], ["worktree_merge", { message: "Greet" }], ["goal_check", {}], ["worktree_merge", { message: "Greet" }], "All there.",
  ], { work: (text, n) => writes(text.includes("polite") && text.includes("Reach this goal: It is polite") ? "echo 'hello, please' > greet.txt" : "echo hello > greet.txt; sleep 1")(text, n) });
  const q = await s.question();
  // What the user agrees to is what is stored, commands and all.
  for (const part of ["A greeting", "No network", "Colours", "English", "It greets", "```\ngrep -q hello greet.txt\n```", "a verifier looks", "needs g1"]) assert.ok(q.text.includes(part), `${part}: ${q.text}`);
  assert.match(s.results[4], /has to agree to the plan first/);
  await s.answer(q, "Start");
  const r = await s.over("All there.");
  assert.match(s.results[6], /g2 needs g1, which isn't proven yet/);
  assert.match(s.results[8], /is still at g1/);
  assert.match(s.results[10], /^g1 is proven/);
  assert.match(s.results[13], /^g2 is proven/);
  assert.match(s.results[14], /g1 was proven on an earlier commit/);
  assert.match(s.results[16], /^Merged into main/);
  assert.equal(s.git("show", "main:greet.txt"), "hello, please");
  // The user has read the commands, so nobody judged them; and only the whole was reviewed.
  assert.equal(s.judged.filter((j) => j.includes("pleico runs this in a clean checkout")).length, 0);
  // Only the end of the whole is news.
  assert.equal((await s.get("/api/inbox")).news.filter((n) => n.task === s.id && n.kind === "done").length <= 1, true);
  const all = await s.get("/api/chats");
  assert.deepEqual(all.map((c) => c.origin).filter(Boolean).sort(), ["goal", "goal", "review", "verify"]);
  const plan = await s.plan();
  assert.deepEqual(plan.goals.map((g) => [g.state, g.tries, g.basis]), [["proven", 1, "by command"], ["proven", 1, "judged by a verifier"]]);
  assert.ok(plan.goals[0].criteria[0].failed_first);
  assert.equal(plan.findings.length, 2);
  // The verifier is told the claim, but not what anybody says about it.
  const asked = s.p.requests.map((x) => told(x.body)).find((t) => t.includes("Find out whether this is true:"));
  assert.ok(asked.includes("The greeting is polite") && !asked.includes("I did it") && !asked.includes("The file is new"));
  // The second worker knows what the first one found.
  assert.ok(s.p.requests.some((x) => told(x.body).includes("Reach this goal: It is polite") && told(x.body).includes("The file is new")));
  assert.match((await pleico(s.state, ["task", "show", s.id])).out, /Proven:[^]*It greets \(by command\)[^]*All there/);
  assert.match((await pleico(s.state, ["task", "plan", s.id])).out, /g1: It greets[^]*proven by command/);
  assert.deepEqual(s.git("worktree", "list").split("\n").length, 1);
});

test("a check that proves nothing, one that fails, and trying again", async () => {
  const s = await planner([
    PLAN, ["goal_add", GREET], ["goal_add", { title: "Old", criteria: [{ text: "x", kind: "command", command: "test -f a.txt" }] }], ["goal_add", { title: "Broken", criteria: [{ text: "x", kind: "command", command: "no-such-program" }] }], ["plan_agree"],
    ["goal_work", { goal: "g2" }], ["goal_work", { goal: "g3" }], ["goal_work", { goal: "g1" }], "Waiting.",
    ["goal_check", { goal: "g1" }], ["goal_work", { goal: "g1", kind: "code" }], ["goal_work", { goal: "g1", approach: "Write hello", again: true }], "Waiting.",
    ["goal_check", { goal: "g1" }], ["goal_work", { goal: "g1", approach: "Third" }], ["goal_work", { goal: "g1", approach: "Fourth" }], "Waiting.",
    ["goal_check", { goal: "g1" }], ["goal_end", { goal: "g2", how: "blocked", why: "No service" }], ["goal_end", { goal: "g3", how: "dropped", why: "Not needed" }], ["worktree_merge", { message: "m" }], "Partly.",
  ], { work: (text, n) => writes(text.includes("Fourth") ? "echo hello > greet.txt" : `echo ${text.includes("Write hello") ? "hallo" : "nothing"} >> greet.txt`)(text, n > 3 ? n - 4 : n), more: { goals_ok: true } });
  // Asked in advance not to ask, it starts at once, but a third try is the user's to allow.
  await s.answer(await s.question(1), "No, think again");
  await s.answer(await s.question(2), "Try again");
  await s.answer(await s.question(3), "Drop it");
  const r = await s.over("Partly.");
  assert.match(s.results[6], /passes already, before any work/);
  assert.match(s.results[7], /can't be run[^]*says nothing about the goal/);
  assert.match(s.results[10], /not proven: not all criteria are met[^]*NOT met: greet.txt says hello/);
  assert.match(s.results[11], /say in approach what is to be different/);
  assert.match(s.results[12], /goes on with g1/);
  assert.match(s.results[15], /Not started. The user: No, think again/);
  assert.match(s.results[18], /^g1 is proven/);
  const report = JSON.parse((await pleico(s.state, ["task", "show", s.id, "--json"])).out).report;
  assert.match(report, /^Not reached:\n- Old: blocked. No service\n- Broken: dropped. Not needed\n\nProven:\n- It greets/);
  // Nobody has read these commands, so they were judged like any other.
  assert.ok(s.judged.some((j) => j.includes("pleico runs this in a clean checkout")));
  // The same worker went on, then a new one was told what had been tried.
  const works = (await s.get("/api/chats")).filter((c) => c.origin === "goal");
  assert.equal(works.length, 2);
  assert.ok(s.p.requests.some((x) => told(x.body).includes("tried: Write hello") || told(x.body).includes("\nWrite hello")));
});

test("what the planner can't do alone: easier criteria, disproving, and an end that isn't one", async () => {
  let looks = 0;
  const s = await planner([
    PLAN, ["goal_add", GREET], ["plan_agree"], "I am done, all is well.",
    ["goal_change", { goal: "g1", change: [{ id: 1, text: "easy", kind: "command", command: "true", fails_first: false }] }], ["goal_change", { goal: "g1", remove: [1] }], ["goal_change", { goal: "g1", add: [{ text: "also this", kind: "user" }] }],
    ["goal_end", { goal: "g1", how: "disproven", why: "I couldn't try" }], ["goal_end", { goal: "g1", how: "disproven", why: "There is no way" }], ["goal_end", { goal: "g1", how: "proven", why: "Trust me" }],
    ["goal_add", { title: "Hidden", criteria: [{ text: "x", kind: "command", command: "true\u202e" }] }], ["goal_add", { title: "None", criteria: [] }], "So it is.",
  ], { verify: () => (looks++ ? '{"decision":"allow","reason":"right"}' : '{"decision":"deny","reason":"nobody tried"}') });
  await s.answer(await s.question(1), "Say hello to everyone, not only me");
  // It ended without the user's yes, and is told so.
  const told1 = await s.wait("the reminder", (r) => r.events.some((e) => e.by === "pleico" && /g1 is draft/.test(e.text)));
  assert.ok(told1);
  await s.over("So it is.");
  let plan = await s.plan();
  assert.equal(plan.goals[0].criteria.length, 2, "a draft can be changed freely");
  assert.deepEqual([plan.agreed, plan.goals[0].state], [false, "draft"]);
  assert.match(s.results[8], /only a draft; drop it instead/);

  const t = await planner([
    PLAN, ["goal_add", GREET], ["plan_agree"],
    ["goal_change", { goal: "g1", change: [{ id: 1, text: "easy", kind: "command", command: "true", fails_first: false }] }],
    ["goal_end", { goal: "g1", how: "disproven", why: "I couldn't try" }], ["goal_end", { goal: "g1", how: "disproven", why: "There is no way" }], ["goal_end", { goal: "g1", how: "proven", why: "Trust me" }],
    ["goal_add", { title: "Hidden", criteria: [{ text: "x", kind: "command", command: "true\u202e" }] }], ["goal_add", { title: "None", criteria: [] }], "So it is.",
  ], { verify: (() => { let n = 0; return () => (n++ ? '{"decision":"allow","reason":"right"}' : '{"decision":"deny","reason":"nobody tried"}'); })() });
  await t.answer(await t.question(1), "Start");
  const q = await t.question(2);
  assert.match(q.text, /instead of: greet.txt says hello[^]*grep -q hello greet.txt[^]*now: easy[^]*true/);
  await t.answer(q, "Leave it as it was");
  await t.over("So it is.");
  assert.match(t.results[4], /Nothing was changed/);
  assert.match(t.results[5], /g1 stays open. Verifier .*nobody tried/);
  assert.match(t.results[6], /g1 is disproven now/);
  assert.match(t.results[7], /proven it is by goal_check/);
  assert.match(t.results[8], /can't be seen/);
  assert.match(t.results[9], /at least one criterion/);
  plan = await t.plan();
  assert.equal(plan.goals[0].criteria[0].text, "greet.txt says hello");
});

test("without a repository, and a question that outlives the turn", async () => {
  const s = await planner([
    PLAN, ["goal_add", { title: "It greets", criteria: [{ text: "greet.txt says hello", kind: "command", command: "grep -q hello greet.txt" }, { text: "You like it", kind: "user" }] }], ["plan_agree"], ["goal_work", { goal: "g1" }], "Waiting.", ["goal_check", { goal: "g1" }], "All there.",
  ], { repo: false, work: (text, n) => [["shell", { script: "echo hello > greet.txt" }], "I did it."][n] });
  const q = await s.question();
  process.kill(-Number(readFileSync(path.join(s.state, "run", `${s.id}.pid`), "utf8")), "SIGKILL");
  await s.wait("another turn", (r) => r.events.some((e) => e.name === "revived"));
  await sleep(500);
  assert.equal((await s.look()).events.filter((e) => e.kind === "question").length, 1);
  await s.answer(q, "Start");
  const nice = await s.question(2);
  assert.match(nice.text, /You like it/);
  await s.answer(nice, "Yes");
  await s.over("All there.");
  assert.deepEqual((await s.plan()).goals.map((g) => [g.state, g.basis, g.checked]), [["proven", "by command, by the user", ""]]);
  assert.ok(existsSync(path.join(s.workspace, "greet.txt")));
});

test("what only the user may say, and what the page can do with a goal", async () => {
  const s = await planner([PLAN, ["goal_add", GREET], ["plan_agree"], "ok", "ok", "ok", "ok", "ok"]);
  await s.answer(await s.question(1), "Start");
  await s.over("ok");
  const act = (action) => s.post(`/api/chats/${s.id}/goals`, { goal: "g1", action, why: "I changed my mind" });
  assert.equal((await act("drop")).status, 200);
  assert.deepEqual((await s.plan()).goals.map((g) => [g.state, g.reason]), [["dropped", "I changed my mind"]]);
  assert.match((await act("drop")).error, /dropped now/);
  assert.equal((await act("open")).status, 200);
  assert.match((await act("prove")).error, /unknown action/);
  await s.wait("the planner to hear of it", (r) => r.events.filter((e) => e.kind === "user" && /I changed my mind/.test(e.text)).length === 2);
});
