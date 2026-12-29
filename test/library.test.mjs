// Templates, plugins, the designer, pleico's own documentation and source, and the checks on calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sleep, fakeProvider, anthropic, verdict, isReview, start } from "./helpers.mjs";

const last = (body) => body.messages.at(-1).content.at(-1);
const texts = (body) => body.messages.flatMap((m) => m.content).map((c) => c.text ?? c.content ?? "").join("\n");
const steps = (body) => body.messages.filter((m) => m.role === "assistant").length;
const put = (root, file, text) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text); };
const results = (events) => events.filter((e) => e.kind === "tool_result").map((e) => e.text);

/** Waits until a task's turn is over and returns its events. */
async function finished(s, id) {
  for (let i = 0; i < 250; i++) { const r = await s.get(`/api/chats/${id}/events/0`); if (!r.running && r.events.length > 1) return r.events; await sleep(50); }
  assert.fail(`${id} did not end: ${JSON.stringify(await s.get(`/api/chats/${id}/events/0`))}`);
}

/** A model that makes the given calls one after the other and then says "end". */
const plays = (calls) => (body) => (isReview(body) ? verdict("allow") : calls[steps(body)] ? anthropic({ tool: { id: `t${steps(body)}`, name: calls[steps(body)][0], input: calls[steps(body)][1] } }) : anthropic({ text: "end" }));

const CI = `---
description: Fix a failing CI job
title: "Fix CI: {{job}}"
kind: explore
budget: { minutes: 60 }
fields:
  - name: job
    label: Job name
    required: true
  - name: branch
    type: select
    options: [trunk, staging]
    default: trunk
---
Job {{job}} fails on {{branch}}.`;

