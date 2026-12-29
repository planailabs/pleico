// Jobs and terminals of tasks on another machine, as the page follows them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { follow } from "./follow.mjs";
import { sleep } from "./helpers.mjs";
import { laptop } from "./laptop.mjs";
import { wait } from "./services-setup.mjs";

const type = (s, id, text) => s.post(`/api/jobs/${id}/input`, { text });
/** What the machine has about a job. */
const farLog = (s, id) => path.join(s.far, "jobs", `${id}.log`);
const copy = (s, id) => path.join(s.state, "far/laptop", `${id}.log`);

async function connected(steps, more) {
  const s = await laptop(steps, more);
  await s.login();
  s.serving = await s.serve();
  return s;
}
const listed = (s, task, ok) => wait("the job in the list", async () => (await s.get(`/api/chats/${task}/jobs`)).find(ok));

test("jobs on a machine", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a terminal of the user's opens there, with input in order, a resize, colours and an end", async () => {
      const s = await connected(["ok"], { env: { PS1: "$ " } }), task = await s.task("go");
      await s.ends(task);
      const opened = await s.post(`/api/chats/${task}/terminal`);
      assert.equal(opened.status, 201, opened.error);
      const { id } = opened, f = follow(s.base, id);
      await f.until("the shell", () => f.live);
      await type(s, id, "PS1='> '; pwd\r");
      await f.until("the folder", () => f.text.includes(`${s.folder}\r\n`));
      const from = Date.now();
      // One request after the other, as the page does it: those sent at once may arrive in any order.
      for (const c of "echo abcdefghijklmnopqrstuvwxyz-0123456789 | tr a-z A-Z\r") await type(s, id, c);
      await f.until("letters in order", () => f.text.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789"));
      assert.ok(Date.now() - from < 5000);
      await s.post(`/api/jobs/${id}/resize`, { rows: 40, cols: 90 });
      await type(s, id, "stty size; printf '\\033[31mred\\033[0m\\n'\r");
      await f.until("the size", () => f.text.includes("40 90\r\n") && f.text.includes("\x1b[31mred\x1b[0m") && f.state.cols === 90);
      // A break: nothing comes twice, nothing is missing.
      const before = f.text, at = f.at;
      f.close();
      await type(s, id, "echo mean$((40+2))while\r");
      const g = follow(s.base, id, { at });
      await g.until("what came meanwhile", () => g.live && g.text.includes("mean42while"));
      assert.ok(!g.lines.some((l) => l.from !== undefined));
      const whole = follow(s.base, id);
      await whole.until("all of it", () => whole.live && whole.text.length >= (before + g.text).length);
      assert.equal(whole.text, before + g.text);
      whole.close();
      assert.match((await s.get(`/api/jobs/${id}`)).text, /mean42while/);
      const [row] = (await s.get(`/api/chats/${task}/jobs`)).filter((j) => j.id === id);
      assert.deepEqual([row.terminal, row.state, row.name], [true, "running", "bash"]);
      await type(s, id, "exit 3\r");
      await g.until("the end", () => g.ended);
      assert.equal(g.state.state, "exit status 3");
      assert.equal(readFileSync(copy(s, id), "utf8"), readFileSync(farLog(s, id), "utf8"));
      assert.match((await type(s, id, "x")).error, /has ended/);
    }),

    t.test("a background job: in the list, its log, a secret in pieces, killing it, and nothing sent unwatched", async () => {
      const s = await connected((b, n) => (n === 0 ? ["job_start", { script: "echo begin; while [ ! -e go ]; do sleep 0.05; done; printf %s \"${KEY:0:9}\"; sleep 0.4; echo \"${KEY:9}\"; echo middle; sleep 60" }] : "waiting"));
      await s.post("/api/secrets", { project: "p", name: "KEY", value: "correct-horse-battery" });
      await s.post("/api/machines/secrets", { project: "p", machine: "laptop", on: true });
      const task = await s.task("go"), job = await listed(s, task, (j) => j.background);
      assert.equal(job.state, "running");
      // Nobody has watched it, so none of its output is here.
      await wait("some output there", async () => existsSync(farLog(s, job.id)) && statSync(farLog(s, job.id)).size > 0);
      await sleep(300);
      assert.equal(statSync(copy(s, job.id)).size, 0);
      const f = follow(s.base, job.id);
      await f.until("the beginning", () => f.live && f.text === "begin\n");
      writeFileSync(path.join(s.folder, "go"), "");
      await f.until("more", () => f.text.includes("middle"));
      assert.match(f.text, /^begin\n(cor)?\*\*\*\nmiddle\n$/);
      assert.ok(!/horse|battery/.test(f.raw));
      assert.equal((await s.post(`/api/jobs/${job.id}/kill`)).status, 200);
      await f.until("the end", () => f.ended);
      assert.match(f.state.state, /killed by signal/);
      await f.closed;
    }),

    t.test("long logs: the end first, earlier parts when somebody wants them, and a flood is skipped", async () => {
      const s = await connected((b, n) => (n === 0 ? ["job_start", { script: "seq 1 400000; while [ ! -e go ]; do sleep 0.05; done; head -c 30000000 /dev/zero | tr '\\0' x | fold -w 99; echo; echo LAST" }] : "waiting"));
      const task = await s.task("go"), job = await listed(s, task, (j) => j.background);
      await wait("the log there", async () => existsSync(farLog(s, job.id)) && readFileSync(farLog(s, job.id), "utf8").endsWith("\n400000\n"));
      const f = follow(s.base, job.id);
      await f.until("its end", () => f.live && f.text.endsWith("\n400000\n"));
      const from = f.lines.findLast((l) => l.from !== undefined).from, all = readFileSync(farLog(s, job.id), "utf8");
      assert.ok(from > 2000000, `it doesn't bring all of the log: ${from}`);
      assert.equal(all.slice(from, from + f.text.length), f.text);
      // Further back than what is here.
      let at = from, waited = 0;
      for (let i = 0; i < 400 && at > from - 1000000; i++) {
        const r = await s.get(`/api/jobs/${job.id}/before/${at}`);
        if (r.wait) { waited++; await sleep(30); continue; }
        assert.equal(r.text, all.slice(r.from, at));
        assert.ok(r.from < at);
        at = r.from;
      }
      assert.ok(at <= from - 1000000 && waited > 0, `${at} ${waited}`);
      writeFileSync(path.join(s.folder, "go"), "");
      await f.until("the end of the flood", () => f.ended && f.text.endsWith("LAST\n"));
    }),

    t.test("away: what is known is shown, typing is refused, and it goes on when it is back", async () => {
      const s = await connected(["ok"], { env: { PS1: "$ " } }), task = await s.task("go");
      await s.ends(task);
      const { id } = await s.post(`/api/chats/${task}/terminal`), f = follow(s.base, id);
      await f.until("the shell", () => f.live);
      await type(s, id, "echo o$((1))ne\r");
      await f.until("one", () => f.text.includes("o1ne"));
      f.close();
      await s.down();
      const db = s.serverDb;
      db("UPDATE machines SET seen = 1");
      const g = follow(s.base, id);
      await g.until("what is known", () => g.text.includes("o1ne") && g.state?.away === "laptop");
      assert.match((await type(s, id, "x")).error, /laptop is away/);
      assert.match((await s.post(`/api/chats/${task}/terminal`)).error, /laptop is away/);
      assert.equal(g.live, undefined);
      await s.serve();
      await g.until("the connection", () => g.live && g.state.away === undefined);
      await type(s, id, "echo t$((2))wo\r");
      await g.until("two", () => g.text.includes("t2wo"));
      g.close();
      // Taken back there, a folder is no place for a terminal either.
      assert.equal((await s.local(["remove", "--", "p"])).code, 0);
      const no = await s.post(`/api/chats/${task}/terminal`), h = follow(s.base, no.id);
      await h.until("the refusal", () => h.ended);
      assert.match(h.text, /Refused by the machine/);
      assert.equal(h.state.state, "not started");
    }),

    t.test("a machine writes only about its own jobs, and nonsense harms nobody", async () => {
      const s = await connected(["ok"]), here = await s.post(`/api/chats/${s.id}/terminal`), task = await s.task("go");
      await s.ends(task);
      const { id } = await s.post(`/api/chats/${task}/terminal`), f = follow(s.base, id);
      await f.until("the shell", () => f.live);
      const send = async (head, text = "", token = s.token) => (await fetch(`${s.base}/machine/output`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: `${typeof head === "string" ? head : JSON.stringify(head)}\n${text}` }));
      assert.equal((await send({ job: id }, "", "x")).status, 401);
      for (const job of [here.id, "../x", "nope", ""]) assert.equal((await (await send({ job, from: 0, size: 1 }, "x")).json()).on, false);
      for (const bad of [{ job: id, from: 18446744073709551615n.toString() }, "nope", "", { job: id, from: 2e12 }, { job: id, size: -1 }]) assert.equal((await send(bad, "x")).status, 400);
      const other = (await s.post("/api/machines", { name: "other" })).token;
      assert.equal((await (await send({ job: id, from: 0, size: 9 }, "forged!!!", other)).json()).on, false);
      assert.ok(!f.text.includes("forged"));
      f.close();
      assert.equal((await s.post("/api/machines/remove", { name: "other" })).status, 200);
    }),
  ]);
});
