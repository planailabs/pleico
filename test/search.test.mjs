// The search through conversations: plain text and regular expressions, by pages, and without holding up the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { anthropic, fakeProvider, pleico, sleep, start } from "./helpers.mjs";
import { wait } from "./services-setup.mjs";
import { open, shot, skip } from "./cdp.mjs";

async function site() {
  const p = await fakeProvider((b) => anthropic({ text: b.tool_choice?.type === "none" ? "THE SUMMARY" : "ok", tokens: 42000 }));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.post("/api/projects", { id: "p", name: "My site", folder: s.workspace, devshell: "off" });
  await s.post("/api/secrets", { project: "p", name: "KEY", value: "hunter2-secret" });
  const task = async (prompt) => {
    const { id, error } = await s.post("/api/chats", { project: "p", prompt });
    assert.ok(id, error);
    await wait("its end", async () => (await s.get(`/api/chats/${id}/events/0`)).task.state === "done");
    return id;
  };
  /** Asks again until it is there, as the page does. */
  const search = async (wanted) => {
    for (let i = 0; i < 400; i++) { const r = await s.post("/api/search", { text: "", ...wanted }); if (r.status !== 202) return r; await sleep(30); }
    assert.fail("the search never ended");
  };
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db")); try { d.exec("PRAGMA busy_timeout = 10000"); return d.prepare(sql).all(...args); } finally { d.close(); } };
  return { ...s, task, search, db };
}
const texts = (r) => r.tasks.flatMap((t) => t.hits.map((h) => h.text));

test("search", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("plain text, expressions, secrets, and what is summarised", async () => {
      const s = await site();
      const id = await s.task("Error 404 in shop.js\nERROR 7: Ünder way\nthe key is hunter2-secret");
      assert.deepEqual(texts(await s.search({ text: "error" })), ["Error 404 in shop.js", "ERROR 7: Ünder way"]);
      assert.deepEqual(texts(await s.search({ text: "ünder" })), ["ERROR 7: Ünder way"]);
      assert.deepEqual(texts(await s.search({ text: "error \\d+" })), []);
      assert.deepEqual(texts(await s.search({ text: "error \\d{3}", regex: true })), ["Error 404 in shop.js"]);
      assert.deepEqual(texts(await s.search({ text: "^error.*WAY$", regex: true })), ["ERROR 7: Ünder way"]);
      const bad = await s.search({ text: "a(b", regex: true });
      assert.equal(bad.status, 400);
      assert.match(bad.error, /unclosed group/);
      assert.match((await s.search({ text: " " })).error, /what to look for/);
      assert.match((await s.search({ text: "x", task: "c1" })).error, /no task c1/);
      // Neither what it is nor whether it is there.
      for (const regex of [false, true]) assert.deepEqual(texts(await s.search({ text: "hunter", regex })), []);
      assert.deepEqual(texts(await s.search({ text: "key is", regex: true })), ["the key is ***"]);
      let [hit] = (await s.search({ text: "shop.js" })).tasks[0].hits;
      assert.deepEqual([hit.n, hit.kind, hit.summarised], [1, "user", false]);
      // Compacted, with nothing kept word for word.
      s.db("INSERT INTO events (task, kind, text, raw, at) VALUES (?, 'compact', 'SUM', 'TAIL', 1)", id);
      [hit] = (await s.search({ text: "shop.js" })).tasks[0].hits;
      assert.equal(hit.summarised, true);
      assert.equal((await s.search({ text: "sum" })).tasks[0].hits[0].summarised, false);
      const run = await pleico(s.state, ["search", "error \\d{3}", "--regex"]);
      assert.match(run.out, /user: Error 404 in shop\.js/);
      await wait("nothing to be left behind", async () => !readdirSync(path.join(s.state, "run")).some((f) => f.startsWith("q")));
    }),

    t.test("by pages, and the server answers others meanwhile", async () => {
      const s = await site(), id = await s.task(Array.from({ length: 250 }, (_, i) => `row ${i}`).join("\n"));
      const first = await s.search({ text: "row" });
      assert.deepEqual([first.more, first.tasks[0].count, first.tasks[0].hits.length], [false, 250, 3]);
      const page = (n) => s.search({ text: "^row", regex: true, task: id, page: n });
      const [a, c, d] = [await page(1), await page(3), await page(4)];
      assert.deepEqual([a.more, a.tasks[0].hits[0].text, a.tasks[0].hits.length, c.more, c.tasks[0].hits[0].text, c.tasks[0].hits.length, d.tasks[0].hits], [true, "row 0", 100, false, "row 200", 50, []]);
      const made = s.db("SELECT created FROM tasks WHERE id = ?", id)[0].created;
      for (let i = 0; i < 25; i++) {
        s.db("INSERT INTO tasks (id, title, workspace, project, created) VALUES (?, ?, '/', 'p', ?)", `c1-${10 + i}`, `T${i}`, made);
        s.db("INSERT INTO events (task, kind, text, at) VALUES (?, 'user', 'many of these', 1)", `c1-${10 + i}`);
      }
      const [one, two] = [await s.search({ text: "many of" }), await s.search({ text: "many of", page: 2 })];
      assert.deepEqual([one.more, one.tasks.length, two.more, two.tasks.length], [true, 20, false, 5]);
      assert.equal(new Set([...one.tasks, ...two.tasks].map((x) => x.id)).size, 25);
      // What takes other engines for ever, on a line that is long.
      s.db("INSERT INTO events (task, kind, text, at) VALUES (?, 'tool_result', ?, 1)", id, `${"a".repeat(3e6)}!`);
      const slow = s.search({ text: "(a+)+$|(a|aa)+b", regex: true });
      let worst = 0;
      for (let i = 0; i < 10; i++) { const at = performance.now(); await s.get("/healthz").catch(() => {}); worst = Math.max(worst, performance.now() - at); await sleep(20); }
      assert.deepEqual((await slow).tasks, []);
      assert.ok(worst < 2000, `the server took ${worst} ms`);
      const [long] = (await s.search({ text: "a!", regex: true })).tasks[0].hits;
      assert.ok(long.text.length < 500 && long.text.endsWith("a!"), long.text);
    }),

    t.test("on the page", { skip }, async () => {
      const s = await site(), id = await s.task(Array.from({ length: 150 }, (_, i) => `row ${i}`).join("\n")), page = await open(s.base);
      await page.visit("search");
      await page.type("#page [name=text]", "row \\d+$");
      await page.js(`document.querySelector("#page form").requestSubmit()`);
      await page.see("No conversation has that.");
      await page.js(`document.querySelector("#page [name=regex]").click()`);
      await page.js(`document.querySelector("#page form").requestSubmit()`);
      await page.see("150 lines");
      await page.see("1. You: row 2");
      assert.equal(await page.js(`document.querySelector("#page .card .glyph").getAttribute("aria-label")`), "done");
      await shot(page, "search");
      await page.click("All of them");
      await page.see("1. You: row 99");
      assert.equal(await page.js(`document.body.innerText.includes("row 100")`), false);
      await page.click("More lines");
      await page.see("1. You: row 149");
      assert.equal(await page.js(`document.querySelectorAll("#page pre").length`), 150);
      await page.type("#page [name=text]", "a(b");
      await page.js(`document.querySelector("#page form").requestSubmit()`);
      await page.see("unclosed group");
      page.close();
    }),
  ]);
});
