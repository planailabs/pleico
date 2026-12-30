// The map of a system on the page: looking at it as a list and a picture, changing it by hand, going back,
// and starting the task that maps. The picture is drawn by Mermaid under the page's own policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic, fakeProvider, isReview, start, startService, verdict } from "./helpers.mjs";
import { told, use, wait } from "./services-setup.mjs";
import { open, skip } from "./cdp.mjs";

const EVIL = '<img src=x onerror="hacked=1">"]; click n_shop "javascript:hacked=1"';

async function site(answer = () => anthropic({ text: "ok" })) {
  const p = await fakeProvider((b) => (isReview(b) ? verdict("allow") : answer(b)));
  const s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: p.url }), page = await open(s.base);
  await s.post("/api/projects", { id: "p", name: "Shop", folder: s.workspace, devshell: "off" });
  await page.js(`window.broken = []; document.addEventListener("securitypolicyviolation", (e) => broken.push(e.violatedDirective + " " + e.blockedURI))`);
  const graph = async (what, body = {}) => { const r = await s.post(`/api/graph${what && `/${what}`}`, { project: "p", ...body }); assert.ok(r.status < 300, r.error); return r; };
  const label = async (text) => { const b = `document.querySelector('[aria-label="${text}"]')`; await page.until(text, `!!${b} && ${b}.checkVisibility()`); await page.js(`${b}.click()`); };
  const choose = (name, value) => page.js(`{ const e = document.querySelector(${JSON.stringify(name)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change")); }`);
  const drawn = (id, there = true) => page.until(`${id} ${there ? "" : "not "}in the picture`, `!!document.querySelector('.map-canvas g[data-id="${id}"]') === ${there} && !!document.querySelector(".map-canvas svg")`);
  // An entry that is shown already is read and drawn again: what was there before has to be gone.
  const pick = async (key) => { const b = `document.querySelector('.map-tree [data-key="${key}"]')`; await page.until(key, `!!${b}`); await page.js(`document.querySelector(".map-entry .note")?.setAttribute("data-old", ""); ${b}.click()`); await page.until(`${key} to be shown`, `!document.querySelector(".map-entry .note[data-old]") && document.querySelector(".map-entry .note")?.textContent.startsWith(${JSON.stringify(`${key} ·`)})`); };
  return { ...s, page, graph, label, choose, drawn, pick, asked: p.requests };
}

