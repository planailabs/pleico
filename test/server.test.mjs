// The server's own habits: its settings in a file, its log, what a browser needn't fetch again, and what it
// tells the user of things that want to run by themselves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { anthropic, bin, cleanups, freePort, pleico } from "./helpers.mjs";
import { answers, setup, use, wait } from "./services-setup.mjs";

const share = path.resolve(import.meta.dirname, "..");

function folder() {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-server-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  mkdirSync(path.join(root, "state"));
  return path.join(root, "state");
}

/** A server with nothing in its environment but where its state is, and what it says. */
function bare(state, env = {}) {
  const child = spawn(bin, ["serve"], { env: { PATH: process.env.PATH, HOME: path.dirname(state), PLEICO_DATA: state, PLEICO_SHARE: share, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  child.stderr.on("data", (d) => (said += d));
  cleanups.push(() => child.kill("SIGKILL"));
  return { child, said: () => said };
}
const up = (base) => wait(`the server at ${base}`, () => fetch(`${base}/healthz`).then((r) => r.ok, () => false));

test("the server", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("reads .env in its state folder; the real environment goes first", async () => {
      const state = folder(), port = await freePort(), file = path.join(state, ".env");
      writeFileSync(file, `# for the server\nPLEICO_PORT=${port}\nexport PLEICO_LOG="debug"\nPLEICO_LOG_JSON=1\nSHOWN='from the file'\nHOME=/nonexistent\n`);
      const s = bare(state), base = `http://127.0.0.1:${port}`;
      await up(base);
      // The command line finds the server by the same file, without a port in its environment.
      assert.match((await pleico(state, ["status"], { env: { PLEICO_PORT: undefined } })).out, new RegExp(`runs at ${base}`));
      // What a task's commands see.
      const { id } = await (await fetch(`${base}/api/chats`, { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify({ workspace: state }) })).json();
      const { id: job } = await (await fetch(`${base}/api/chats/${id}/terminal`, { method: "POST", headers: { "x-pleico": "1" }, body: "{}" })).json();
      await fetch(`${base}/api/jobs/${job}/input`, { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify({ text: 'echo "[$SHOWN|$HOME]"\n' }) });
      await wait("the shell", async () => (await (await fetch(`${base}/api/jobs/${job}`)).json()).text.includes(`[from the file|${path.dirname(state)}]`));
      // Its log is JSON now, with each request, but not what came with it.
      await fetch(`${base}/oauth/callback?code=hush-code`);
      const lines = await wait("the log", () => { const l = s.said().trim().split("\n").map((x) => JSON.parse(x)); return l.some((x) => x.message.startsWith("GET /oauth/callback")) && l; });
      assert.ok(lines.some((l) => l.level === "info" && l.message === base && l.at > 1e12));
      assert.ok(lines.some((l) => l.level === "debug" && /^GET \/healthz: 200 after \d+ ms$/.test(l.message)));
      assert.ok(!s.said().includes("hush-code"));

      writeFileSync(file, "PLEICO_LOG=info\nKEY='hush\n");
      const bad = await pleico(state, ["status"]);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /\.env, line 2: the quote isn't closed/);
      assert.ok(!bad.err.includes("hush"));
      writeFileSync(file, "PLEICO_DATA=/elsewhere\n");
      assert.match((await pleico(state, ["status"])).err, /can't say where the state folder is/);
    }),

    t.test("logs from the level on that it is told, and nothing of requests otherwise", async () => {
      const quiet = folder(), usual = folder();
      const [a, b] = [await freePort(), await freePort()];
      const s = [bare(quiet, { PLEICO_PORT: String(a), PLEICO_LOG: "error" }), bare(usual, { PLEICO_PORT: String(b) })];
      await up(`http://127.0.0.1:${a}`); await up(`http://127.0.0.1:${b}`);
      assert.equal(s[0].said(), "");
      assert.equal(s[1].said(), `pleico: http://127.0.0.1:${b}\n`);
    }),

    t.test("sends a file of the page once, until it is another", async () => {
      const state = folder(), port = await freePort(), other = path.join(path.dirname(state), "share");
      mkdirSync(path.join(other, "web"), { recursive: true });
      const file = path.join(other, "web/core.js"), base = `http://127.0.0.1:${port}`;
      writeFileSync(file, "one");
      writeFileSync(path.join(other, "web/index.html"), "<title>pleico");
      bare(state, { PLEICO_PORT: String(port), PLEICO_SHARE: other });
      await up(base);
      const first = await fetch(`${base}/web/core.js`), tag = first.headers.get("etag");
      assert.deepEqual([first.status, await first.text(), first.headers.get("cache-control")], [200, "one", "no-cache"]);
      const get = (p, has) => fetch(base + p, { headers: { "if-none-match": has } });
      const again = await get("/web/core.js", `"x", W/${tag}`);
      assert.deepEqual([again.status, await again.text(), again.headers.get("etag")], [304, "", tag]);
      // The page itself keeps its policy.
      const page = await get("/", (await fetch(`${base}/`)).headers.get("etag"));
      assert.equal(page.status, 304);
      assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
      writeFileSync(file, "two");
      const changed = await get("/web/core.js", tag);
      assert.deepEqual([changed.status, await changed.text()], [200, "two"]);
    }),

    t.test("shows how a script begins that wants to run, and asks again after a no only if it changes", async () => {
      const long = Array.from({ length: 30 }, (_, i) => `echo line${i}`).join("\n");
      const s = await setup((body) => (answers(body) ? anthropic({ text: "ok" }) : use("trigger_add", { name: "watch", every: "1h", title: "T", prompt: "P", script: `${long}\necho hush-4711` })));
      await s.post("/api/secrets", { project: "p", name: "TOKEN", value: "echo line3" });
      const news = async () => (await s.get("/api/notifications")).history.filter((n) => /waits for you/.test(n.title));
      await s.ends(await s.task("go"));
      const [told] = await wait("the news", async () => { const n = await news(); return n.length && n; });
      assert.equal(told.title, "The trigger watch waits for you");
      assert.match(told.body, /^A task made or changed it, .*Its script:\n\n    echo line0\n/);
      assert.ok(told.body.includes("line14") && !told.body.includes("line15") && told.body.includes("only its beginning") && told.body.includes("***") && !told.body.includes("line3\n"));

      const trigger = async () => (await s.get("/api/automation"))[0].triggers.find((t) => t.name === "watch");
      const act = async (action, hash = "") => s.post("/api/triggers/action", { project: "p", name: "watch", action, hash });
      const waiting = async () => { const i = await s.get("/api/inbox"); return i.triggers.length + i.services.length; };
      assert.equal(await waiting(), 1);
      assert.match((await act("deny", "other")).error, /changed since you looked/);
      assert.equal((await act("deny", (await trigger()).hash)).status, 200);
      assert.deepEqual([(await trigger()).enabled, await waiting()], [false, 0]);
      // The same again is no news; another text asks.
      const put = (script) => { mkdirSync(s.file(".agents/services/web"), { recursive: true }); writeFileSync(s.file(".agents/services/web/SERVICE.md"), "---\nhealth: test -f here\n---\n"); writeFileSync(s.file(".agents/services/web/run"), script); };
      put("sleep 60");
      const d = await s.reach("web", "approval");
      const [service] = await news();
      assert.match(service.body, /^It comes from the repository, .*\n\n    sleep 60\n\nIts health check:\n\n    test -f here$/);
      assert.equal((await pleico(path.join(s.root, "state"), ["service", "deny", "web", "--project", "p"])).code, 0);
      await s.reach("web", "stopped");
      assert.equal(await waiting(), 0);
      assert.match((await s.act("web", "deny", d.digest)).error, /doesn't wait for your yes/);
      const before = (await news()).length;
      put("sleep 61");
      await s.reach("web", "approval");
      assert.equal((await news()).length, before + 1);
      // One that was switched off by hand stays off.
      await s.act("web", "stop");
      await s.reach("web", "stopped");
      put("sleep 62");
      await wait("the change", async () => (await s.service("web")).script === "sleep 62");
      assert.deepEqual([(await s.service("web")).enabled, (await news()).length], [false, before + 1]);
    }),

    t.test("a trigger that was refused asks again once a task changes it", async () => {
      let n = 0;
      const s = await setup((body) => (answers(body) ? anthropic({ text: "ok" }) : use("trigger_add", { name: "watch", every: "1h", title: "T", prompt: "P", script: ["true", "true", "false"][n++] })));
      const trigger = async () => (await s.get("/api/automation"))[0].triggers[0];
      await s.ends(await s.task("go"));
      const { hash } = await trigger();
      assert.equal((await pleico(path.join(s.root, "state"), ["trigger", "deny", "watch", "--project", "p"])).code, 0);
      await s.ends(await s.task("the same again"));
      assert.deepEqual([(await trigger()).hash, (await trigger()).enabled], [hash, false]);
      await s.ends(await s.task("another"));
      assert.deepEqual([(await trigger()).enabled, (await trigger()).waits], [true, true]);
      assert.equal((await s.get("/api/inbox")).triggers.length, 1);
    }),

    t.test("a service is in the inbox from its first failure on", async () => {
      const s = await setup();
      await s.save({ name: "bad", script: "exit 3" });
      await s.reach("bad", "backoff");
      const inbox = await s.get("/api/inbox");
      assert.deepEqual([inbox.count, inbox.services[0].service.name], [1, "bad"]);
    }),

    t.test("the sweeper's time zone, and the designer's own profile", async () => {
      const s = await setup();
      const settings = { enabled: true, expr: "0 9 * * *", older_than_days: 3, close: true, profile: "", prompt: "" };
      const next = async (tz) => { const r = await s.post("/api/sweeper", { ...settings, tz }); assert.equal(r.status, 200, r.error); return new Date((await s.get("/api/sweeper")).next); };
      assert.equal((await next("UTC")).getUTCHours(), 9);
      assert.equal((await next("")).getHours(), 9);
      assert.match((await s.post("/api/sweeper", { ...settings, tz: "Mars/Olympus" })).error, /time zone/);

      await s.configure((c) => { c.profiles.push({ ...c.profiles[0], name: "drafts", model: "draft-model" }); c.design_profile = "drafts"; });
      const design = async (more) => { const { id } = await s.post("/api/design", { goal: "Something", project: "p", ...more }); return (await s.get("/api/chats")).find((c) => c.id === id).profile; };
      assert.deepEqual([await design({}), await design({ profile: "anthropic" })], ["drafts", "anthropic"]);
      const { config } = await s.get("/api/config");
      assert.match((await s.post("/api/config", { ...config, design_profile: "gone" })).error, /gone/);
    }),
  ]);
});