test("templates", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("found in their places, the nearer winning, broken ones with the reason", async () => {
      const s = await start({});
      await s.post("/api/projects", { id: "p", folder: s.workspace });
      mkdirSync(path.join(s.root, "other"));
      await s.post("/api/projects", { id: "q", folder: path.join(s.root, "other") });
      put(s.workspace, ".agents/templates/ci.md", CI);
      put(s.workspace, ".agents/templates/deep/bad.md", "---\nfields: [{name: a, type: radio}]\n---\nx");
      put(s.root, ".agents/templates/ci.md", "the global one");
      put(s.root, "state/templates/plain.md", "Review the open PRs.");
      const save = (t) => s.post("/api/templates/save", t);
      assert.equal((await save({ project: "p", name: "mine", text: "Kept." })).status, 200);
      assert.equal((await save({ name: "all", text: "For all." })).status, 200);
      assert.equal((await save({ project: "q", name: "ci", text: "q's" })).status, 200);
      const of = async (id) => (await (await fetch(`${s.base}/api/templates`, { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify({ id }) })).json()).map((t) => [t.name, t.source, t.project, t.problem]);
      assert.deepEqual(await of("p"), [
        ["ci", "project", "", ""], ["deep/bad", "project", "", "field a has the unknown type radio; there are text, multiline, select and checkbox"],
        ["mine", "pleico", "p", ""], ["all", "pleico", "", ""], ["ci", "pleico", "q", ""], ["plain", "global", "", ""],
      ]);
      assert.deepEqual((await of("")).map((t) => t[0]), ["all", "ci", "mine", "ci", "plain"]);
      // Refused: broken, a name twice, a name that isn't one, a project that isn't there, one that is gone.
      for (const [bad, why] of [[{ name: "x", text: "---\nnope: 1\n---\nx" }, /unknown key/], [{ name: "all", text: "x" }, /already/], [{ name: "../x", text: "x" }, /name has/], [{ name: "x", text: "x", project: "no" }, /no project/], [{ id: 99, name: "x", text: "x" }, /gone/]]) {
        const r = await save(bad);
        assert.equal(r.status, 400);
        assert.match(r.error, why);
      }
      assert.equal((await s.post("/api/templates/remove", { id: 1 })).status, 200);
      assert.equal((await s.post("/api/templates/remove", { id: 1 })).status, 400);
    }),

    t.test("the user starts a task from a form; wrong values start nothing", async () => {
      const p = await fakeProvider(() => anthropic({ text: "ok" }));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.post("/api/projects", { id: "p", folder: s.workspace });
      put(s.workspace, ".agents/templates/ci.md", CI);
      const before = (await s.get("/api/chats")).length;
      for (const [body, why] of [[{}, /needs a value for "Job name"/], [{ values: { job: "x", branch: "main" } }, /one of trunk, staging/], [{ values: { job: "x", no: 1 } }, /no field no/], [{ template: "gone" }, /no template called gone/], [{ template: "", values: {} }, /none is named/]]) {
        const r = await s.post("/api/chats", { project: "p", template: "ci", ...body });
        assert.equal(r.status, 400);
        assert.match(r.error, why);
      }
      assert.equal((await s.get("/api/chats")).length, before);
      const { id } = await s.post("/api/chats", { project: "p", template: "ci", values: { job: "{{branch}}" }, budget: { tokens: 5000 } });
      const events = await finished(s, id);
      assert.equal(events.find((e) => e.kind === "user").text, "Job {{branch}} fails on trunk.");
      const chat = (await s.get("/api/chats")).find((c) => c.id === id);
      assert.deepEqual([chat.title, chat.kind], ["Fix CI: {{branch}}", "explore"]);
      const { budget } = (await s.get(`/api/chats/${id}/events/0`)).task;
      assert.deepEqual([budget.tokens, budget.minutes], [5000, 60]);
    }),

    t.test("a task lists them and starts a subtask from one", async () => {
      const script = plays([["template_list", {}], ["task_spawn", { template: "ci" }], ["task_spawn", { template: "ci", values: { job: "BUILD-7" } }]]);
      const p = await fakeProvider((body) => (/^Job BUILD-7/m.test(texts(body)) && !texts(body).includes("go parent") ? anthropic({ text: "sub done" }) : script(body)));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.post("/api/projects", { id: "p", folder: s.workspace });
      put(s.workspace, ".agents/templates/ci.md", CI);
      const { id } = await s.post("/api/chats", { project: "p", prompt: "go parent" });
      const events = await finished(s, id);
      const [list, failed, started] = results(events);
      assert.match(list, /ci: Fix a failing CI job\n  job \(text, required\) - Job name\n  branch \(select, default "trunk"\): one of trunk, staging/);
      assert.match(failed, /needs a value/);
      assert.match(started, /Started subtask/);
      assert.ok(!events.some((e) => e.kind === "approval"));
      const sub = (await s.get("/api/chats")).find((c) => c.parent === id);
      assert.equal(sub.title, "Fix CI: BUILD-7");
    }),
  ]);
});

const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).toString();

