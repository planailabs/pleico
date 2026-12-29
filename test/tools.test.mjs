// What the tools for files, commands, waiting and earlier conversations can do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic } from "./helpers.mjs";
import { answers, setup, use, wait } from "./services-setup.mjs";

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
      ));
      put(s, { f: "a\nb\na\n" });
      const r = await run(s);
      assert.equal(s.read("f"), "top\nB!\nA\nend\n");
      assert.match(r[1], /more than once in .*f; include more context, or set all/);
      assert.match(r[7], /one place: line, before or after/);
      assert.match(r[11], /does not occur in topics\/a\.md/);
      assert.equal(r[12], "two\nthree\n");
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
      assert.match(r[0], /\/work\/web\na \$HOME\nb\n\[exit status 0\]$/);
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
      assert.match(r[11], /again\nbye\n\n?\[exit status 7\]/);
      assert.equal(s.read("pwned"), "");
      // It ended it itself, so it isn't told.
      if (r[8].includes("ended")) assert.equal((await events(s, id)).filter((e) => e.by?.startsWith("job:")).length, 0);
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
      assert.match(r[0], /^c\S+ {2}done {2}row 1 {2}\[p\]\n {2}user: row 1\n[^]*user: row 50\n\[70 lines, page 1 of 2\]$/);
      assert.match(r[1], /\n {2}user: row 51\n[^]*user: row 70\n\[70 lines, page 2 of 2\]$/);
      assert.match(r[2], /only 2 pages/);
      assert.match(r[3], new RegExp(`${first}.*\\n {2}user: row 7\\n {2}user: row 70`));
      assert.match(r[4], /user: row 5\n {2}\(65 more; search with task to see them\)/);
      assert.match(r[5], /no task called c1-ab/);
      assert.equal(r[6], "Nothing found.");
    }),
  ]);
});