test("the map on the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("it is drawn, searched and changed by hand, and every change can be taken back", async () => {
      const { page, graph, label, choose, drawn, pick, ...s } = await site();
      await page.visit("project/p/graph");
      await page.see("Nothing is in it yet.");
      await page.click("New entry");
      await page.type("[name=key]", "shop");
      await page.type("[name=title]", EVIL);
      await page.click("Save");
      await page.see("Write 1: 1 added.");
      await drawn("n_shop");
      // Whatever a name says, it is only text, in the picture as everywhere else.
      assert.ok((await page.js(`document.querySelector(".map-canvas").textContent.replace(/\\s/g, "")`)).includes(EVIL.replace(/\s/g, "")));
      assert.deepEqual(await page.js(`[document.querySelectorAll(".map-canvas :is(a, img, image, script, foreignObject)").length, window.hacked ?? 0]`), [0, 0]);

      // Another type has other fields, and what was typed stays.
      await page.click("New entry");
      await page.type("[name=key]", "shop.api");
      await page.type("[name=title]", "The API");
      await page.type("[name=parent]", "nowhere");
      await choose("#edit-fields [name=type]", "service");
      await page.type("[name=f_port]", "80a");
      await page.click("Save");
      await page.see("port has to be a number.");
      await page.type("[name=f_port]", "8080");
      await page.click("Save");
      await page.see('there is no entry "nowhere" to be its parent');
      await page.type("[name=parent]", "shop");
      await page.type("[name=sources]", "src/api.c:1-9");
      await page.click("Save");
      await drawn("n_shop_api");
      assert.deepEqual((({ title, parent, fields, sources }) => ({ title, parent, fields, sources }))(await graph("entry", { key: "shop.api" })), { title: "The API", parent: "shop", fields: { port: 8080 }, sources: ["src/api.c:1-9"] });
      await page.see("src/api.c:1-9");

      // An edge to something an agent has added meanwhile; the page says that there is news, and waits.
      await graph("write", { nodes: [{ key: "db", type: "data-store", title: "Orders", description: "Kept **here**" }, { key: "shop.api.pay", type: "function", title: "pay", parent: "shop.api" }] });
      await page.see("The map was changed.");
      await page.click("Show it");
      await drawn("n_db");
      await page.click("New edge");
      await choose("#edit-fields [name=type]", "calls");
      await page.type("[name=to]", "db");
      await page.click("Save");
      await page.see("calls can't lead to a data-store");
      await choose("#edit-fields [name=type]", "writes");
      await page.type("[name=label]", "new orders");
      await page.click("Save");
      await page.until("the arrow", `document.querySelector(".map-canvas").textContent.includes("new orders")`);

      // Only what was changed is sent, so that what somebody else changes in the meantime stays.
      await page.js(`[...document.querySelectorAll(".map-entry button")].find((b) => b.textContent === "Edit").click()`);
      await graph("write", { nodes: [{ key: "shop.api", description: "By an agent" }] });
      await page.type("[name=title]", "API");
      await page.type("[name=f_port]", "");
      await page.click("Save");
      await page.see("By an agent");
      assert.deepEqual((await graph("entry", { key: "shop.api" })).fields, {});

      // A click in the picture chooses, too.
      await page.js(`document.querySelector('.map-canvas g[data-id="n_db"] text').dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
      await page.until("the store", `document.querySelector(".map-entry strong")?.textContent === "here"`);
      assert.equal(await page.js("location.hash"), "#/project/p/graph/db");
      await pick("shop.api");
      await page.click("Show this part");
      await drawn("n_shop_api_pay");
      await drawn("n_shop", false);
      await drawn("n_db");
      await choose('[aria-label="What is around it"]', "0");
      await drawn("n_db", false);
      await page.js(`Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { window.copied = t; } } })`);
      await page.click("Copy as Mermaid");
      await page.see("Copied.");
      assert.equal(await page.js("copied"), (await graph("draw", { node: "shop.api", depth: 1, around: 0 })).text);

      await page.type('[aria-label="Search the map"]', "pay");
      await page.see("1 entry in API");
      await page.type('[aria-label="Search the map"]', "zebra");
      await page.see("Nothing fits.");
      await page.js(`{ const i = document.querySelector('[aria-label="Search the map"]'); i.value = ""; i.oninput(); }`);

      // Removing says what goes along, and can be undone at once.
      await pick("shop.api");
      await page.click("Remove");
      await page.see("This removes API with 1 entry in it and 1 edge");
      await page.click("Remove it");
      await page.see("3 removed.");
      assert.equal((await graph("")).nodes.length, 2);
      await page.click("Undo");
      await page.see("3 added.");
      await pick("shop.api");
      await page.click("What it said before");
      await page.until("the change of the title", `[...document.querySelectorAll(".map-entry .map-change")].some((c) => c.querySelector("del")?.textContent === "The API" && c.querySelector("ins")?.textContent === "API")`);
      await page.js(`[...document.querySelectorAll(".map-entry .item")].find((i) => i.querySelector("del")?.textContent === "The API").querySelector("button").click()`);
      await page.until("the old title", `document.querySelector(".map-entry h2").textContent === "The API"`);

      await page.click("History");
      await page.see("What was written to the map");
      await label("Undo write 1");
      await page.see("1 entry is in it (shop.api)");
      assert.deepEqual(await page.js("broken"), []);
      page.close();
    }),

    t.test("types are changed for the project, and what is there has to fit", async () => {
      const { page, graph, label, choose, ...s } = await site();
      await graph("write", { nodes: [{ key: "a", type: "service", title: "A", fields: { port: 1 } }] });
      await page.visit("project/p/graph/types");
      await label("Edit the type service");
      await page.type("[name=fields]", '{"language": {"kind": "text"}, "owner": {"kind": "choice", "options": ["web", "ops"]}}');
      await page.click("Save");
      await page.see('a: the type service has no field "port"');
      await page.type("[name=fields]", '{"language": {"kind": "text"}, "port": {"kind": "number"}, "owner": {"kind": "choice", "options": ["web", "ops"]}}');
      await page.click("Save");
      await page.see("Fields: language, port, owner");
      await page.see("changed here");
      const { def } = (await graph("types")).nodes.find((x) => x.name === "service");
      assert.deepEqual([Object.keys(def.fields), def.shape], [["language", "port", "owner"], "round"]);
      await page.click("New type of edge");
      await page.type("[name=name]", "pays");
      await page.type("[name=to]", "service");
      await page.click("Save");
      await page.see("From anything to service");
      await label("Edit the type pays");
      await page.sure("Remove");
      await page.until("it to be gone", `!document.body.innerText.includes("From anything to service")`);
      // The form of an entry has the new field.
      await page.visit("project/p/graph/a");
      await page.click("Edit");
      await choose("[name=f_owner]", "ops");
      await page.click("Save");
      await wait("the owner", async () => (await graph("entry", { key: "a" })).fields.owner === "ops");
      page.close();
    }),

    t.test("a task that maps is started for all of it or for a part, and the entry names it", async () => {
      const { page, graph, ...s } = await site((b) => (b.messages.length < 3 ? use("graph_write", { nodes: [{ key: "api", type: "service", title: "Found by the task" }] }) : anthropic({ text: "Mapped." })));
      await page.visit("project/p/graph");
      await page.click("Map the system");
      await page.type("[name=what]", "The API above all");
      await page.click("Start");
      await page.until("the task", `location.hash.startsWith("#/task/")`);
      await page.see("Mapped.");
      const [t1] = await s.get("/api/chats");
      assert.deepEqual([t1.kind, t1.project, t1.title], ["map", "p", "Map Shop"]);
      assert.match(told(s.asked[0].body), /The API above all/);
      await page.visit("project/p/graph/api");
      await page.until("who wrote it", `document.querySelector(".map-entry .note a")?.hash === ${JSON.stringify(`#/task/${t1.id}`)}`);
      await page.click("Update this part");
      await page.click("Start");
      await wait("the second task", async () => (await s.get("/api/chats")).some((x) => x.title === "Map api"));
      page.close();
    }),

    t.test("some 300 entries are drawn on a narrow page as well, where the list and the picture take turns", async () => {
      const { page, graph } = await site();
      const nodes = Array.from({ length: 6 }, (_, a) => [{ key: `s${a}`, type: "service", title: `Service ${a}` }, ...Array.from({ length: 50 }, (_, b) => ({ key: `s${a}.f${b}`, type: "function", title: `f_${b}`, parent: `s${a}` }))]).flat();
      await graph("write", { nodes, edges: Array.from({ length: 150 }, (_, i) => ({ from: `s${i % 6}.f${i % 50}`, type: "calls", to: `s${(i * 7 + 1) % 6}.f${(i * 3) % 50}` })) });
      await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await page.visit("project/p/graph");
      await page.see("306 entries and 150 edges");
      assert.equal(await page.js(`document.querySelector(".map-picture").checkVisibility()`), false);
      await page.click("Picture");
      await page.until("all of them", `document.querySelectorAll(".map-canvas g.node").length === 300`);
      assert.ok(await page.js(`document.querySelector(".map-picture").checkVisibility() && !document.querySelector(".map-side").checkVisibility()`));
      assert.ok(await page.js("document.documentElement.scrollWidth <= 390"));
      await page.click("Fit");
      assert.ok(await page.js(`document.querySelector(".map-canvas svg").getBoundingClientRect().height < 700`));
      assert.deepEqual(await page.js("broken"), []);
      page.close();
    }),
  ]);
});
