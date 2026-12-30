// The page of ideas and components: what is worked on, what there is, starting and finishing work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { anthropic, fakeProvider, isReview, sleep, start, verdict } from "./helpers.mjs";
import { answers, told, use, wait } from "./services-setup.mjs";
import { open, skip } from "./cdp.mjs";

test("ideas and components on the page", { skip }, async () => {
  let go = false;
  const p = await fakeProvider((b) => {
    if (isReview(b)) return verdict("allow");
    const all = told(b), n = answers(b);
    if (all.includes("Reflect on idea")) return n === 0 ? use("ask", { question: "Red or blue?", options: ["red"] }) : anthropic({ text: "ok" });
    if (all.includes("A new thing")) return n === 0 ? use("idea_save", { title: "Paint", content: "In red" }) : n === 1 ? use("idea_link", { id: 2, to: 1 }) : anthropic({ text: "ok" });
    if (all.includes("component above") && !go) return use("shell", { script: "sleep 0.2" });
    return anthropic({ text: "ok" });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.post("/api/projects", { id: "shop", name: "The shop", folder: s.workspace, devshell: "off" });
  const { id: idea } = await s.post("/api/ideas/save", { title: "Dark <i>mode</i>", content: "Because of the **night**" });
  const save = async (c) => { const r = await s.post("/api/components/save", c); assert.equal(r.status, 200, r.error); return r.id; };
  const one = await save({ title: "Colours as variables", description: "All of <b>them</b>", priority: "High", ideas: [idea], repos: { css: { project: "shop", git: "https://example.com/shop.git", note: "the css" } }, kv: { effort: "small" } });
  const two = await save({ title: "A switch", needs: [one], ideas: [idea] });
  const page = await open(s.base), press = (label) => page.js(`document.querySelector('[aria-label="${label}"]').click()`);
  const card = (id, text) => page.until(`"${text}" at component ${id}`, `document.querySelector('[aria-label^="Component ${id}:"]')?.innerText.includes(${JSON.stringify(text)})`);
  const shot = async (name, width) => {
    if (!process.env.SHOTS) return;
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    writeFileSync(`${process.env.SHOTS}/${name}-${width}.png`, Buffer.from((await page.send("Page.captureScreenshot", { captureBeyondViewport: true })).data, "base64"));
    await page.send("Emulation.clearDeviceMetricsOverride");
  };
  await page.click("Ideas");
  await page.see("Nothing at the moment.");
  // Names are text, whatever is in them.
  await page.see("Dark <i>mode</i>");
  await card(one, "High priority · ready to start · effort: small");
  await card(two, `needs ${one}, Colours as variables`);
  await page.see("0 of 2 components done");

  // Starting one that needs another takes a second thought.
  await press("Start…: A switch");
  await page.see("not done yet");
  await page.js(`document.querySelector("dialog[open] form, .dialog form, dialog form").requestSubmit()`);
  await page.see("it needs \"Colours as variables\"");
  await page.js(`location.reload()`);
  await sleep(300);
  await page.until("the page again", `!!document.querySelector('[aria-label="Start…: Colours as variables"]')`);
  await press("Start…: Colours as variables");
  await page.until("the project", `document.querySelector("dialog [name=project]")?.value === "shop"`);
  await page.js(`document.querySelector("dialog form").requestSubmit()`);
  await page.until("its task", `location.hash.startsWith("#/task/")`);
  await page.visit("ideas");
  await card(one, "being worked on");
  await page.until("it under now", `[...document.querySelectorAll("section")].some((x) => x.innerText.startsWith("Being worked on now") && x.innerText.includes("on Colours as variables"))`);

  // What is said here is written down, and stays an idea until one reflects on it. A question is found from here.
  await page.type('[aria-label="A new idea"]', "A new thing");
  await page.click("Write it down");
  await page.see("Linked to idea 1, Dark <i>mode</i>");
  await press("Reflect on it: Paint");
  await page.until("the question", `[...document.querySelectorAll("a")].some((a) => a.textContent === "Answer")`);
  await shot("ideas", 1200); await shot("ideas", 390);
  go = true;
  await wait("the end of the work", async () => (await s.get("/api/ideas")).components.find((c) => c.id === one).runs.every((r) => r.phase === "done"));
  await card(one, "ready to start");
  await press("Mark as done: Colours as variables");
  await page.until("it to be gone from what isn't done", `!document.querySelector('[aria-label^="Component ${one}:"]')`);
  await card(two, "ready to start");
  await page.see("1 of 2 components done");
  // Removing takes two clicks.
  await press("Remove: A switch");
  assert.equal((await s.get("/api/ideas")).components.length, 2);
  await page.js(`document.querySelector("[data-sure]").click()`);
  await wait("it to be removed", async () => (await s.get("/api/ideas")).components.length === 1);
});

test("a thought is noted on any page, with where one is", { skip }, async () => {
  const p = await fakeProvider((b) => (isReview(b) ? verdict("allow") : answers(b) === 0 && told(b).includes("thought") ? use("idea_save", { title: "Kept", content: "x" }) : anthropic({ text: "ok" })));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.post("/api/projects", { id: "shop", name: "The shop", folder: s.workspace, devshell: "off" });
  const made = await s.post("/api/graph/write", { project: "shop", nodes: [{ key: "api", type: "service", title: "API" }] });
  assert.equal(made.status, 200, made.error);
  const page = await open(s.base), toggle = `document.querySelector("#note-thought")`, form = `document.querySelector("#thought")`, field = `document.querySelector("#thought textarea")`;
  const shot = async (width) => {
    if (!process.env.SHOTS) return;
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    writeFileSync(`${process.env.SHOTS}/thought-${width}.png`, Buffer.from((await page.send("Page.captureScreenshot")).data, "base64"));
    await page.send("Emulation.clearDeviceMetricsOverride");
  };
  await page.visit("project/shop/graph/api");
  await page.until("the entry", `!!document.querySelector(".map-entry:not([hidden])") && !!document.querySelector("[data-version]")`);
  await page.js(`${toggle}.click()`);
  await page.until("the place", `${form}.innerText.includes("the map of shop, entry api, version ${made.write}") && document.activeElement === ${field}`);
  await page.type("#thought textarea", "A thought about this");
  await shot(1200); await shot(390);
  // What is typed stays when it is closed, and on another page.
  await page.js(`${field}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  assert.deepEqual(await page.js(`[${form}.checkVisibility(), document.activeElement === ${toggle}]`), [false, true]);
  await page.visit("projects");
  await page.js(`${toggle}.click()`);
  assert.deepEqual(await page.js(`[${field}.value, ${form}.innerText.includes("the map of shop, entry api")]`), ["A thought about this", true], "it belongs to where it began");
  await page.click("Note it");
  await page.until("that it is noted", `${form}.innerText.includes("Noted.") && ${field}.value === ""`);
  const runs = async () => (await s.get("/api/ideas")).runs.map((r) => [r.page, r.version]);
  await wait("the idea", async () => (await runs()).length === 1);
  assert.deepEqual(await runs(), [["project/shop/graph/api", made.write]]);
  await page.visit("search");
  await page.until("the new place, while nothing is typed", `${form}.innerText.includes("I was at search")`);
  // The place can be left out.
  await page.js(`document.querySelector("#thought [type=checkbox]").click()`);
  await page.type("#thought textarea", "A second thought");
  await page.click("Note it");
  await wait("the second idea", async () => (await runs()).length === 2);
  assert.ok((await runs()).some(([at]) => at === ""));
  // The page of ideas leads back to where it was said. The recorder has nothing else on it.
  await page.visit("ideas");
  await page.until("the way back", `[...document.querySelectorAll("#page a")].some((a) => a.textContent.startsWith("the map of shop, entry api") && a.hash === "#/project/shop/graph/api")`);
  await page.visit("recorder");
  await page.until("only the recorder", `!${toggle}.checkVisibility() && !${form}.checkVisibility()`);
});
