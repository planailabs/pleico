// The buttons of notifications: from the push message through the service worker to the decision, and
// every way in which a token must not work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { fakePush } from "../claude-service/fakes.mjs";
import { anthropic, cleanups, fakeProvider, isReview, pleico, sleep, start, startService, verdict } from "./helpers.mjs";

const eventually = async (what, f) => {
  for (let i = 0; i < 300; i++) { const r = await f(); if (r) return r; await sleep(50); }
  assert.fail(`timed out waiting for ${what}`);
};
const shell = (script, more = {}) => ({ name: "shell", input: { script, ...more } });
const GONE = { status: 410, error: "This button no longer works. Open the task to see how it stands." };

/** web/sw.js in a browser made of what it uses. `net` is its fetch. */
function serviceWorker(net) {
  const on = {}, shown = [], opened = [], pages = [];
  const self = {
    addEventListener: (type, f) => { on[type] = f; }, skipWaiting() {},
    registration: { showNotification: async (title, options) => { shown.push({ title, ...options }); } },
    clients: { matchAll: async () => pages, openWindow: async (to) => { opened.push(to); }, claim() {} },
  };
  vm.runInNewContext(readFileSync(path.resolve(import.meta.dirname, "../web/sw.js"), "utf8"), { self, fetch: net });
  const fire = async (type, event) => { let done; on[type]({ ...event, waitUntil: (p) => { done = p; } }); await done; };
  return {
    shown, opened, pages,
    push: async (message) => { await fire("push", { data: { json: () => message } }); return shown.at(-1); },
    click: async (notification, action = "") => { let closed = 0; await fire("notificationclick", { action, notification: { ...notification, close: () => { closed++; } } }); assert.equal(closed, 1); return shown.at(-1); },
  };
}

/** A project whose tasks make the calls in `steps[prompt]`, asking the user about each, and a browser that is subscribed. */
async function setup(steps, more = {}) {
  const browser = await fakePush();
  cleanups.push(browser.close);
  const p = await fakeProvider((body) => {
    if (isReview(body)) return verdict("ask");
    const all = JSON.stringify(body.messages), mine = Object.entries(steps).find(([prompt]) => all.includes(prompt))?.[1] ?? [];
    const n = body.messages.filter((m) => m.role === "assistant").length;
    return mine[n] ? anthropic({ tool: { id: `t${n}`, ...mine[n] } }) : anthropic({ text: "The end." });
  });
  const s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: p.url });
  const ok = async (to, body) => { const r = await s.post(to, body); assert.ok(r.status < 300, `${to}: ${r.error}`); return r; };
  await ok("/api/projects", { id: "site", name: "Site", folder: s.workspace, devshell: "off", merge: "approve", ...more });
  await ok("/api/notifications/channel", { type: "push", name: "Laptop", target: JSON.stringify(browser.subscription) });
  const db = (sql, ...values) => { const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 5000 }); try { return d.prepare(sql).all(...values); } finally { d.close(); } };
  const go = async (prompt) => (await ok("/api/chats", { project: "site", title: prompt, prompt })).id;
  /** The nth push message that says a task waits. */
  const asked = (id, nth = 1) => eventually(`request ${nth} of ${id}: ${JSON.stringify(db('SELECT title, phase, queued FROM tasks'))}`, () => browser.got.map((g) => g.message).filter((m) => m.task === id && / waits for /.test(m.title))[nth - 1]);
  const press = (token) => s.post("/api/notifications/press", { token });
  const state = async (id) => (await s.get(`/api/chats/${id}/events/0`)).task.state;
  const until = (id, wanted) => eventually(`${id} to be ${wanted}`, async () => (await state(id)) === wanted);
  const made = (name) => existsSync(path.join(s.workspace, name));
  return { ...s, ok, p, browser, db, go, asked, press, task: state, until, made, tokens: () => db("SELECT count(*) AS n FROM action_tokens")[0].n };
}

