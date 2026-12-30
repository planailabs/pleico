// The command line, against the real binary: without a server, with one, and with the Node service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeMcp } from "../claude-service/fakes.mjs";
import { anthropic, cleanups, fakeProvider, isReview, pleico, sleep, start, startService, verdict } from "./helpers.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const put = (dir, file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };

async function wait(what, f) {
  for (let i = 0; i < 300; i++) { const r = await f(); if (r) return r; await sleep(50); }
  assert.fail(`timed out waiting for ${what}`);
}

/** The command line on a state folder: `ok` gives what a command prints, `no` checks how one fails. */
function shell(state, env = {}, cwd = undefined) {
  const run = (args, input = "") => pleico(state, args, { env, cwd, input: typeof input === "string" ? input : JSON.stringify(input) });
  const ok = async (args, input) => { const r = await run(args, input); assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}${r.out}`); return r.out.trim(); };
  const json = async (...args) => JSON.parse(await ok([...args, "--json"]));
  const no = async (args, says, code = 1, input = "") => {
    const r = await run(args, input);
    assert.equal(r.code, code, `${args.join(" ")}: ${r.err}${r.out}`);
    assert.match(r.err + r.out, says, args.join(" "));
    return r;
  };
  return { run, ok, json, no, env: { PATH: process.env.PATH, HOME: path.dirname(state), PLEICO_DATA: state, ...env } };
}

/** A state folder with the project `p` in a git repository, and no server. */
async function alone(env = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-cli-")), work = path.join(root, "work"), state = path.join(root, "state");
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  mkdirSync(work);
  git(work, "init", "-q");
  put(work, "a.txt", "one\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "first");
  const c = shell(state, { PLEICO_PORT: "1", ...env }, work);
  await c.ok(["project", "add", "p", work]);
  await c.ok(["project", "set", "p", "devshell=off"]);
  return { ...c, root, work, state };
}

/** A server with the project `p` on its workspace. */
async function served(answer = () => anthropic({ text: "ok" }), env = {}) {
  const p = await fakeProvider((body) => (isReview(body) ? verdict("ask") : answer(body)));
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...env });
  const c = shell(env.PLEICO_DATA ?? path.join(s.root, "state"), { PLEICO_PORT: new URL(s.base).port, ...env }, s.workspace);
  await c.ok(["project", "add", "p", s.workspace]);
  await c.ok(["project", "set", "p", "devshell=off"]);
  return { ...s, ...c, requests: p.requests };
}

test("without a server", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a task may not use any of it", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "pleico-cli-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const c = shell(path.join(root, "state"), { PLEICO_TASK: "c1" });
      const all = ["passwd", "config", "status", "search x", "secret get X", "secret list", "mcp list", "cron list", "trigger allow x --project p --yes", "service allow x --project p --yes", "kill --all", "worktree list", "sync list", "lock list", "template list", "plugin add /x", "memory list", "notify list", "task allow c1 --yes", "task transcript c1", "project set p default_action=allow", "token add x"];
      await Promise.all(all.map((v) => c.no(v.split(" "), /command line is for the user/)));
    }),

    t.test("project settings by name", async () => {
      const c = await alone();
      await c.ok(["project", "set", "p", "merge=approve", "budget.cost=2.5", "name=A = B", 'env=[{"name":"X","value":"1"}]', "max_tasks=3"]);
      const p = await c.json("project", "show", "p");
      assert.deepEqual([p.merge, p.budget.cost, p.name, p.env, p.max_tasks, p.devshell], ["approve", 2.5, "A = B", [{ name: "X", value: "1" }], 3, "off"]);
      const shown = await c.ok(["project", "show", "p"]);
      assert.match(shown, /^merge=approve$/m);
      // What it prints is what it takes.
      await c.ok(["project", "set", "p", ...shown.split("\n")]);
      assert.deepEqual(await c.json("project", "show", "p"), p);
      await Promise.all([
        c.no(["project", "set", "p", "merge=never"], /review, approve or auto/),
        c.no(["project", "set", "p", "max_tasks=many"], /max_tasks is a number/),
        c.no(["project", "set", "p", "max_tasks=-1"], /doesn't fit/),
        c.no(["project", "set", "p", "marge=auto"], /no setting called marge.*merge/),
        c.no(["project", "set", "p", "id=q"], /keeps its id/),
        c.no(["project", "set", "p", "merge"], /NAME=VALUE/),
        c.no(["project", "set", "p"], /NAME=VALUE/),
        c.no(["project", "set", "q", "merge=auto"], /no project called q/),
        c.no(["project", "show", "q"], /no project called q/),
      ]);
      assert.deepEqual(await c.json("project", "show", "p"), p);
    }),

    t.test("secrets come from standard input, and are shown only when asked for", async () => {
      const c = await alone();
      await c.ok(["secret", "set", "API_KEY"], "shared-value\n");
      await c.ok(["secret", "set", "API_KEY", "--project", "p"], "own-value");
      await c.ok(["secret", "set", "OTHER"], "-----BEGIN-----\nline\n-----END-----\n");
      assert.equal(await c.ok(["secret", "get", "API_KEY"]), "shared-value");
      assert.equal(await c.ok(["secret", "get", "API_KEY", "--project", "p"]), "own-value");
      assert.deepEqual((await c.json("secret", "list")).map((s) => [s.name, s.project]), [["API_KEY", ""], ["OTHER", ""], ["API_KEY", "p"]]);
      assert.deepEqual((await c.json("secret", "list", "--project", "p")).map((s) => [s.name, s.project]), [["API_KEY", "p"], ["OTHER", ""]]);
      assert.ok(!(await c.ok(["secret", "list"])).includes("value"));
      await c.ok(["secret", "remove", "API_KEY", "--project", "p"]);
      await Promise.all([
        c.no(["secret", "get", "API_KEY", "--project", "p"], /no secret of its own called API_KEY/),
        c.no(["secret", "remove", "NONE"], /no secret called NONE for every project/),
        c.no(["secret", "set", "PATH"], /can't be a secret/, 1, "whatever"),
        c.no(["secret", "set", "SHORT"], /at least 4/, 1, "abc"),
        c.no(["secret", "set", "X_KEY", "--project", "q"], /no project called q/, 1, "whatever"),
        c.no(["secret", "set", "X_KEY", "a-value"], /a-value/, 2),
      ]);
    }),

    t.test("memory and templates", async () => {
      const c = await alone();
      await c.ok(["memory", "write", "topics/build.md", "--project", "p", "--about", "How to build"], "Use make.\n");
      await c.ok(["memory", "write", "me.md"], "Likes tea.");
      assert.deepEqual(await c.json("memory", "list", "--project", "p"), [{ file: "topics/build.md", about: "How to build" }]);
      assert.equal(await c.ok(["memory", "list"]), "me.md");
      assert.equal(await c.ok(["memory", "read", "topics/build.md", "--project", "p"]), "Use make.");
      await c.ok(["memory", "remove", "me.md"]);
      put(c.work, ".agents/templates/fix.md", "---\ndescription: Fix a thing\nfields:\n  - name: what\n    required: true\n---\nFix {{what}}.");
      put(c.work, ".agents/templates/bad.md", "---\nnonsense: 1\n---\nx");
      assert.deepEqual((await c.json("template", "list", "--project", "p")).map((t) => [t.name, !!t.problem]), [["bad", true], ["fix", false]]);
      assert.match(await c.ok(["template", "list", "--project", "p"]), /bad {2}broken: .*nonsense[^]*fix {2}Fix a thing {2}\(project\)/);
      assert.equal((await c.json("template", "show", "fix", "--project", "p")).fields[0].name, "what");
      assert.match(await c.ok(["template", "show", "fix", "--project", "p"]), /Fix \{\{what\}\}/);
      await Promise.all([
        c.no(["memory", "read", "me.md"], /no me\.md in the global memory/),
        c.no(["memory", "remove", "me.md"], /no me\.md/),
        c.no(["memory", "write", "../x.md"], /relative path/, 1, "x"),
        c.no(["template", "show", "fix"], /no template called fix/),
        c.no(["task", "start", "--template", "fix", "--project", "p"], /needs a value for "what"/),
        c.no(["task", "start", "--template", "fix", "--project", "p", "--value", "that=x"], /no field that/),
        c.no(["task", "start", "--template", "fix", "--project", "p", "--value", "what"], /NAME=VALUE/),
        c.no(["task", "start"], /PROMPT/, 2),
      ]);
    }),

    t.test("cron entries", async () => {
      const c = await alone();
      const def = { expr: "0 3 * * *", title: "Nightly", prompt: "look around" };
      const added = await c.run(["cron", "add", "--project", "p"], def);
      assert.equal(added.code, 0, added.err);
      assert.match(added.err, /No server answers at .* waits until `pleico up` runs/);
      const id = added.out.trim();
      put(c.work, "cron.json", JSON.stringify({ ...def, title: "Weekly", expr: "0 3 * * 1" }));
      assert.equal(await c.ok(["cron", "add", "cron.json", "--project", "p", "--replace", id]), id);
      assert.deepEqual((await c.json("cron", "list")).map((x) => [x.project, x.id, x.def.title, x.enabled]), [["p", id, "Weekly", true]]);
      await c.ok(["cron", "off", id, "--project", "p"]);
      assert.match(await c.ok(["cron", "list", "--project", "p"]), /Weekly {2}switched off$/);
      await c.ok(["cron", "on", id, "--project", "p"]);
      // It makes the task, which starts with the server.
      const ran = await c.run(["cron", "run", id, "--project", "p"]);
      assert.match(ran.err, /No server/);
      assert.equal((await c.json("task", "show", ran.out.trim())).origin, `cron:${id}`);
      await Promise.all([
        c.no(["cron", "add", "--project", "p"], /not a cron expression/, 1, { ...def, expr: "never" }),
        c.no(["cron", "add", "--project", "p"], /"budget\.money" can't be set/, 1, { ...def, budget: { money: 1 } }),
        c.no(["cron", "add", "--project", "p"], /no definition/, 1, "not json"),
        c.no(["cron", "add", "gone.json", "--project", "p"], /gone\.json can't be read/),
        c.no(["cron", "add"], /--project/, 2, def),
        c.no(["cron", "run", "r1", "--project", "p"], /no such cron entry/),
      ]);
      await c.ok(["cron", "remove", id, "--project", "p"]);
      assert.deepEqual(await c.json("cron", "list", "--project", "p"), []);
    }),

    t.test("triggers and services: what the repository brings runs only once it was shown and allowed", async () => {
      const c = await alone();
      put(c.work, ".agents/triggers/ci/TRIGGER.md", "---\nevery: 1h\ntitle: CI\n---\nFix it.");
      put(c.work, ".agents/triggers/ci/run", "echo one\r\necho \u001b[2Khidden\n");
      put(c.work, ".agents/services/web/SERVICE.md", "---\nhealth: \"true\"\n---\nA note");
      put(c.work, ".agents/services/web/run", "exec sleep 100\n");
      const at = ["--project", "p"];
      const trigger = async () => (await c.json("trigger", "list", ...at)).find((t) => t.name === "ci");
      const service = async () => (await c.json("service", "list", ...at)).find((t) => t.name === "web");
      assert.equal((await trigger()).waits, true);
      // Nobody is there to say yes.
      const shown = await c.no(["trigger", "allow", "ci", ...at], /repeat the command with --yes/, 3);
      assert.match(shown.out, /Prompt:\n {4}Fix it\.\n\nScript:\n {4}echo one<000d>\n {4}echo <001b>\[2Khidden/);
      assert.equal((await trigger()).waits, true);
      await c.no(["service", "allow", "web", ...at], /Health check:\n {4}true\n\nScript:\n {4}exec sleep 100|--yes/, 3);
      assert.equal((await service()).approved, "");
      await c.no(["trigger", "run", "ci", ...at], /no server answers/);

      await c.ok(["trigger", "allow", "ci", "--yes", ...at]);
      await c.ok(["service", "allow", "web", "--yes", ...at]);
      assert.equal((await trigger()).waits, false);
      assert.equal((await service()).approved, (await service()).digest);
      // It holds for this text only.
      put(c.work, ".agents/triggers/ci/run", "echo two\n");
      put(c.work, ".agents/services/web/run", "exec sleep 200\n");
      assert.equal((await trigger()).waits, true);
      assert.notEqual((await service()).approved, (await service()).digest);
      assert.match((await c.run(["trigger", "on", "ci", ...at])).err, /pleico trigger allow ci/);
      assert.match((await c.run(["service", "start", "web", ...at])).err, /pleico service allow web/);
      await c.ok(["trigger", "add", "ci", "--replace", ...at], { every: "2h", title: "CI", prompt: "Fix it.", script: "echo three" });
      assert.deepEqual([(await trigger()).waits, (await trigger()).source, readFileSync(path.join(c.work, ".agents/triggers/ci/run"), "utf8")], [false, "repo", "echo three"]);

      const hook = { mode: "webhook", title: "Hook", prompt: "Look" };
      await c.ok(["trigger", "add", "hook", ...at], hook);
      await c.no(["trigger", "add", "hook", ...at], /--replace/, 1, hook);
      await c.ok(["trigger", "add", "hook", "--replace", ...at], { ...hook, title: "Other" });
      assert.match(await c.ok(["trigger", "show", "hook", ...at]), /"title": "Other"[^]*\(none: the body of the call is the event\)[^]*It is on\./);
      const secret = await c.ok(["trigger", "secret", "hook", ...at]);
      const next = await c.ok(["trigger", "secret", "hook", "--new", ...at]);
      assert.ok(secret.length > 20 && next.length > 20 && next !== secret);
      assert.equal(await c.ok(["trigger", "secret", "hook", ...at]), next);
      assert.equal(await c.ok(["trigger", "secret", "hook", "--own", ...at], "sender-has-it\n"), "sender-has-it");
      assert.equal((await c.json("trigger", "show", "hook", ...at)).secret, undefined);
      await c.ok(["trigger", "off", "hook", ...at]);
      assert.match(await c.ok(["trigger", "list"]), /hook {2}webhook {2}Other {2}switched off {2}\[p\]/);
      await c.ok(["trigger", "remove", "hook", ...at]);

      // The same by options, with texts from files, and with a file beside them.
      put(c.root, "look.sh", "#!/usr/bin/env python3\nprint('hi')\n");
      put(c.root, "prompt.md", "Fix {{key}}\n");
      await c.ok(["trigger", "add", "look", "--every", "5m", "--script-file", "../look.sh", "--title", "CI {{key}}", "--prompt-file", "../prompt.md", "--timeout", "90", "--lock", "deploy", "--no-devshell", ...at]);
      const ci = async () => (await c.json("trigger", "list", ...at)).find((t) => t.name === "look");
      const made = await ci();
      assert.deepEqual([made.def.mode, made.def.every, made.def.script, made.def.prompt, made.def.timeout, made.def.locks, made.def.devshell, made.waits], ["poll", "5m", "#!/usr/bin/env python3\nprint('hi')\n", "Fix {{key}}\n", 90, ["deploy"], false, false]);
      put(c.root, "ci.json", JSON.stringify(made.def));
      await c.ok(["trigger", "add", "look", "../ci.json", "--replace", "--cron", "0 7 * * *", "--tz", "UTC", ...at]);
      const { def } = await ci();
      assert.deepEqual([def.every, def.cron, def.timeout], ["", "0 7 * * *", 90]);
      await c.no(["trigger", "add", "ci2", "--script", "x", "--script-file", "../look.sh", "--title", "T", "--prompt", "P", "--every", "5m", ...at], /not both/);
      await c.ok(["service", "add", "--name", "side", "--script", "exec sleep 100", "--health", "true", "--interval", "5", ...at]);
      const side = (await c.json("service", "list", ...at)).find((d) => d.name === "side");
      assert.deepEqual([side.script, side.health, side.interval, side.ready_timeout], ["exec sleep 100", "true", 5, 60]);
      await c.ok(["service", "remove", "side", ...at]);
      await c.ok(["trigger", "remove", "look", ...at]);
      await c.ok(["service", "add", ...at], { name: "db", script: "exec sleep 100", notes: "The database" });
      await c.no(["service", "add", ...at], /--replace/, 1, { name: "db", script: "x" });
      assert.match(await c.ok(["service", "show", "db", ...at]), /Script:\nexec sleep 100\n\nNotes:\nThe database/);
      assert.equal(await c.ok(["service", "logs", "db", ...at]), "(no output yet)");
      await c.ok(["service", "remove", "db", ...at]);
      await Promise.all([
        c.no(["trigger", "secret", "ci", ...at], /only a webhook/),
        c.no(["trigger", "allow", "nope", "--yes", ...at], /no trigger called nope/),
        c.no(["trigger", "add", "x", ...at], /"evry" can't be set/, 1, { ...hook, evry: "5m" }),
        c.no(["service", "stop", "db", ...at], /no service called db/),
        c.no(["service", "add", ...at], /no definition/, 1, { name: "y" }),
        c.no(["service", "list", "--project", "q"], /no project called q/),
      ]);
      await c.ok(["trigger", "remove", "ci", ...at]);
      await c.ok(["service", "remove", "web", ...at]);
      assert.deepEqual([await trigger(), await service(), existsSync(path.join(c.work, ".agents/triggers/ci")), existsSync(path.join(c.work, ".agents/services/web"))], [undefined, undefined, false, false]);
    }),

    t.test("worktrees", async () => {
      const c = await alone(), at = ["--project", "p"];
      await c.ok(["worktree", "add", "long", "--branch", "long-work", "--exclusive", ...at]);
      const [w] = await c.json("worktree", "list", ...at);
      assert.deepEqual([w.project, w.name, w.branch, w.base, w.exclusive], ["p", "long", "long-work", "main", true]);
      await c.no(["worktree", "merge", "long", ...at], /nothing to merge/);
      put(w.path, "b.txt", "two\n");
      git(w.path, "add", "-A");
      git(w.path, "commit", "-qm", "second");
      assert.match(await c.ok(["worktree", "diff", "long", ...at]), /\+two/);
      assert.match(await c.ok(["worktree", "list"]), /long {2}long-work {2}1 commits ahead of main, 0 behind, one task at a time .*\[p\]/);
      const { task: worker } = await c.json("task", "start", "x", "--project", "p", "--worktree", "long", "--title", "In the tree");
      assert.match(await c.ok(["worktree", "status", "long", ...at]), new RegExp(`^long {2}long-work {2}1 commits ahead of main[^\\n]*\\nIt goes back to main\\.[^\\n]*\\n {2}${worker} {2}\\w+ {2}In the tree$`));
      assert.equal((await c.json("worktree", "status", "long", ...at)).tasks[0].id, worker);
      await c.ok(["task", "cancel", worker]);
      await c.no(["worktree", "merge", "long", "--strategy", "magic", ...at], /merge, squash or rebase/);
      assert.equal(await c.ok(["worktree", "merge", "long", "--message", "Take the second\n\nWith its reasons", ...at]), git(c.work, "rev-parse", "--short", "HEAD"));
      assert.equal(git(c.work, "log", "-1", "--format=%B").trim(), "Take the second\n\nWith its reasons");
      await c.no(["worktree", "share", "long", "--exclusive", "--usual", ...at], /only one of the two/);
      await c.ok(["worktree", "share", "long", "--usual", ...at]);
      await c.ok(["project", "set", "p", "exclusive_worktrees=true"]);
      assert.deepEqual((await c.json("worktree", "list", ...at)).map((x) => [x.exclusive, x.follows]), [[true, true]]);
      assert.ok(existsSync(path.join(c.work, "b.txt")));
      put(w.path, "c.txt", "three\n");
      await c.no(["worktree", "remove", "long", ...at], /c\.txt[^]*--force/);
      await c.ok(["worktree", "remove", "long", "--force", ...at]);
      assert.ok(!existsSync(w.path));
      git(c.work, "worktree", "add", "-q", "-b", "mine", "../mine");
      await c.ok(["worktree", "adopt", "mine", "../mine", ...at]);
      assert.equal((await c.json("worktree", "list", ...at))[0].adopted, true);
      await c.no(["sync", "set", "enabled=true", "--worktree", "none", ...at], /no worktree called none/);
      await c.ok(["sync", "set", "strategy=merge", "every=30m", "--worktree", "mine", ...at]);
      assert.deepEqual((await c.json("sync", "list")).map((s) => [s.project, s.settings.place, s.branch, s.settings.strategy, s.settings.every, s.settings.enabled]), [["p", "", "main", "rebase", "15m", false], ["p", "mine", "mine", "merge", "30m", false]]);
      await c.ok(["worktree", "remove", "mine", ...at]);
      assert.ok(existsSync(path.join(c.root, "mine/a.txt")), "an adopted one's folder stays");
      await Promise.all([
        c.no(["worktree", "adopt", "x", "/no/such", ...at], /no folder/),
        c.no(["worktree", "diff", "x", ...at], /no worktree called x/),
        c.no(["sync", "set", "status=ok", ...at], /there are enabled/),
        c.no(["sync", "set", "strategy=force", ...at], /rebase, merge or ff-only/),
        c.no(["sync", "run", ...at], /no server answers/),
      ]);
    }),

    t.test("plugins, and what fails while fetching", async () => {
      const c = await alone(), repo = path.join(c.root, "pack.git");
      put(repo, "skills/tidy/SKILL.md", "---\nname: tidy\ndescription: Tidies\n---\nTidy up.");
      git(repo, "init", "-q");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "one");
      assert.equal(await c.ok(["plugin", "add", repo]), "pack");
      const [p] = await c.json("plugin", "list");
      assert.deepEqual([p.id, p.subject, p.parts[0].skills], ["pack", "one", ["tidy"]]);
      git(repo, "commit", "-qm", "two", "--allow-empty");
      assert.match(await c.ok(["plugin", "update", "pack"]), /^pack {2}updated \w+ → \w+$/);
      assert.match(await c.ok(["plugin", "list"]), /pack {2}.* two$/);
      await c.no(["plugin", "add", path.join(c.root, "gone")], /could not fetch it[^]*pleico plugin remove gone/);
      await c.no(["plugin", "update"], /gone: git could not fetch/);
      put(repo, "rules/tone.md", "Be brief.");
      put(repo, "beside/SKILL.md", "---\nname: beside\n---\nx");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "three");
      await c.ok(["plugin", "update", "pack"]);
      const rulesOff = async (...names) => { await c.ok(["plugin", "rules-off", "pack", ...names]); return (await c.json("plugin", "list")).find((x) => x.id === "pack"); };
      const off = await rulesOff("tone");
      assert.deepEqual([off.rules_off, off.parts[0].skills], [["tone"], ["tidy", "beside"]]);
      assert.deepEqual((await rulesOff()).rules_off, []);
      await c.no(["plugin", "rules-off", "pack", "nope"], /no rule called nope/);
      await c.ok(["plugin", "remove", "gone"]);
      assert.equal(await c.ok(["plugin", "update"]), "pack  nothing new");
      await Promise.all([
        c.no(["plugin", "add", repo], /already is a plugin called pack/),
        c.no(["plugin", "add", "ext::sh -c x"], /spaces/),
        c.no(["plugin", "update", "x"], /no plugin called x/),
      ]);
      await c.ok(["plugin", "remove", "pack"]);
      assert.deepEqual(await c.json("plugin", "list"), []);
    }),
  ]);
});

/** Which tool result, if any, the conversation ends with. */
const last = (body) => body.messages.at(-1).content.at(-1);

test("with a server", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a task from a template asks, and is answered, allowed, denied and read", async () => {
      const s = await served((body) => {
        const n = body.messages.filter((m) => m.role === "assistant").length;
        const tool = [
          { name: "ask", input: { question: "Which colour?", options: ["red", "blue"] } },
          { name: "shell", input: { script: "touch allowed" } },
          { name: "shell", input: { script: "touch denied" } },
        ][n];
        return tool ? anthropic({ tool: { id: `t${n}`, ...tool } }) : anthropic({ text: "The end." });
      });
      put(s.workspace, ".agents/templates/paint.md", "---\ntitle: Paint {{what}}\nfields:\n  - name: what\n---\nPaint the {{what}}.");
      put(s.workspace, ".agents/skills/brush/SKILL.md", "---\nname: brush\ndescription: Brushes\n---\nHold it well.");
      const id = await s.ok(["task", "start", "--project", "p", "--template", "paint", "--value", "what=shed = big", "--skill", "brush", "--lock", "paint"]);
      const asks = () => s.no(["task", "wait", id, "--timeout", "20"], /Needs you/, 3);
      assert.match((await asks()).out, /Paint shed = big[^]*question[^]*Which colour\?/);

      const locks = await s.json("lock", "list", "--project", "p");
      assert.deepEqual(locks.map((l) => [l.name, l.task, l.waits]), [["paint", id, false]]);
      assert.match(await s.ok(["lock", "list"]), /^paint: "Paint shed = big" .* holds it .*\[p\]$/);
      await s.no(["lock", "release", "other", "--project", "p"], /nobody holds/);
      await s.no(["lock", "release", "paint"], /global:paint/);
      await s.ok(["lock", "release", "paint", "--project", "p"]);
      assert.deepEqual(await s.json("lock", "list"), []);

      await s.no(["task", "allow", id, "--yes"], /doesn't wait for your word on a call/);
      await s.no(["task", "answer", id, " "], /empty/);
      await s.no(["task", "answer", id, "blue", "--request", "q1"], /called q1/);
      await s.ok(["task", "answer", id, "blue"]);
      await asks();
      const shown = await s.no(["task", "allow", id], /repeat the command with --yes/, 3);
      assert.match(shown.out, /touch allowed/);
      assert.ok(!existsSync(path.join(s.workspace, "allowed")));
      await s.ok(["task", "allow", id, "well then", "--yes"]);
      await wait("the comment", async () => /The user allowed this and says: well then/.test(await s.ok(["task", "transcript", id])));
      await wait("the second call", async () => (await s.json("task", "show", id)).requests[0]?.input.includes("touch denied"));
      const { requests: [r] } = await s.json("task", "show", id);
      await s.ok(["task", "deny", id, "not today", "--request", r.id]);
      await s.ok(["task", "wait", id, "--timeout", "20"]);
      assert.deepEqual([existsSync(path.join(s.workspace, "allowed")), existsSync(path.join(s.workspace, "denied"))], [true, false]);

      const all = await s.json("task", "transcript", id);
      assert.ok(all.some((e) => e.text.includes("Hold it well.")) && all.some((e) => e.kind === "user" && e.text === "Paint the shed = big."));
      assert.match(await s.ok(["task", "transcript", id]), /\[answer\] blue[^]*You: deny\. not today[^]*\[assistant\] The end\./);
      assert.match(await s.ok(["search", "THE END"]), new RegExp(`^${id} {2}done {2}Paint shed = big {2}\\[p\\]\\n {4}assistant: The end\\.`));
      assert.equal((await s.json("search", "user answered: BLUE", "--task", id)).tasks[0].id, id);
      await Promise.all([
        s.no(["task", "transcript", "c1"], /no task c1/),
        s.no(["task", "deny", id], /doesn't wait/),
        s.no(["search", " "], /what to look for/),
        s.no(["search", "x", "--task", "c1"], /no task c1/),
      ]);
      const none = await s.run(["search", "never said"]);
      assert.deepEqual([none.code, none.out, none.err], [0, "", "Nothing found.\n"]);
    }),

    t.test("a design becomes a trigger, which waits", async () => {
      const items = [{ type: "trigger", name: "ci", title: "CI", every: "5m", prompt: "Fix.", script: "echo hi" }, { type: "cron", title: "Daily", expr: "0 7 * * *", prompt: "Look." }];
      const s = await served(() => anthropic({ text: `\`\`\`json\n${JSON.stringify({ items })}\n\`\`\`` }));
      const id = await s.ok(["task", "design", "Watch the CI", "--project", "p"]);
      await s.ok(["task", "wait", id, "--timeout", "20"]);
      assert.match(await s.ok(["task", "proposal", id]), /^1\. trigger: ci\n[^]*echo hi[^]*\n2\. cron: Daily\n/);
      await s.no(["task", "proposal", id, "--start"], /choose one with --item/);
      await s.no(["task", "proposal", id, "--start", "--item", "3"], /there are 2 items/);
      assert.equal(await s.ok(["task", "proposal", id, "--start", "--item", "1"]), "ci");
      assert.equal((await s.json("trigger", "show", "ci", "--project", "p")).waits, true);
      await s.no(["task", "proposal", id, "--start", "--item", "1"], /already/);
      await s.ok(["task", "proposal", id, "--start", "--item", "2"]);
      assert.match(await s.ok(["cron", "list", "--project", "p"]), /Daily/);
      assert.match(await s.ok(["task", "proposal", id]), /^1\. trigger: ci \(created: ci\)/);
      await s.no(["task", "proposal", id, "--make", "all"], /nothing left to make/);
    }),

    t.test("several parts of a design are made, and one that fails is named", async () => {
      const items = [{ title: "One", prompt: "Do one." }, { expr: "never", title: "Two", prompt: "Look." }, { name: "ci", every: "5m", title: "CI", prompt: "Fix.", script: "echo hi" }];
      const s = await served(() => anthropic({ text: `\`\`\`json\n${JSON.stringify({ note: "Assumed much.", items })}\n\`\`\`` }));
      const id = await s.ok(["task", "design", "Much", "--project", "p"]);
      await s.ok(["task", "wait", id, "--timeout", "20"]);
      assert.match(await s.ok(["task", "proposal", id]), /^Assumed much\.\n\n1\. task: One/);
      await s.no(["task", "proposal", id, "--make", "1,4"], /"4" is not one of the 3 items/);
      await s.no(["task", "proposal", id, "--make", "1", "--start"], /give --make, or/);
      const r = await s.run(["task", "proposal", id, "--make", "all"]);
      assert.equal(r.code, 1);
      assert.match(r.out, /^task One: c\S+\ntrigger ci: ci\n$/);
      assert.match(r.err, /cron Two: .*never/);
      assert.equal((await s.json("trigger", "show", "ci", "--project", "p")).waits, true);
      await s.no(["task", "proposal", id, "--make", "1,3"], /already[^]*already/);
    }),

    t.test("a design becomes a task", async () => {
      const proposal = { title: "Better shed", prompt: "Paint it twice.", kind: "", profile: "", skills: [], budget: { tokens: 0, cost: 1, minutes: 0 } };
      const s = await served((body) => (JSON.stringify(body.messages).includes("Paint it twice.") ? anthropic({ text: "Painted." }) : anthropic({ text: `Here.\n\`\`\`json\n${JSON.stringify(proposal)}\n\`\`\`` })));
      const id = await s.ok(["task", "design", "A better shed", "--project", "p"]);
      await s.ok(["task", "wait", id, "--timeout", "20"]);
      assert.match(await s.ok(["task", "proposal", id]), /^1\. task: Better shed\n[^]*Paint it twice\.$/);
      assert.equal((await s.json("task", "proposal", id)).items[0].def.budget.cost, 1);
      const task = await s.ok(["task", "proposal", id, "--start"]);
      assert.match(await s.ok(["task", "wait", task, "--timeout", "20"]), /Better shed[^]*Painted\./);
      await s.no(["task", "proposal", task], /designs nothing/);
      await s.no(["task", "design", " "], /what you want done/);
    }),

    t.test("cron entries, triggers and sync run now, and say how it went", async () => {
      const s = await served(), at = ["--project", "p"];
      const cron = await s.ok(["cron", "add", ...at], { expr: "0 3 * * *", title: "Nightly", prompt: "look around" });
      const task = await s.ok(["cron", "run", cron, ...at]);
      await s.ok(["task", "wait", task, "--timeout", "20"]);

      await s.ok(["trigger", "add", "look", ...at], { cron: "0 3 * * *", title: "T {{key}}", prompt: "See", script: "echo '{\"key\":\"k1\"}'; echo looked" });
      assert.match(await s.ok(["trigger", "run", "look", ...at]), /looked[^]*k1: started task c[^]*\[ok\]/);
      await s.ok(["trigger", "add", "broken", ...at], { cron: "0 3 * * *", title: "T", prompt: "See", script: "echo oops; exit 3" });
      await s.no(["trigger", "run", "broken", ...at], /oops[^]*exit status 3/, 4);
      assert.match(await s.ok(["trigger", "show", "broken", ...at]), /failed: exit status 3:\n {4}oops/);

      const remote = path.join(s.root, "remote.git");
      git(s.root, "init", "-q", "--bare", remote);
      git(s.workspace, "init", "-q");
      await s.no(["sync", "run", ...at], /save them first/);
      git(s.workspace, "commit", "-qm", "first", "--allow-empty");
      await s.ok(["sync", "set", "strategy=rebase", ...at]);
      await s.no(["sync", "run", ...at], /error: there is no remote called origin/, 4);
      git(s.workspace, "remote", "add", "origin", remote);
      assert.match(await s.ok(["sync", "run", ...at]), /^ok: Pushed main as the new branch origin\/main/);
      assert.equal(git(remote, "rev-parse", "main"), git(s.workspace, "rev-parse", "HEAD"));
      assert.match(await s.ok(["sync", "list", ...at]), /\(folder\) {2}main {2}off {2}ok: Pushed/);
    }),

    t.test("a service starts, stops and shows its output", async () => {
      const s = await served(), at = ["--project", "p"];
      const status = (wanted) => wait(`the service to be ${wanted}`, async () => (await s.json("service", "list", ...at))[0].status === wanted);
      const added = await s.run(["service", "add", ...at], { name: "web", script: "echo up at $$; exec sleep 100", health: "true", interval: 1 });
      assert.deepEqual([added.code, added.err], [0, ""]);
      await status("up");
      const before = await s.ok(["service", "logs", "web", "--lines", "1", ...at]);
      assert.match(before, /^up at \d+$/);
      await s.ok(["service", "restart", "web", ...at]);
      await wait("another run", async () => { const now = await s.ok(["service", "logs", "web", ...at]); return now.startsWith("up at") && now !== before; });
      await s.ok(["service", "stop", "web", ...at]);
      await status("stopped");
      await s.ok(["service", "start", "web", ...at]);
      await status("up");
      await s.ok(["service", "remove", "web", ...at]);
      assert.deepEqual(await s.json("service", "list"), []);
    }),

    t.test("commands and terminals of tasks can be ended, some or all", async () => {
      const s = await served();
      const jobs = [];
      for (let i = 0; i < 3; i++) jobs.push((await s.post(`/api/chats/${s.id}/terminal`)).id);
      const over = async (id) => !["running"].includes((await s.get(`/api/jobs/${id}`)).state);
      await wait("the terminals", async () => (await Promise.all(jobs.map(over))).every((x) => !x));
      await s.no(["kill"], /name the jobs, or give --all/, 2);
      await s.no(["kill", "j1"], /j1/);
      await s.ok(["kill", jobs[0]]);
      await wait("the first to end", () => over(jobs[0]));
      assert.equal(await over(jobs[1]), false);
      const all = await s.run(["kill", "--all"]);
      assert.match(all.err, /Ended 2 commands\./);
      for (const id of jobs) await wait(`${id} to end`, () => over(id));
    }),

    t.test("a test notification goes through, or says why not", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "pleico-cli-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      put(dir, "apprise", `#!/bin/sh\nif [ -e "${dir}/broken" ]; then echo "no way through" >&2; exit 1; fi\necho "$@" >> "${dir}/log"\n`);
      chmodSync(path.join(dir, "apprise"), 0o755);
      const s = await served(undefined, { PATH: `${dir}:${process.env.PATH}` });
      for (const name of ["Phone", "Twin", "Twin"]) assert.equal((await s.post("/api/notifications/channel", { type: "apprise", name, target: "json://host/token123" })).status, 200);
      const listed = await s.ok(["notify", "list"]);
      assert.match(listed, /Phone {2}json:\/\/\*\*\* {2}everything/);
      assert.ok(!listed.includes("token123"));
      await s.ok(["notify", "test", "Phone"]);
      assert.match(readFileSync(path.join(dir, "log"), "utf8"), /A test from pleico/);
      put(dir, "broken", "");
      await s.no(["notify", "test", (await s.json("notify", "list"))[0].id], /didn't go through: apprise: no way through/);
      await s.no(["notify", "test", "Twin"], /several channels[^]*n\d+/);
      await s.no(["notify", "test", "Nobody"], /no channel called Nobody/);
    }),
  ]);
});

