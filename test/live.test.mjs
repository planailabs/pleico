// Watching jobs and terminals while they run: what the server sends, to whom, and how it copes.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { sleep, start, pleico } from "./helpers.mjs";

/** Follows a job as the page does. `lines` has everything that came, `text` the output. */
function follow(base, id, { at = "new", headers = {} } = {}) {
  const f = { lines: [], text: "", at, ended: false, status: 0, raw: "" };
  f.closed = new Promise((resolve) => {
    f.req = http.get(`${base}/api/jobs/${id}/live/${at}`, { headers: { "x-pleico": "1", ...headers }, agent: false }, async (res) => {
      f.status = res.statusCode;
      f.headers = res.headers;
      res.setEncoding("utf8");
      let rest = "";
      try {
        for await (const c of res) {
          f.raw += c;
          const parts = (rest + c).split("\n");
          rest = parts.pop();
          if (res.statusCode !== 200) continue;
          for (const line of parts.filter(Boolean)) {
            const m = JSON.parse(line);
            f.lines.push(m);
            if (m.from !== undefined) { f.text = ""; f.at = m.from; }
            if (m.text) { f.text += m.text; f.at = m.at; }
            if (m.state) f.state = m;
            if (m.live) f.live = true;
            if (m.ended) f.ended = true;
          }
        }
      } catch { /* closed by us, or the server is gone */ }
      resolve();
    });
    f.req.on("error", () => resolve());
  });
  f.close = () => f.req.destroy();
  f.until = async (what, ok) => {
    for (let i = 0; i < 400; i++) { if (ok(f)) return f; await sleep(20); }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(f.lines).slice(-1500)}`);
  };
  return f;
}

const terminal = async (s) => (await s.post(`/api/chats/${s.id}/terminal`)).id;
const type = (s, id, text) => s.post(`/api/jobs/${id}/input`, { text });

test("live output", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a terminal: colours as they are, input in order, a resize, and going on after a break", async () => {
      const s = await start({ PS1: "$ " }), id = await terminal(s);
      const f = follow(s.base, id);
      await f.until("the prompt", () => f.live && f.text.includes("$"));
      assert.match(f.headers["content-type"], /ndjson/);
      assert.equal(f.headers["x-pleico-live"], undefined);
      assert.deepEqual([f.lines[0].from, f.state.state, f.state.rows, f.state.cols], [0, "running", 30, 110]);
      await type(s, id, "printf '\\033[31mred\\033[0m\\n'\r");
      await f.until("red", () => f.text.includes("\x1b[31mred\x1b[0m"));
      await s.post(`/api/jobs/${id}/resize`, { rows: 40, cols: 90 });
      await type(s, id, "stty size\r");
      await f.until("the new size", () => f.text.includes("40 90\r\n") && f.state.cols === 90);

      f.close();
      const before = f.text, at = f.at;
      await type(s, id, "echo mean$((40+2))while\r");
      const g = follow(s.base, id, { at });
      await g.until("what came meanwhile", () => g.text.includes("mean42while"));
      assert.ok(!g.lines.some((l) => l.from !== undefined), "it isn't told to begin again");
      const whole = follow(s.base, id);
      await whole.until("all of it", () => whole.text.includes("mean42while") && whole.text.length >= (before + g.text).length);
      assert.equal(before + g.text, whole.text);
      whole.close();

      await type(s, id, "exit 3\r");
      await g.until("the end", () => g.ended);
      assert.equal(g.state.state, "exit status 3");
      await g.closed;
      const after = follow(s.base, id);
      await after.closed;
      assert.ok(after.ended && after.text.includes("mean42while"));
      // A place that this log doesn't have.
      const wrong = follow(s.base, id, { at: 99999999 });
      await wrong.closed;
      assert.equal(wrong.text, after.text);
    }),

    t.test("a long paste reaches a program that answers as it reads", async () => {
      const s = await start({ PS1: "$ " }), id = await terminal(s), f = follow(s.base, id);
      await f.until("the prompt", () => f.text.includes("$"));
      await type(s, id, "stty -echo raw; echo rea$((1))dy; head -c 400000 | tr a B; stty sane\r");
      await f.until("the program", () => f.text.includes("rea1dy"));
      await type(s, id, "a".repeat(400000));
      await f.until("all of it", () => f.text.split("B").length > 400000);
      await type(s, id, "echo do$((1))ne\r");
      await f.until("the shell again", () => f.text.includes("do1ne"));
      f.close();
    }),

    t.test("a secret never comes out, in however many pieces it is printed", async () => {
      const s = await start({ PS1: "$ " });
      await s.post("/api/secrets", { name: "KEY", value: "correct-horse-battery" });
      const id = await terminal(s), f = follow(s.base, id);
      await f.until("the prompt", () => f.live);
      await type(s, id, "stty -echo\r");
      await type(s, id, `printf '<'; printf %s "\${KEY:0:9}"; sleep 0.7; printf %s "\${KEY:9:5}"; sleep 0.3; printf '%s>\\n' "\${KEY:14}"; echo "[$KEY]"; echo d$((1))ne\r`);
      await f.until("the end of it", () => f.text.includes("d1ne"));
      assert.match(f.text, /<(cor)?\*\*\*>\r\n\[\*\*\*\]/);
      assert.ok(!/horse|battery|corr/.test(f.raw), f.raw);
      // The beginning of a secret isn't held back for ever.
      await type(s, id, "printf '\\nco'\r");
      await f.until("two letters", () => /\nco(?!\*)/.test(f.text));
      // From the middle of it.
      const log = follow(s.base, id, { at: f.text.indexOf("<") + 8 });
      await log.until("the rest", () => log.text.includes("d1ne"));
      assert.ok(!/horse|battery/.test(log.raw), log.raw);
      log.close(); f.close();
    }),

    t.test("only pleico's page with a session gets in, and not after logging out", async () => {
      const s = await start({}), id = await terminal(s), host = new URL(s.base).host;
      const status = async (headers, base = s.base) => { const f = follow(base, id, { headers }); await Promise.race([f.closed, f.until("an answer", () => f.live)]); f.close(); return f.status; };
      assert.equal(await status({}), 200);
      assert.equal(await status({ origin: s.base }), 200);
      for (const origin of ["http://evil.example", "null", "http://localhost:1", `https://${host}.evil.example`]) assert.equal(await status({ origin }), 403, origin);
      assert.equal(await status({ "x-pleico": "" }), 403, "a link or a picture on another page");
      assert.equal(await status({ host: "evil.example" }), 403);
      const none = follow(s.base, "nope");
      await none.closed;
      assert.equal(none.status, 400);

      assert.equal((await pleico(s.state, ["passwd"], { input: "correct horse\n" })).code, 0);
      assert.equal(await status({}), 401);
      const token = (await pleico(s.state, ["token", "add", "x"])).out.trim();
      assert.equal(await status({ authorization: `Bearer ${token}` }), 401, "a token is for /mcp, as everywhere");
      const post = (p, cookie, body = "{}") => fetch(s.base + p, { method: "POST", headers: { "x-pleico": "1", cookie }, body });
      const cookie = (await post("/api/login", "", JSON.stringify({ password: "correct horse" }))).headers.get("set-cookie").split(";")[0];
      const f = follow(s.base, id, { headers: { cookie } });
      await f.until("the stream", () => f.live);
      await post("/api/logout", cookie);
      await f.closed;
      assert.equal(f.ended, false);
    }),

    t.test("a flood reaches the end, and the server answers others meanwhile", async () => {
      const s = await start({ PS1: "$ " }), id = await terminal(s);
      const viewers = Array.from({ length: 12 }, () => follow(s.base, id));
      // One that doesn't read at all.
      const idle = http.get(`${s.base}/api/jobs/${id}/live/new`, { headers: { "x-pleico": "1" }, agent: false }, (res) => res.pause());
      idle.on("error", () => {});
      await Promise.all(viewers.map((f) => f.until("the prompt", () => f.live)));
      await type(s, id, "yes 'some words that fill the screen' | head -c 60000000; echo o$((1))ver\r");
      await viewers[0].until("the flood", (f) => f.text.length > 100000);
      const times = [];
      for (let i = 0; i < 30; i++) {
        const from = performance.now();
        assert.ok((await s.get("/api/chats")).length);
        times.push(performance.now() - from);
      }
      times.sort((a, b) => a - b);
      assert.ok(times[15] < 250, `half of the answers took longer than ${times[15]} ms`);
      await Promise.all(viewers.map((f) => f.until("the end", () => f.text.slice(-2000).includes("o1ver"))));
      for (const f of viewers) f.close();
      idle.destroy();
      assert.ok((await s.get("/api/chats")).length);
    }),

    t.test("a job's log: the last thousand lines, earlier ones on demand, and what comes next", async () => {
      const s = await start({ PS1: "$ " });
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 5000 });
      // A job whose runner is this test: its lock is only looked for after five seconds.
      const line = (n) => `line ${n}\n`, lines = (from, to) => Array.from({ length: to - from }, (_, i) => line(from + i)).join("");
      mkdirSync(path.join(s.state, "jobs"), { recursive: true });
      const log = path.join(s.state, "jobs", "j1.log");
      writeFileSync(log, lines(0, 2500));
      db.prepare("INSERT INTO jobs (id, task, name, script, cwd, created) VALUES ('j1', ?, 'build', 'make', '/', ?)").run(s.id, Date.now() + 600000);
      const f = follow(s.base, "j1");
      await f.until("the log", () => f.live);
      assert.equal(f.text, lines(1500, 2500));
      appendFileSync(log, "ü".slice(0, 1) + "\x1b[32mgreen\n");
      await f.until("a new line", () => f.text.endsWith("ü\x1b[32mgreen\n"));
      const one = await s.get(`/api/jobs/j1/before/${f.lines[0].from}`);
      assert.equal(one.text, lines(500, 1500));
      const two = await s.get(`/api/jobs/j1/before/${one.from}`);
      assert.deepEqual(two, { from: 0, text: lines(0, 500) });
      assert.match((await s.get("/api/jobs/j1/before/x")).error, /number/);
      // The same for a program, over /mcp.
      const token = (await pleico(s.state, ["token", "add", "x"])).out.trim();
      const output = async (args) => {
        const r = await fetch(`${s.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_output", arguments: { job: "j1", ...args } } }) });
        return JSON.parse((await r.json()).result.content[0].text);
      };
      const end = await output({ bytes: 100 }), more = await output({ bytes: 100, before: end.from });
      assert.match(end.output, /^line \d+\n[^]*green\n$/);
      assert.ok(more.from < end.from && (more.output + end.output).includes(line(2490) + line(2491)), JSON.stringify([more, end]));
      db.exec("UPDATE jobs SET ended = 'exit status 0'");
      db.close();
      await f.closed;
      assert.ok(f.ended && f.state.state === "exit status 0");
    }),

    t.test("a restart of the server: the terminal goes on, and so does whoever watches", async () => {
      const s = await start({ PS1: "$ " }), id = await terminal(s), f = follow(s.base, id);
      await f.until("the prompt", () => f.live && f.text.includes("$"));
      s.child.kill("SIGTERM");
      await f.closed;
      assert.equal(f.ended, false);
      const again = await start({ PS1: "$ ", PLEICO_DATA: s.state });
      const g = follow(again.base, id, { at: f.at });
      await g.until("the stream", () => g.live);
      assert.equal(g.text, "", "nothing twice");
      await type(again, id, "echo s$((1))till\r");
      await g.until("the shell", () => g.text.includes("s1till"));
      g.close();
    }),
  ]);
});