test("plugins", { concurrency: true }, async (t) => {
  const settled = async (s, id) => {
    for (let i = 0; i < 200; i++) { const p = (await s.get("/api/plugins")).find((x) => x.id === id); if (p && !p.busy) return p; await sleep(50); }
    assert.fail("the plugin was never fetched");
  };
  await Promise.all([
    t.test("added, used by a task, updated, a rule switched off, removed", async () => {
      const p = await fakeProvider((body) => (/use it/.test(last(body).text ?? "") ? anthropic({ tool: { name: "load_skill", input: { name: "greet" } } }) : anthropic({ text: "ok" })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const repo = path.join(s.root, "My_Tools.git");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      put(repo, "skills/greet/SKILL.md", "---\nname: greet\ndescription: PLUGIN-GREETS\n---\nSay SERVUS.");
      put(repo, "rules/tone.md", "PLUGIN-RULE");
      put(repo, "templates/hello.md", "Hello there.");
      // A link out of the repository must not be followed.
      put(s.root, "private/leak/SKILL.md", "---\nname: leak\ndescription: PRIVATE\n---\nx");
      symlinkSync(path.join(s.root, "private/leak"), path.join(repo, "skills/leak"));
      git(repo, "add", "-A"); git(repo, "commit", "-qm", "one");
      const added = await s.post("/api/plugins/add", { url: `file://${repo}` });
      assert.deepEqual([added.status, added.id], [202, "my-tools"]);
      let plugin = await settled(s, "my-tools");
      assert.deepEqual([plugin.problem, plugin.subject], ["", "one"]);
      assert.deepEqual(plugin.parts, [{ name: "", description: "", version: "", problem: "", skills: ["greet"], rules: ["tone"] }]);
      assert.equal((await s.post("/api/plugins/add", { url: `file://${repo}` })).status, 400);
      await s.say("use it");
      const events = await s.idle();
      assert.match(results(events)[0], /Say SERVUS/);
      const seen = texts(p.requests[0].body);
      assert.ok(seen.includes("PLUGIN-GREETS") && seen.includes("PLUGIN-RULE") && !seen.includes("PRIVATE"));
      assert.equal((await s.post("/api/chats", { workspace: s.workspace, template: "hello" })).status, 201);
      // Off for the next task, and kept through an update, which drops local changes.
      assert.equal((await s.post("/api/plugins/rules", { id: "my-tools", rules_off: ["nope"] })).status, 400);
      assert.equal((await s.post("/api/plugins/rules", { id: "my-tools", rules_off: ["tone"] })).status, 200);
      const file = path.join(s.root, "state/plugins/my-tools/skills/greet/SKILL.md");
      writeFileSync(file, "changed");
      put(repo, "skill/second/SKILL.md", "---\nname: second\ndescription: d\n---\nx");
      git(repo, "add", "-A"); git(repo, "commit", "-qm", "two");
      assert.equal((await s.post("/api/plugins/update", {})).status, 202);
      plugin = await settled(s, "my-tools");
      assert.deepEqual([plugin.subject, plugin.rules_off, plugin.parts[0].skills], ["two", ["tone"], ["greet", "second"]]);
      assert.match(readFileSync(file, "utf8"), /SERVUS/);
      const k = await s.post("/api/knowledge", { id: "" });
      assert.ok(k.skills.some((x) => x.name === "second") && !k.rules.some((r) => r.name === "tone"));
      // An update that fails says why and leaves what is there.
      git(repo, "checkout", "-q", "--orphan", "x"); git(repo, "branch", "-D", "main");
      git(repo, "symbolic-ref", "HEAD", "refs/heads/none");
      await s.post("/api/plugins/update", { id: "my-tools" });
      plugin = await settled(s, "my-tools");
      assert.match(plugin.problem, /git could not fetch it|git log/);
      assert.ok(existsSync(file));
      assert.equal((await s.post("/api/plugins/remove", { id: "my-tools" })).status, 200);
      assert.deepEqual([await s.get("/api/plugins"), existsSync(path.dirname(file))], [[], false]);
      assert.equal((await s.post("/api/plugins/remove", { id: "my-tools" })).status, 400);
    }),

    t.test("a branch is followed; bad URLs, ids and branches run nothing", async () => {
      const s = await start({});
      const repo = path.join(s.root, "r");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main"); git(repo, "commit", "-q", "--allow-empty", "-m", "main one");
      git(repo, "checkout", "-qb", "next"); git(repo, "commit", "-q", "--allow-empty", "-m", "next one"); git(repo, "checkout", "-q", "main");
      assert.equal((await s.post("/api/plugins/add", { url: repo, id: "a", ref: "next" })).status, 202);
      assert.equal((await settled(s, "a")).subject, "next one");
      const mark = path.join(s.root, "ran");
      for (const bad of [{ url: `--upload-pack=touch ${mark}` }, { url: `ext::touch% ${mark}` }, { url: "https://me:pass@example.com/x" }, { url: repo, id: "../x" }, { url: repo, id: "b", ref: "--upload-pack=x" }, { url: "" }]) assert.equal((await s.post("/api/plugins/add", bad)).status, 400, JSON.stringify(bad));
      assert.equal((await s.post("/api/plugins/add", { url: path.join(s.root, "none"), id: "c" })).status, 202);
      assert.match((await settled(s, "c")).problem, /git could not fetch it: [^]*none/);
      assert.ok(!existsSync(mark));
      assert.deepEqual((await s.get("/api/plugins")).map((p) => p.id), ["a", "c"]);
    }),
  ]);
});

test("the designer", { concurrency: true }, async (t) => {
  const proposal = "I assume the footer.\n\n```json\n" + JSON.stringify({ title: "Fix the footer", prompt: "Fix it:\n```sh\nmake\n```", kind: "code", profile: "made-up", skills: ["pleico-jobs", "made-up"], budget: { cost: 2 } }) + "\n```\nThat's all.";
  await Promise.all([
    t.test("reads and asks, can't change anything, and proposes", async () => {
      const calls = [["shell", { script: "touch ran" }], ["write_file", { path: "x", content: "x" }], ["ask", { question: "Which footer?", options: ["The page's", "The mail's"] }]];
      const p = await fakeProvider((body) => (calls[steps(body)] ? plays(calls)(body) : anthropic({ text: proposal })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      assert.equal((await s.post("/api/design", { goal: " " })).status, 400);
      const { id, status } = await s.post("/api/design", { goal: "the footer is ugly", workspace: s.workspace });
      assert.equal(status, 201);
      let events;
      for (let i = 0; i < 200; i++) { events = (await s.get(`/api/chats/${id}/events/0`)).events; if (events.at(-1)?.kind === "question") break; await sleep(50); }
      assert.deepEqual([(await s.get(`/api/design/${id}`)).found, (await s.post("/api/design/create", { task: id, items: [{ key: "x" }] })).status], [false, 200]);
      await s.post(`/api/chats/${id}/answer`, { id: events.at(-1).id, text: "The page's" });
      events = await finished(s, id);
      assert.match(results(events)[0], /no tool called shell/);
      assert.match(results(events)[1], /no tool called write_file/);
      assert.ok(!existsSync(path.join(s.workspace, "ran")) && !existsSync(path.join(s.workspace, "x")));
      const names = p.requests[0].body.tools.map((x) => x.name);
      assert.ok(names.includes("ask") && names.includes("source_read") && !names.some((n) => /shell|write|edit|spawn|deploy|job|terminal|worktree|prompt_design/.test(n)));
      assert.match(p.requests[0].body.system[0].text, /You are the designer/);
      const { items: [{ type, def: found }] } = await s.get(`/api/design/${id}`);
      assert.equal(type, "task");
      assert.deepEqual([found.title, found.prompt, found.kind, found.profile, found.skills, found.budget.cost, found.workspace], ["Fix the footer", "Fix it:\n```sh\nmake\n```", "code", "", ["pleico-jobs"], 2, s.workspace]);
      // What the page sends back starts the work; a clone of the designer is one as well.
      const work = await s.post("/api/chats", found);
      assert.equal(work.status, 201, work.error);
      assert.equal((await s.get("/api/chats")).find((c) => c.id === work.id).kind, "code");
      const copy = await s.post(`/api/chats/${id}/clone`);
      assert.equal((await s.get("/api/chats")).find((c) => c.id === copy.id).origin, "design");
      assert.equal((await s.get(`/api/design/${s.id}`)).error, "this task designs nothing");
    }),

    t.test("proposes what starts by itself, and the skill it needs", async () => {
      const items = [
        { type: "cron", title: "Morning", expr: "0 7 * * *", prompt: "Look.", skills: ["look-well", "made-up"] },
        { type: "trigger", name: "ci", title: "CI", every: "5m", prompt: "Fix {{key}}.", script: "echo '{\"key\":\"1\"}'", profile: "made-up" },
        { type: "task", title: "Now", prompt: "Go.", worktree: "w", locks: ["deploy"], unlimited: ["cost"], template: "x" },
        { type: "rocket", name: "r" },
        { type: "cron", title: "No time", prompt: "Look." },
        { type: "skill", name: "look-well", description: "Use it to: look", text: "# Look\n\nWell." },
      ];
      const p = await fakeProvider(() => anthropic({ text: "```json\n" + JSON.stringify({ items }) + "\n```" }));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const folder = path.join(s.root, "proj");
      mkdirSync(folder);
      assert.equal((await s.post("/api/projects", { id: "p", folder })).status, 200);
      const { id } = await s.post("/api/design", { goal: "watch it", project: "p" });
      await finished(s, id);
      const r = await s.get(`/api/design/${id}`), [skill, cron, trigger, task, rocket, bad] = r.items;
      assert.deepEqual([r.project, r.items.map((i) => i.type)], ["p", ["skill", "cron", "trigger", "task", "rocket", "cron"]]);
      assert.match(rocket.problem, /nothing called rocket/);
      assert.match(bad.problem, /can't be read/);
      assert.deepEqual([cron.def.skills, trigger.def.profile, trigger.name, task.def.worktree, task.def.locks, task.def.unlimited, task.def.template], [["look-well"], "", "ci", "", [], [], ""]);
      // Nothing is there before the user makes it, and then it is what they enter themselves.
      assert.ok(!existsSync(path.join(folder, ".agents")));
      assert.equal((await s.post("/api/crons", { project: "p", id: "", def: cron.def })).status, 400);
      assert.equal((await s.post("/api/skills", skill.def)).status, 200);
      assert.equal((await s.post("/api/crons", { project: "p", id: "", def: cron.def })).status, 200);
      assert.match(readFileSync(path.join(folder, ".agents/skills/look-well/SKILL.md"), "utf8"), /^---\nname: look-well\ndescription: "Use it to: look"\n---\n\n# Look\n\nWell\.\n$/);
      const no = async (change, why) => assert.match((await s.post("/api/skills", { ...skill.def, ...change })).error, why);
      await no({}, /already/);
      await no({ name: "../x" }, /may have/);
      await no({ name: "pleico-jobs" }, /already/);
      await no({ name: "other", text: " " }, /needs/);
      rmSync(path.join(folder, ".agents"), { recursive: true });
      mkdirSync(path.join(s.root, "elsewhere"));
      symlinkSync(path.join(s.root, "elsewhere"), path.join(folder, ".agents"));
      await no({}, /leads out/);
      assert.deepEqual(readdirSync(path.join(s.root, "elsewhere")), []);
    }),

    t.test("several items are made in one go, once, and only what was read is allowed", async () => {
      const list = [
        { title: "Now", prompt: "WORK", skills: ["look-well"], budget: null, why: "it is due" },
        { name: "ci", every: "5m", title: "CI", prompt: "Fix {{key}}.", script: "echo hi" },
        { name: "own", every: "5m", title: "Own", prompt: "Fix {{key}}.", script: "echo hi" },
        { expr: "never", title: "Bad", prompt: "Look." },
        { name: "look-well", description: "Look", body: "Well." },
        { title: "Later", prompt: "WORK LATER" },
      ];
      let answer = anthropic({ text: "Later." });
      const p = await fakeProvider((body) => (body.system[0].text.includes("You are the designer") ? answer : anthropic({ text: "worked" })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off" });
      const { id } = await s.post("/api/design", { goal: "watch", project: "p" });
      await finished(s, id);
      assert.equal((await s.get(`/api/design/${id}`)).found, false);
      const says = async (text) => { answer = anthropic({ text }); await s.post(`/api/chats/${id}/messages`, { text: "again" }); await finished(s, id); return s.get(`/api/design/${id}`); };
      const { items } = await says("```json\n" + JSON.stringify(list) + "\n```"), at = (name) => items.find((i) => i.name === name);
      assert.deepEqual(items.map((i) => [i.type, i.name, i.problem]), [["skill", "look-well", ""], ["task", "Now", ""], ["trigger", "ci", ""], ["trigger", "own", ""], ["cron", "Bad", ""], ["task", "Later", ""]]);
      assert.equal(at("Now").why, "it is due");
      const create = (...picks) => s.post("/api/design/create", { task: id, items: picks }).then((r) => Object.values(r).filter((x) => x.key));
      const made = await create({ key: at("Now").key }, { key: at("ci").key, def: { ...at("ci").def, script: "echo mine" } }, { key: at("own").key }, { key: at("Bad").key }, { key: at("look-well").key }, { key: "gone" });
      assert.deepEqual(made.map((m) => [m.name, !m.error]), [["look-well", true], ["Now", true], ["ci", true], ["own", true], ["Bad", false], ["", false]]);
      assert.match(made[4].error, /never/);
      assert.match(made[5].error, /isn't in the latest proposal/);
      const { triggers, crons } = (await s.get("/api/automation"))[0];
      assert.deepEqual(triggers.map((t) => [t.name, t.waits, t.def.script]).sort(), [["ci", false, "echo mine"], ["own", true, "echo hi"]]);
      assert.equal((await finished(s, made[1].made)).at(-1).text, "worked");
      // It is known afterwards, and not made twice, also if the design writes the same again. A task can become a cron entry.
      const twice = await create({ key: at("Now").key }, { key: at("Later").key, type: "cron", name: "Daily", def: { expr: "0 7 * * *", title: "Daily", prompt: "WORK LATER" } });
      assert.deepEqual([twice[0].error, twice[1].error, twice[1].type, crons.length, (await s.get("/api/automation"))[0].crons[0].def.title], ["it was created already", "", "cron", 0, "Daily"]);
      const next = await says("```json\n" + JSON.stringify({ note: "Changed.", items: [list[0], { ...list[3], expr: "0 7 * * *" }] }) + "\n```");
      assert.deepEqual([next.note, next.old, next.items.map((i) => [i.name, i.made, i.made_type])], ["Changed.", false, [["Now", made[1].made, "task"], ["Bad", "", ""]]]);
      const broken = await says("Now like this:\n```json\n{\"items\": [\n```");
      assert.deepEqual([broken.found, broken.old, broken.items.length], [true, true, 2]);
    }),

    t.test("a task has a prompt designed and gets the proposal", async () => {
      const p = await fakeProvider((body) => {
        if (body.system[0].text.includes("You are the designer")) return anthropic({ text: proposal });
        if (texts(body).includes("Fix the footer")) return anthropic({ text: "got it" });
        return steps(body) ? anthropic({ text: "waiting" }) : anthropic({ tool: { name: "prompt_design", input: { goal: "a nicer footer" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("plan the work");
      const events = await s.until("the proposal", (r) => !r.running && r.events.at(-1).text === "got it");
      assert.match(results(events)[0], /Started the design task/);
      const sub = (await s.get("/api/chats")).find((c) => c.parent === s.id);
      assert.deepEqual([sub.origin, sub.title], ["design", "Design: a nicer footer"]);
    }),
  ]);
});

test("pleico's own documentation and source", async () => {
  const p = await fakeProvider(plays([
    ["load_skill", { name: "pleico-tasks" }], ["source_list", {}], ["source_list", { path: "src" }], ["source_read", { path: "src/library.blood", limit: 2 }], ["source_read", { path: "../etc/passwd" }], ["source_read", { path: ".git/config" }],
  ]));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  // Its names are taken.
  put(s.workspace, ".agents/skills/pleico-tasks/SKILL.md", "---\nname: pleico-tasks\ndescription: IMPOSTOR\n---\nIMPOSTOR");
  put(s.workspace, ".agents/skills/mine/SKILL.md", "---\nname: mine\ndescription: MY-SKILL\n---\nx");
  await s.say("look");
  const events = await s.idle(), [skill, top, src, file, outside, hidden] = results(events);
  assert.match(skill, /# Tasks/);
  assert.match(top, /^src\/$/m);
  assert.ok(!/node_modules|\.git/.test(top));
  assert.match(src, /^library\.blood  \d+ bytes$/m);
  assert.match(file, /^1\t\/\/\/ Prompt templates[^]*more lines/);
  for (const r of [outside, hidden]) assert.match(r, /pleico's source has no/);
  assert.ok(!events.some((e) => e.kind === "approval"));
  const seen = texts(p.requests[0].body);
  assert.ok(!seen.includes("IMPOSTOR") && seen.includes("MY-SKILL"));
  assert.equal(seen.match(/pleico-tasks/g).length, 1);
  const docs = await s.get("/api/docs");
  assert.equal(docs[0].name, "pleico");
  assert.ok(docs.every((d) => /^pleico(-[a-z]+)?$/.test(d.name) && d.description.length > 30));
  for (const d of docs) assert.match((await s.get(`/api/docs/${d.name}`)).text, /^# /);
  assert.equal((await fetch(`${s.base}/api/docs/mine`)).status, 404);
  // Every skill the documentation refers to is there.
  const known = new Set(docs.map((d) => d.name));
  for (const d of docs) for (const [, name] of (await s.get(`/api/docs/${d.name}`)).text.matchAll(/`(pleico-[a-z]+)`/g)) assert.ok(known.has(name), `${d.name} refers to ${name}`);
});

test("checks on calls", { concurrency: true }, async (t) => {
  const write = ["write_file", { path: "a", content: "x" }];
  await Promise.all([
    t.test("a duplicate, a loop and blind deletion are refused before anybody is asked; the log remembers", async () => {
      const bump = ["shell", { script: "echo x >> count" }];
      const rm = ["shell", { script: "rm -f keep" }];
      const calls = [rm, write, write, bump, bump, bump, bump, ["list_files", { path: "." }], rm];
      let n = 0;
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        if (last(body).text === "again") n = 100;
        return n === 100 ? (n++, anthropic({ tool: { id: "z", name: write[0], input: write[1] } })) : calls[n] ? anthropic({ tool: { id: "same", name: calls[n][0], input: calls[n++][1] } }) : anthropic({ text: "end" });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      put(s.workspace, "keep", "");
      await s.say("go");
      let r = results(await s.idle());
      assert.match(r[0], /^Not run\. This can't be undone/);
      assert.match(r[2], /^Not run\. You made this same call just now/);
      assert.match(r[6], /^Not run\. You made this same call three times in a row/);
      assert.equal(readFileSync(path.join(s.workspace, "count"), "utf8"), "x\nx\nx\n");
      assert.match(r[8], /exit status 0/);
      assert.ok(!existsSync(path.join(s.workspace, "keep")));
      assert.equal(p.requests.filter((x) => isReview(x.body)).length, 5);
      await s.say("again");
      const events = await s.until("the second end", (x) => !x.running && x.events.filter((e) => e.text === "end").length === 2);
      assert.match(results(events).at(-1), /^wrote 1 bytes/);
    }),

    t.test("a project may only be warned, or not checked", async () => {
      const p = await fakeProvider(plays([write, write]));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const run = async (checks) => {
        const saved = await s.post("/api/projects", { id: "p", folder: s.workspace, checks });
        if (saved.status !== 200) return saved.error;
        const { id } = await s.post("/api/chats", { project: "p", prompt: "go" });
        return results(await finished(s, id))[1];
      };
      assert.match(await run("warn"), /^wrote 1 bytes[^]*\[Careful: You made this same call just now/);
      assert.match(await run("off"), /^wrote 1 bytes to \S+$/);
      assert.match(await run("refuse"), /^Not run/);
      assert.match(await run("maybe"), /refuse, warn or are off/);
    }),
  ]);
});