test("MCP servers, through the Node service", async () => {
  const env = await startService(), s = await served(undefined, env);
  const remote = { none: await fakeMcp("none"), bearer: await fakeMcp("bearer"), header: await fakeMcp("header"), oauth: await fakeMcp("oauth") };
  cleanups.push(() => { for (const m of Object.values(remote)) m.close(); });
  const program = [process.execPath, fileURLToPath(new URL("../claude-service/fakes.mjs", import.meta.url))];
  const server = async (name) => (await s.json("mcp", "list")).find((x) => x.name === name);
  await s.ok(["secret", "set", "MCP_KEY"], "sesame");

  assert.equal(await s.ok(["mcp", "add", "open", "--url", remote.none.url, "--description", "For echoes"]), "open has 2 tools.");
  await s.ok(["mcp", "add", "token", "--url", remote.bearer.url, "--bearer", "--project", "p"], "sesame\n");
  await s.ok(["mcp", "add", "head", "--url", remote.header.url, "--header", "X-Api-Key: Token $MCP_KEY"]);
  assert.equal(await s.ok(["mcp", "add", "local", "--env", "A=b", "--", ...program, "--project", "of its own"]), "local has 1 tools.");
  assert.deepEqual((await s.json("mcp", "list")).map((x) => [x.name, x.auth, x.project, x.tools.length]), [["head", "header", "", 2], ["local", "command", "", 1], ["open", "none", "", 2], ["token", "bearer", "p", 2]]);
  assert.match((await server("local")).command, /--project of its own$/);
  assert.match(await s.ok(["mcp", "list", "--project", "p"]), /token {2}http.* {2}2 tools {2}\[p\]/);

  // Changed, it keeps the token that nobody types, but only for its address.
  await s.ok(["mcp", "add", "token", "--replace", "--url", remote.bearer.url, "--bearer", "--description", "Mine", "--project", "p"], "\n");
  assert.deepEqual([(await server("token")).description, (await server("token")).phase], ["Mine", "ready"]);
  await s.no(["mcp", "add", "token", "--replace", "--url", remote.none.url, "--bearer"], /only for the old address/, 1, "\n");
  await s.no(["mcp", "add", "nobody", "--replace", "--url", remote.none.url], /no MCP server called nobody/);

  // The page to open comes at once; the command ends when the user is back.
  const signIn = async (...args) => {
    const p = spawn(process.env.PLEICO_BIN, ["mcp", ...args], { env: s.env, stdio: ["ignore", "pipe", "pipe"] });
    const ended = new Promise((r) => p.once("close", r));
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    const url = await wait("the page to open", () => out.split("\n")[1] !== undefined && out.split("\n")[0]);
    assert.match(new URL(url).searchParams.get("redirect_uri"), /^http:\/\/localhost:\d+\/oauth\/callback$/);
    assert.equal((await fetch(url)).status, 200);
    assert.deepEqual([await ended, out], [0, `${url}\nsigned has 2 tools.\n`], err);
    assert.match(err, /Open this page/);
  };
  await signIn("add", "signed", "--url", remote.oauth.url, "--oauth", "--scopes", "read");
  await signIn("sign-in", "signed");

  await s.ok(["mcp", "disable", "open"]);
  assert.match(await s.ok(["mcp", "list"]), /open {2}\S+ {2}off/);
  assert.equal(await s.ok(["mcp", "enable", "open"]), "open has 2 tools.");
  await s.ok(["mcp", "refresh", "open"]);
  remote.none.close();
  await s.no(["mcp", "refresh", "open"], /open: /);
  await s.ok(["mcp", "remove", "open"]);
  assert.equal(await server("open"), undefined);
  await Promise.all([
    s.no(["mcp", "add", "wrong", "--url", remote.bearer.url, "--bearer"], /refused the credentials/, 1, "open"),
    s.no(["mcp", "add", "head", "--url", remote.header.url], /already is a server called head/),
    s.no(["mcp", "add", "x", "--url", remote.header.url, "--header", "X-Api-Key: sesame"], /credential from a secret/),
    s.no(["mcp", "add", "x"], /either --url or/),
    s.no(["mcp", "add", "x", "--url", "http://x", "--", "sh"], /either --url or/),
    s.no(["mcp", "add", "x", "--url", "http://x", "--oauth", "--bearer"], /at most one/),
    s.no(["mcp", "add", "x", "--url", "http://x", "--client-secret"], /belong to --oauth/),
    s.no(["mcp", "sign-in", "token"], /doesn't use OAuth/),
    s.no(["mcp", "remove", "nobody"], /no MCP server called nobody/),
  ]);
  const off = shell(env.PLEICO_DATA, { ...env, PLEICO_CLAUDE_URL: "http://127.0.0.1:1" });
  await off.no(["mcp", "list"], /Node service doesn't answer at http:\/\/127\.0\.0\.1:1.*pleico up/);
});

test("the help is for people, and the rest of the API is there too", async () => {
  const s = await start({});
  const state = path.join(s.root, "state");
  const help = await pleico(state, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /^ {2}up /m);
  for (const own of ["serve", "smoke", "turn", "job", "claude-service", "attend", "fetch", "send", "automation"]) assert.doesNotMatch(help.out, new RegExp(`^ {2}${own}\\b`, "m"));
  assert.match((await pleico(state, ["api"])).out, /^sweeper_save {2}/m);
  assert.equal((await pleico(state, ["api", "sweeper_save", '{"enabled":true,"expr":"0 9 * * 1","older_than_days":5}'])).code, 0);
  assert.equal(JSON.parse((await pleico(state, ["api", "sweeper_get"])).out).settings.older_than_days, 5);
  const wrong = await pleico(state, ["api", "sweeper_save", '{"expr":"never"}']);
  assert.deepEqual([wrong.code, /is not a schedule/.test(wrong.err)], [1, true]);
});

test("locks, watching and moving", async () => {
  const s = await start({});
  const state = path.join(s.root, "state"), folder = path.join(s.root, "proj");
  mkdirSync(folder);
  const ok = async (args, input) => { const r = await pleico(state, args, { input }); assert.equal(r.code, 0, r.err); return r.out; };
  const no = async (args, why) => { const r = await pleico(state, args); assert.notEqual(r.code, 0); assert.match(r.err, why); };
  await ok(["project", "add", "p", folder]);
  await ok(["trigger", "add", "tail", "--project", "p"], JSON.stringify({ title: "T", prompt: "Look.", mode: "watch", every: "1m", script: "sleep 100", locks: ["db"], on_busy: "fail" }));
  await ok(["trigger", "off", "tail", "--project", "p"]);
  assert.match(await ok(["trigger", "show", "tail", "--project", "p"]), /"on_busy": "fail"/);
  await no(["trigger", "run", "tail", "--project", "p"], /watches all the time/);
  await no(["trigger", "move", "tail", "--project", "p", "--to", "moon"], /repo or pleico/);
  await ok(["trigger", "move", "tail", "--project", "p", "--to", "repo"]);
  assert.match(readFileSync(path.join(folder, ".agents/triggers/tail/TRIGGER.md"), "utf8"), /on_busy/);
  await ok(["trigger", "move", "tail", "--project", "p", "--to", "pleico"]);
  assert.ok(!existsSync(path.join(folder, ".agents/triggers/tail")));
  await ok(["service", "add", "--project", "p"], JSON.stringify({ name: "web", script: "sleep 100" }));
  await ok(["service", "move", "web", "--project", "p", "--to", "repo"]);
  assert.ok(existsSync(path.join(folder, ".agents/services/web/SERVICE.md")));
  await no(["task", "start", "x", "--project", "p", "--on-busy", "maybe"], /wait, skip or fail/);
});
