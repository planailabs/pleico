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
    if (all.includes("A new thing")) return n === 0 ? use("ask", { question: "Red or blue?", options: ["red"] }) : n === 1 ? use("idea_save", { title: "Paint", content: "In red" }) : anthropic({ text: "ok" });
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

  // What is said here goes to a collector, whose question one finds from here.
  await page.type('[aria-label="A new idea"]', "A new thing");
  await page.click("Write it down");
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