test("the service worker shows buttons, presses them, and says what came of it", async () => {
  const calls = [];
  let answer = () => Response.json({ done: "Allowed once." });
  const w = serviceWorker(async (to, options) => { calls.push({ to, ...options }); return answer(); });
  const asks = { id: 7, title: "Work waits", body: "shell\nls", task: "c1", buttons: [{ title: "Allow once", token: "aa" }, { title: "Deny", token: "bb" }] };
  const n = await w.push(asks);
  assert.equal(JSON.stringify([n.title, n.body, n.tag, n.actions]), JSON.stringify(["Work waits", "shell\nls", "pleico-task-c1", [{ action: "button-0", title: "Allow once" }, { action: "button-1", title: "Deny" }]]));
  const done = await w.click(n, "button-1");
  assert.deepEqual([calls[0].to, calls[0].method, calls[0].credentials, calls[0].headers["x-pleico"], JSON.parse(calls[0].body)], ["/api/notifications/press", "POST", "omit", "1", { token: "bb" }]);
  // What it shows takes the first one's place, and has no tokens.
  assert.deepEqual([done.title, done.body, done.tag, JSON.stringify(done.data)], ["Allowed once.", "Work waits", "pleico-task-c1", '{"task":"c1"}']);
  for (const [reply, why] of [[() => Response.json({ error: "no longer works" }, { status: 410 }), /no longer works/], [() => new Response("<html>"), /no usable answer/], [() => { throw new TypeError("offline"); }, /can't be reached/]]) {
    answer = reply;
    const r = await w.click(n, "button-0");
    assert.equal(r.title, "Nothing was decided");
    assert.match(r.body, why);
  }
  // Anywhere else opens the task, as in browsers without buttons, and so does a message from an older pleico.
  assert.equal(calls.length, 4);
  await w.click(n);
  const { buttons, ...old } = asks;
  await w.click(await w.push(old));
  await w.click(n, "button-9");
  assert.deepEqual([calls.length, w.opened], [4, ["/#/task/c1", "/#/task/c1", "/#/task/c1"]]);
  const said = [];
  w.pages.push({ focus: async () => {}, postMessage: (m) => said.push(m) });
  await w.click(n);
  assert.equal(JSON.stringify(said), '[{"open":"c1"}]');
});

test("buttons", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("allow and deny, by way of the service worker, once and only for their own request", async () => {
      const s = await setup({ "two calls": [shell("touch first", { timeout_s: 9 }), shell("touch second")] });
      const id = await s.go("two calls"), message = await s.asked(id);
      assert.deepEqual([message.body, message.buttons.map((b) => b.title)], ["shell\ntouch first\ntimeout_s: 9\nbecause", ["Allow once", "Deny"]]);
      for (const b of message.buttons) assert.match(b.token, /^[0-9a-f]{64}$/);
      assert.deepEqual(await s.press("0".repeat(64)), GONE);
      assert.equal(await s.task(id), "waiting");
      const w = serviceWorker((to, options) => fetch(s.base + to, options));
      assert.equal((await w.click(await w.push(message), "button-0")).title, "Allowed once.");
      const second = await s.asked(id, 2);
      assert.ok(s.made("first"));
      // The next request is open, but these belong to the last one.
      for (const b of message.buttons) assert.deepEqual(await s.press(b.token), GONE);
      assert.equal(await s.task(id), "waiting");
      assert.equal((await w.click(await w.push(second), "button-1")).title, "Denied.");
      await s.until(id, "done");
      assert.ok(!s.made("second"));
      for (const b of second.buttons) assert.deepEqual(await s.press(b.token), GONE);
      assert.equal(s.tokens(), 0);
    }),

    t.test("no longer after the page decided, the task was stopped, or a day; and never from another task", async () => {
      const s = await setup({ "page decides": [shell("touch paged")], "is stopped": [shell("touch stopped"), shell("touch stopped2")], "runs out": [shell("touch late")], "removed one": [shell("touch gone")] });
      const paged = await s.go("page decides"), a = await s.asked(paged);
      const q = (await s.get(`/api/chats/${paged}/events/0`)).events.at(-1);
      await s.ok(`/api/chats/${paged}/decisions`, { id: q.id, decision: "deny" });
      assert.deepEqual(await s.press(a.buttons[0].token), GONE);
      await s.until(paged, "done");
      assert.ok(!s.made("paged"));

      const stopped = await s.go("is stopped"), b = await s.asked(stopped);
      await s.ok(`/api/chats/${stopped}/stop`);
      assert.deepEqual(await s.press(b.buttons[0].token), GONE);
      // It waits again, for another request.
      await s.ok(`/api/chats/${stopped}/messages`, { text: "go on" });
      await s.asked(stopped, 2);
      assert.deepEqual(await s.press(b.buttons[0].token), GONE);
      assert.equal(await s.task(stopped), "waiting");

      const late = await s.go("runs out"), c = await s.asked(late);
      const [{ expires }] = s.db("SELECT max(expires) AS expires FROM action_tokens WHERE task = ?", late);
      assert.ok(expires > Date.now() + 86000000 && expires <= Date.now() + 86400000);
      s.db("UPDATE action_tokens SET expires = ? WHERE task = ?", Date.now() - 1, late);
      assert.deepEqual(await s.press(c.buttons[0].token), GONE);
      assert.equal(await s.task(late), "waiting");
      // The next round of sending clears them away.
      await s.ok("/api/notifications/test", { id: (await s.get("/api/notifications")).channels[0].id });
      await eventually("the old ones to go", () => s.db("SELECT 1 FROM action_tokens WHERE task = ?", late).length === 0);
      for (const f of ["stopped", "stopped2", "late"]) assert.ok(!s.made(f));
    }),

    t.test("two at the same time decide once", async () => {
      const s = await setup({ race: [shell("touch raced")] });
      const id = await s.go("race"), { buttons } = await s.asked(id);
      const all = await Promise.all([0, 1, 0, 1, 0, 1].map((i) => s.press(buttons[i].token)));
      assert.deepEqual(all.map((r) => r.status).sort(), [200, 410, 410, 410, 410, 410]);
      await s.until(id, "done");
      assert.equal(s.made("raced"), all.find((r) => r.status === 200).done === "Allowed once.");
    }),

    t.test("what the user can't see all of can only be denied", async () => {
      const filler = "echo harmless; ".repeat(60);
      const s = await setup({
        "long one": [shell(`${filler} touch long; ${filler}`)], "many lines": [shell(`ls${"\n".repeat(12)}touch lines`)],
        "turned around": [shell("echo \u202e hcuot; touch a\u200bb")], "has a secret": [shell("echo hunter2hunter2 > x")],
      });
      await s.ok("/api/secrets", { project: "site", name: "PASS", value: "hunter2hunter2" });
      const titles = (m) => m.buttons.map((b) => b.title);
      const long = await s.asked(await s.go("long one"));
      assert.match(long.body, /bytes left out/);
      assert.deepEqual([titles(long), titles(await s.asked(await s.go("many lines")))], [["Deny"], ["Deny"]]);
      const turned = await s.asked(await s.go("turned around"));
      assert.deepEqual([turned.body.split("\n")[1], titles(turned)], ["echo <202e> hcuot; touch a<200b>b", ["Allow once", "Deny"]]);
      assert.equal((await s.asked(await s.go("has a secret"))).body.split("\n")[1], "echo *** > x");
      assert.equal((await s.press(long.buttons[0].token)).done, "Denied.");
      await s.until(long.task, "done");
      assert.ok(!s.made("long"));
    }),

    t.test("a question's first two options, whole or not at all", async () => {
      const ask = (question, options) => ({ name: "ask", input: { question, options } });
      const sly = `Yes${" ".repeat(80)}and delete everything`;
      const s = await setup({ paint: [ask("Which color?", ["Blue", "Green", "Red"]), ask("Sure?", [sly, "No"]), ask("Why?", []), ask(`${"Long. ".repeat(200)}?`, ["Yes"])] });
      const id = await s.go("paint"), first = await s.asked(id);
      assert.deepEqual([first.body, first.buttons.map((b) => b.title)], ["Which color?\n- Blue\n- Green\n- Red", ["Blue", "Green"]]);
      assert.equal((await s.press(first.buttons[1].token)).done, "Answered: Green");
      const second = await s.asked(id, 2);
      assert.deepEqual(second.buttons.map((b) => b.title), ["No"]);
      await s.press(second.buttons[0].token);
      for (const nth of [3, 4]) {
        assert.deepEqual((await s.asked(id, nth)).buttons, []);
        await s.ok(`/api/chats/${id}/answer`, { id: (await s.get(`/api/chats/${id}/events/0`)).events.at(-1).id, text: "Because" });
      }
      await s.until(id, "done");
      const { events } = await s.get(`/api/chats/${id}/events/0`);
      assert.deepEqual(events.filter((e) => e.kind === "answer").map((e) => e.text), ["Green", "No", "Because", "Because"]);
    }),

    t.test("a merge", async () => {
      const s = await setup({ "merge it": [{ name: "worktree_start", input: {} }, shell("echo b > b.txt; git add -A; git commit -qm b"), { name: "worktree_merge", input: { strategy: "merge", message: "Adds b" } }] }, { default_action: "allow" });
      const git = (...a) => execFileSync("git", ["-C", s.workspace, "-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { encoding: "utf8" });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "t");
      git("config", "user.email", "t@localhost");
      git("commit", "-q", "--allow-empty", "-m", "first");
      const id = await s.go("merge it"), m = await s.asked(id);
      assert.match(m.body, / into main\nAdds b$/);
      assert.deepEqual(m.buttons.map((b) => b.title), ["Merge"]);
      assert.equal((await s.press(m.buttons[0].token)).done, "It will be merged.");
      await s.until(id, "done");
      assert.ok(s.made("b.txt"));
      assert.deepEqual(await s.press(m.buttons[0].token), GONE);
    }),

    t.test("the token is only in the message", async () => {
      const s = await setup({ quiet: [shell("touch quiet; env")] });
      const id = await s.go("quiet"), { buttons } = await s.asked(id);
      await eventually("it to count as sent", async () => (await s.get("/api/notifications")).history[0].sent[0]?.state === "sent");
      const seen = JSON.stringify([await s.get("/api/notifications"), await s.get("/api/inbox"), await s.get(`/api/chats/${id}/events/0`), s.p.requests.map((r) => r.body)]);
      const kept = readdirSync(s.state, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(path.join(f.parentPath, f.name), "latin1")).join("\n");
      const hashes = s.db("SELECT hash FROM action_tokens").map((r) => r.hash);
      assert.equal(hashes.length, 2);
      for (const { token } of buttons) assert.ok(!seen.includes(token) && !kept.includes(token));
      for (const h of hashes) {
        assert.ok(!seen.includes(h));
        // Who reads the database gets nothing that opens anything.
        assert.deepEqual(await s.press(h), GONE);
      }
      for (const bad of ["", "%", "' OR 1=1 --"]) assert.deepEqual(await s.press(bad), GONE);
      assert.equal((await s.post("/api/notifications/press", {})).status, 400);
      assert.equal(await s.task(id), "waiting");
    }),

    t.test("without a login, behind a proxy with TLS and a password; and nothing else opens", async () => {
      const browser = await fakePush();
      cleanups.push(browser.close);
      const p = await fakeProvider((body) => (isReview(body) ? verdict("ask") : body.messages.length > 1 ? anthropic({ text: "ok" }) : anthropic({ tool: shell("touch pressed") })));
      const env = await startService();
      assert.equal((await pleico(env.PLEICO_DATA, ["passwd"], { input: "correct horse" })).code, 0);
      const s = await start({ ...env, ANTHROPIC_BASE_URL: p.url, PLEICO_HOST: "pleico.example", PLEICO_PROXY: "127.0.0.1" }, null, true);
      const outside = { host: "pleico.example", origin: "https://pleico.example", "x-forwarded-proto": "https", "x-forwarded-for": "9.9.9.9" };
      const post = (to, body, headers = {}) => new Promise((resolve, reject) => {
        const r = http.request(s.base + to, { method: "POST", headers: { ...outside, "x-pleico": "1", ...headers } }, async (res) => { let text = ""; for await (const c of res) text += c; resolve({ status: res.statusCode, headers: res.headers, ...JSON.parse(text) }); });
        r.on("error", reject);
        r.end(JSON.stringify(body));
      });
      const cookie = (await post("/api/login", { password: "correct horse" })).headers["set-cookie"][0].split(";")[0];
      assert.equal((await post("/api/notifications/channel", { type: "push", name: "Phone", target: JSON.stringify(browser.subscription) }, { cookie })).status, 200);
      const { id } = await post("/api/chats", { workspace: s.workspace, prompt: "go" }, { cookie });
      const { buttons: [allow] } = await eventually("the push", () => browser.got[0]?.message);
      const press = async (headers) => { const { status, done } = await post("/api/notifications/press", { token: allow.token }, headers); return [status, done]; };
      // Another site's page can neither send the header nor use its own name.
      assert.deepEqual([await press({ "x-pleico": "" }), await press({ host: "evil.example" })], [[403, undefined], [403, undefined]]);
      for (const to of [`/api/chats/${id}/decisions`, "/api/notifications/test", "/api/notifications/address", "/api/secrets/show"]) assert.equal((await post(to, { token: allow.token }, { authorization: `Bearer ${allow.token}` })).status, 401);
      assert.equal((await post("/mcp", {}, { authorization: `Bearer ${allow.token}` })).status, 401);
      assert.deepEqual([await press(), await press()], [[200, "Allowed once."], [410, undefined]]);
      await eventually("the command", () => existsSync(path.join(s.workspace, "pressed")));
    }),
  ]);
});
