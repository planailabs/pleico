// What the tools for files, commands, waiting and earlier conversations can do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic, isReview } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";

const plan = (...steps) => (body) => (typeof steps[answers(body)] === "function" ? steps[answers(body)](body) : steps[answers(body)]) ?? anthropic({ text: "END" });
const put = (s, files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(s.file(name)), { recursive: true }); writeFileSync(s.file(name), text); } };
const events = async (s, id) => (await s.get(`/api/chats/${id}/events/0`)).events;
/** The job that an earlier call started. */
const job = (body) => /Started job (j[0-9a-f-]+)/.exec(JSON.stringify(body.messages))[1];
const run = async (s, ...more) => { const id = await s.task("go", ...more); await s.ends(id); return s.results(id); };

test("the tools of a task", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("files are found by name, without what is ignored", async () => {
      const s = await setup(plan(
        use("find_files", { pattern: "*.ts" }), use("find_files", { pattern: "src/*.ts" }), use("find_files", { pattern: "*.ts", path: "src/deep" }), use("find_files", { pattern: "*.log" }),
        use("find_files", { pattern: "[" }), use("find_files", { pattern: "m*.md" }), use("find_files", { pattern: "x", path: "top.ts" }), use("find_files", { pattern: "*.yml" }),
      ));
      execFileSync("git", ["init", "-q"], { cwd: s.workspace });
      put(s, { ".gitignore": "*.log\nout/\n!keep.txt\n", "top.ts": "", "keep.txt": "", "src/a.ts": "", "src/deep/b.ts": "", "out/c.ts": "", "x.log": "", ".github/w.yml": "" });
      for (let i = 0; i < 510; i++) put(s, { [`many/m${String(i).padStart(3, "0")}.md`]: "" });
      const r = await run(s);
      assert.deepEqual(r.slice(0, 4), ["src/a.ts\nsrc/deep/b.ts\ntop.ts\n[3 files]", "src/a.ts\n[1 files]", "src/deep/b.ts\n[1 files]", "No files fit."]);
      assert.match(r[4], /error parsing glob/);
      assert.match(r[5], /many\/m499\.md\n\[510 files; these are the first 500, so narrow the pattern\]$/);
      assert.match(r[6], /top\.ts is not a folder/);
      assert.equal(r[7], ".github/w.yml\n[1 files]");
    }),

    t.test("search: by glob, with context, in any case, in pages, and one file by its name", async () => {
      const s = await setup(plan(
        use("search", { pattern: "needle" }), use("search", { pattern: "Needle" }), use("search", { pattern: "needle", glob: "src/**/*.ts", context: 1 }), use("search", { pattern: "row", path: "rows.txt" }),
        use("search", { pattern: "row", path: "rows.txt", page: 3 }), use("search", { pattern: "row", page: 4, path: "." }), use("search", { pattern: "needle", glob: "*.log" }), use("search", { pattern: "needle", path: "x.log" }), use("search", { pattern: "(" }), use("search", { pattern: "nowhere" }),
      ));
      execFileSync("git", ["init", "-q"], { cwd: s.workspace });
      put(s, { ".gitignore": "*.log\n", "a.txt": "a Needle\n", "src/b.ts": "one\nneedle\nthree\nfour\n", "x.log": "needle", "rows.txt": Array.from({ length: 250 }, (_, i) => `row ${i + 1}\n`).join("") });
      const r = await run(s);
      assert.equal(r[0], "a.txt:1:a Needle\nsrc/b.ts:2:needle\n[2 matches]");
      assert.equal(r[1], "a.txt:1:a Needle\n[1 matches]");
      assert.equal(r[2], "src/b.ts-1-one\nsrc/b.ts:2:needle\nsrc/b.ts-3-three\n[1 matches]");
      assert.match(r[3], /^rows\.txt:1:row 1\n[^]*:100:row 100\n\[250 matches, page 1 of 3\]$/);
      assert.match(r[4], /^rows\.txt:201:row 201\n[^]*:250:row 250\n\[250 matches, page 3 of 3\]$/);
      assert.match(r[5], /only 3 pages/);
      assert.equal(r[6], "Nothing found.");
      assert.equal(r[7], "x.log:1:needle\n[1 matches]");
      assert.match(r[8], /regex parse error/);
      assert.equal(r[9], "Nothing found.");
    }),

    t.test("files and the memory are changed by line, by passage, at the end, and everywhere", async () => {
      const edit = (more) => use("edit_file", { path: "f", ...more });
      const memory = (more) => use("memory_edit", { scope: "project", file: "topics/a.md", ...more });
      const s = await setup(plan(
        edit({ old_text: "b", new_text: "B" }), edit({ old_text: "a", new_text: "A" }), edit({ old_text: "a", new_text: "A", all: true }), edit({ op: "insert", line: 1, text: "top" }), edit({ op: "insert", after: "B", text: "!" }),
        edit({ op: "append", text: "end" }), edit({ op: "delete", line: 2 }), edit({ op: "insert", text: "nowhere" }),
        use("memory_write", { scope: "project", file: "topics/a.md", text: "one\ntwo\n", about: "numbers" }), memory({ op: "append", text: "three" }), memory({ op: "delete", old_text: "one\n" }), memory({ old_text: "four", new_text: "4" }), use("memory_read", { scope: "project", file: "topics/a.md" }),
        memory({ op: "append", text: "five", about: "more numbers" }), use("memory_read", { scope: "project" }), memory({ about: "all numbers" }), use("memory_read", { scope: "project" }), use("memory_read", { scope: "project", file: "topics/a.md" }),
      ));
      put(s, { f: "a\nb\na\n" });
      const r = await run(s);
      assert.equal(s.read("f"), "top\nB!\nA\nend\n");
      assert.match(r[1], /more than once in .*f; include more context, or set all/);
      assert.match(r[7], /one place: line, before or after/);
      assert.match(r[11], /does not occur in topics\/a\.md/);
      assert.equal(r[12], "two\nthree\n");
      assert.match(r[14], /\[a\]\(topics\/a\.md\) — more numbers\n/);
      assert.match(r[16], /\[a\]\(topics\/a\.md\) — all numbers\n/);
      assert.equal(r[17], "two\nthree\nfive\n");
    }),

    t.test("commands run in a folder, and read what they are given to its end", async () => {
      const long = "0123456789".repeat(20000);
      const s = await setup(plan(
        use("shell", { script: "pwd; cat", cwd: "web", stdin: "a $HOME\nb" }), use("shell", { script: "wc -c", stdin: "" }), use("shell", { script: "pwd", cwd: "nowhere" }), use("shell", { script: "pwd", cwd: "f" }), use("shell", { script: "pwd", cwd: 5 }),
        // Nobody reads more than a pipe holds, which must not keep the command from ending.
        use("shell", { script: "exit 3", stdin: long }), use("shell", { script: "wc -c", stdin: long }),
        use("job_start", { script: "pwd; cat; sleep 60", cwd: "web", stdin: "hello\n" }), (b) => use("job_input", { job: job(b), text: "x" }), (b) => use("job_kill", { job: job(b) }),
      ), { default_action: "allow" });
      put(s, { "web/x": "", f: "" });
      const id = await s.task("go");
      await s.ends(id);
      const r = await s.results(id);
      assert.match(r[0], /\/work\/web\na \$HOME\nb\n\[exit status 0, \d+\.\d s\]$/);
      assert.match(r[1], /^\s*0\n/);
      assert.match(r[2], /there is no .*nowhere/);
      assert.match(r[3], /f is not a folder/);
      assert.match(r[4], /cwd must be a string/);
      assert.match(r[5], /exit status 3/);
      assert.match(r[6], /^\s*200000\n/);
      assert.match(r[8], /got all of its input when it was started/);
      const about = s.db("SELECT cwd, stdin FROM jobs");
      assert.deepEqual([about.length, about[0].cwd.endsWith("/work/web"), about[0].stdin], [1, true, "hello\n"]);
    }),

    t.test("a job gets the signal that is meant, and its output is read by line numbers", async () => {
      const script = "trap 'echo again' HUP; trap 'echo bye; exit 7' INT; for i in $(seq 500); do echo line $i; done; touch ready; while :; do sleep 0.05; done";
      const s = await setup(plan(
        use("job_start", { script }), use("shell", { script: "while ! test -e ready; do sleep 0.02; done" }),
        (b) => use("job_output", { job: job(b), from: 499, to: 500 }), (b) => use("job_output", { job: job(b), from: 2 }), (b) => use("job_output", { job: job(b), from: 1, to: 30, pattern: "LINE 2" }), (b) => use("job_output", { job: job(b), from: 900 }),
        (b) => use("job_kill", { job: job(b), signal: "HUP" }), (b) => use("job_kill", { job: job(b), signal: "KILL -1; touch pwned" }), (b) => use("job_kill", { job: job(b), signal: "INT" }), (b) => use("job_wait", { job: job(b) }), (b) => use("job_kill", { job: job(b), signal: "TERM" }), (b) => use("job_output", { job: job(b), tail: 3 }),
      ));
      const id = await s.task("go");
      await s.ends(id);
      const r = await s.results(id);
      assert.match(r[2], /^499\tline 499\n500\tline 500\n\(lines 499 to 500 of 500\)\n\[running\]$/);
      assert.match(r[3], /^2\tline 2\n[^]*401\tline 401\n\(lines 2 to 401 of 500; from 402 reads on\)/);
      assert.match(r[4], /^2\tline 2\n20\tline 20\n[^]*29\tline 29\n\(lines 1 to 30 of 500/);
      assert.match(r[5], /there are 500 lines so far/);
      assert.equal(r[6], "Sent HUP. It is still running.");
      assert.match(r[7], /the signal is one of/);
      // On a busy machine it may take longer than the tool looks.
      assert.match(r[8], /^Sent INT(, and it ended: exit status 7|\. It is still running\.)$/);
      assert.match(r[10], /It has ended already: exit status 7/);
      assert.match(r[11], /again\nbye\n\n?\[exit status 7, \d+\.\d s\]/);
      assert.equal(s.read("pwned"), "");
      // It ended it itself, so it isn't told.
      if (r[8].includes("ended")) assert.equal((await events(s, id)).filter((e) => e.by?.startsWith("job:")).length, 0);
    }),

    t.test("patterns in results, jobs and conversations are regular expressions, and none can hang", async () => {
      const kept = (body) => /read_result with id (\S+) has/.exec(JSON.stringify(body.messages))[1];
      const s = await setup(plan(
        use("shell", { script: `for i in $(seq 6000); do echo "row $i of x"; done; printf "%0100000d" 0 | tr 0 a` }),
        (b) => use("read_result", { id: kept(b), pattern: "^ROW (17|18|5999) " }), (b) => use("read_result", { id: kept(b), pattern: "row 40 ", context: 1 }), (b) => use("read_result", { id: kept(b), pattern: "(a+)+$x" }), (b) => use("read_result", { id: kept(b), pattern: "row (" }), (b) => use("read_result", { id: kept(b), from: 5999 }),
        use("job_start", { script: "printf 'warn: a\\r\\nerror[E12]: b\\r\\nerror: c\\n'" }), (b) => use("job_wait", { job: job(b) }), (b) => use("job_output", { job: job(b), pattern: "error(\\[E\\d+\\])?: .$" }), (b) => use("job_output", { job: job(b), pattern: "A$" }), (b) => use("job_output", { job: job(b), pattern: "[" }),
        use("search_history", { pattern: "^error\\[e\\d+" }), use("search_history", { pattern: "(x" }),
      ));
      const r = await run(s);
      assert.equal(r[1], "17\trow 17 of x\n18\trow 18 of x\n5999\trow 5999 of x\n");
      assert.equal(r[2], "39\trow 39 of x\n40\trow 40 of x\n41\trow 41 of x\n");
      assert.equal(r[3], "Nothing there.");
      assert.match(r[4], /the pattern can't be used: .*regular expression/);
      assert.match(r[5], /^5999\trow 5999 of x\n6000\trow 6000 of x\n6001\ta{800}/);
      assert.match(r[8], /^error\[E12\]: b\r?\nerror: c\n\[exit status 0, \d+\.\d s\]$/);
      assert.match(r[9], /^warn: a\r?\n\[exit/);
      assert.match(r[10], /the pattern can't be used/);
      assert.match(r[11], /^ {2}#\d+ tool_result, line \d+ of \d+: error\[E12\]: b/);
      assert.match(r[12], /the pattern can't be used/);
    }),

    t.test("a folder with sizes, what isn't text, and where a command runs", async () => {
      const s = await setup(plan(use("list_files", { path: "." }), use("read_file", { path: "pic" }), use("read_file", { path: "sub/t" }), use("shell", { script: "echo [$PLEICO_PROJECT]" })));
      put(s, { "a.txt": "12345", "sub/t": "ü\n", pic: "\x89PNG\0\x01" });
      symlinkSync("a.txt", s.file("link"));
      const r = await run(s);
      assert.equal(r[0], "a.txt  5 bytes\nlink\npic  7 bytes\nsub/");
      assert.match(r[1], /pic is not a text file \(7 bytes\), so it isn't shown/);
      assert.match(r[2], /^1\tü\n/);
      assert.match(r[3], /^\[p\]\n/);
    }),

    t.test("a terminal in a folder, with what has gone off its screen", async () => {
      const terminal = (b) => /Opened terminal (\S+) in /.exec(JSON.stringify(b.messages))[1];
      const s = await setup(plan(
        use("terminal_open", { script: "pwd; for i in $(seq 40); do echo line $i; done; cat", cwd: "web", rows: 10 }), (b) => use("terminal_screen", { job: terminal(b) }), (b) => use("terminal_screen", { job: terminal(b), scrollback: 3 }), (b) => use("terminal_screen", { job: terminal(b), scrollback: 5000 }), use("terminal_open", { cwd: "nowhere" }),
      ));
      put(s, { "web/x": "" });
      const r = await run(s);
      assert.match(r[0], /^Opened terminal \S+ in \S+\/work\/web\.\n/);
      assert.match(r[1], /^line 32\n[^]*line 40\n\[cursor at row 10/);
      assert.match(r[2], /^line 29\nline 30\nline 31\n--- now on the screen ---\nline 32\n/);
      assert.match(r[3], /^\S+\/work\/web\nline 1\n/);
      assert.match(r[4], /there is no .*nowhere/);
      // Whoever approves it sees the folder, for a rule as for a person.
      assert.ok(s.requests.some((x) => isReview(x.body) && told(x.body).includes('"cwd":"web"')));
    }),

    t.test("a task names itself along with a call, unless it has a name", async () => {
      const named = (name, input) => use(name, { ...input, _title: "Count the rows\nand more" });
      const s = await setup(plan(named("shell", { script: "echo hi" }), named("read_file", { path: "f", _title: "Another" }), use("task_spawn", { prompt: "KID" })));
      put(s, { f: "x" });
      const id = await s.task("please have a look at how many rows there are");
      await s.ends(id);
      assert.equal((await s.state(id)).title, "Count the rows");
      const main = s.requests.filter((r) => !isReview(r.body) && !told(r.body).includes("KID"));
      // No request more than its calls need, and nobody who judges a call sees the title.
      assert.equal(main.length, 4);
      assert.ok(s.requests.filter((r) => isReview(r.body)).every((r) => !told(r.body).includes("_title")));
      const tools = main[0].body.tools;
      assert.ok(tools.find((t) => t.name === "read_file").input_schema.properties._title && !tools.find((t) => t.name === "read_file").input_schema.properties._reason);
      const mine = await s.task("another one", { title: "My name for it" });
      await s.ends(mine);
      assert.equal((await s.state(mine)).title, "My name for it");
    }),

    t.test("skills bring all their files, and a worktree gets what only the project's folder has", async () => {
      const s = await setup(plan(use("load_skill", { name: "x" }), use("worktree_start", {}), use("read_file", { path: "sub/f" })), { devshell: "auto" });
      put(s, { ".gitignore": "AGENTS.md\n.agent/\n.agents/\n", "sub/f": "f", "own/AGENTS.md": "x" });
      const git = (...a) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...a], { cwd: s.workspace });
      git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "a");
      put(s, { "AGENTS.md": "UNTRACKED TOP", "sub/AGENTS.md": "UNTRACKED SUB", ".agent/rules/r.md": "THE RULE", ".agents/skills/x/SKILL.md": "# X\n\nSays what it is for.\nMore.", ".agents/skills/x/scripts/go.sh": "", ".agents/skills/x/ref.md": "", ".agents/skills/x/.hidden": "" });
      const id = await s.task("go");
      await s.ends(id);
      const r = await s.results(id);
      assert.match(r[0], /\nOther files in its folder: ref\.md, scripts\/go\.sh\n$/);
      const last = told(s.requests.at(-1).body), fresh = (await events(s, id)).filter((e) => e.kind === "context");
      assert.match(last, /- x — Says what it is for\.\n/);
      assert.deepEqual(fresh.filter((e) => /UNTRACKED/.test(e.text)).map((e) => e.text), ["UNTRACKED TOP", "UNTRACKED SUB"]);
      // Both are there before and after the move, so nothing was taken back.
      assert.ok(fresh.some((e) => e.name === "Rule r") && !fresh.some((e) => e.text === "" ));
    }),

    t.test("sleeping until a time ends then, also when another turn takes over after it", async () => {
      const until = new Date(Date.now() + 3600000).toISOString();
      const s = await setup((b) => (answers(b) ? anthropic({ text: "END" }) : use("sleep", { until })));
      const id = await s.task("go");
      const call = await wait("the call", () => s.db("SELECT running_call FROM tasks WHERE id = ?", id)[0].running_call);
      // As if it had been made two hours ago.
      s.db("UPDATE events SET at = at - 7200000 WHERE task = ? AND kind = 'assistant'", id);
      const past = new Date(Date.now() - 60000).toISOString();
      s.db("UPDATE events SET calls = replace(calls, ?, ?) WHERE task = ?", until, past, id);
      process.kill(-Number(readFileSync(path.join(s.root, "state/run", `${id}.pid`), "utf8")), "SIGKILL");
      await s.ends(id);
      assert.ok(call);
      assert.match((await s.results(id))[0], new RegExp(`^It is ${past.replaceAll(".", "\\.")} now`));
    }),

    t.test("what sleep can't make sense of, and a message that ends it", async () => {
      const s = await setup(plan(use("sleep", { until: "25:00" }), use("sleep", { until: "2020-01-01T00:00:00Z" }), use("sleep", { until: "12:00", seconds: 5 }), use("sleep", { until: new Date(Date.now() + 8 * 86400000).toISOString() }), use("sleep", { seconds: 0 }), use("sleep", { until: new Date(Date.now() + 86400000).toISOString() })));
      const id = await s.task("go");
      await wait("the last call", async () => (await s.results(id)).length === 5 && s.db("SELECT running_call FROM tasks WHERE id = ?", id)[0].running_call);
      await s.post(`/api/chats/${id}/messages`, { text: "wake up" });
      await s.ends(id);
      const r = await s.results(id);
      for (const [i, m] of [/until is a time such as/, /has passed/, /not both/, /more than a week/, /Slept 0 seconds/, /Woken by a message/].entries()) assert.match(r[i], m);
    }),

    t.test("earlier conversations: one task in pages, and a project's tasks", async () => {
      let first = "";
      const s = await setup((b) => (JSON.stringify(b.messages).includes("LOOK") ? plan(use("search_history", { pattern: "ROW", task: first }), use("search_history", { pattern: "row", task: first, page: 2 }), use("search_history", { pattern: "row", task: first, page: 3 }), use("search_history", { pattern: "row 7", all: true }), use("search_history", { pattern: "row", project: "p" }), use("search_history", { pattern: "x", task: "c1-ab" }), use("search_history", { pattern: "zebra" }))(b) : anthropic({ text: "ok" })));
      first = await s.task(Array.from({ length: 70 }, (_, i) => `row ${i + 1}`).join("\n"));
      await s.ends(first);
      const id = await s.task("LOOK");
      await s.ends(id);
      const r = await s.results(id);
      assert.match(r[0], /^c\S+ {2}done {2}row 1 {2}\[p\]\n {2}#\d+ user, line 1 of 70: row 1\n[^]*user, line 50 of 70: row 50\n\[70 lines, page 1 of 2\]$/);
      assert.match(r[1], /\n {2}#\d+ user, line 51 of 70: row 51\n[^]*user, line 70 of 70: row 70\n\[70 lines, page 2 of 2\]$/);
      assert.match(r[2], /only 2 pages/);
      assert.match(r[3], new RegExp(`${first}.*\\n {2}#\\d+ user, line 7 of 70: row 7\\n {2}#\\d+ user, line 70 of 70: row 70`));
      assert.match(r[4], /user, line 5 of 70: row 5\n {2}\(65 more; search with task to see them\)/);
      assert.match(r[5], /no task called c1-ab/);
      assert.equal(r[6], "Nothing found.");
    }),

    t.test("a message that was found is read whole, with those around it; so are a task's last answer and its kept results", async () => {
      let first = "", shown = "";
      const plain = Array.from({ length: 3000 }, (_, i) => `step ${i + 1} of the plan`).join("\n");
      const number = (b) => Number(/#(\d+) assistant, line 2999 of 3000/.exec(JSON.stringify(b.messages))[1]);
      const s = await setup((b) => (JSON.stringify(b.messages).includes("LOOK") ? plan(
        use("search_history", { pattern: "^step 2999 ", all: true }),
        (b) => use("history_read", { message: number(b) }), (b) => use("history_read", { message: number(b), from: 2999, around: 1 }), use("history_read", { task: first }),
        () => use("history_read", { result: shown }), use("history_read", {}), use("history_read", { message: 99999999 }), (b) => use("history_read", { message: number(b), task: "c1-ab" }), use("read_result", { id: "r1-ab" }),
      )(b) : plan(use("shell", { script: "seq 20000" }), anthropic({ text: plain }))(b)));
      first = await s.task("make a plan");
      await s.ends(first);
      shown = /read_result with id (\S+) has/.exec((await s.results(first))[0])[1];
      const id = await s.task("LOOK");
      await s.ends(id);
      const r = await s.results(id);
      assert.match(r[1], /^c\S+ {2}done {2}make a plan {2}\[p\]\n#\d+ assistant, lines 1 to \d+ of 3000:\nstep 1 of the plan\n[^]*\(more from line \d+\)$/);
      assert.match(r[2], /\n#\d+ tool_result:\n1\n2\n[^]*\n\n#\d+ assistant, from line 2999:\nstep 2999 of the plan\nstep 3000 of the plan$/);
      assert.equal(r[3], r[1]);
      assert.match(r[4], /\nResult r\S+, lines 1 to \d+ of 200\d\d:\n1\n2\n/);
      assert.match(r[5], /give the number of a message/);
      assert.match(r[6], /no message #99999999/);
      assert.match(r[7], /not of the task c1-ab/);
    }),
  ]);
});
