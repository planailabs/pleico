// "Go to", with Ctrl and K: finds what has a name, runs safe commands, and leaves the key to a shell.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic } from "./helpers.mjs";
import { setup, use, answers } from "./services-setup.mjs";
import { open, shot, skip } from "./cdp.mjs";

const K = { key: "k", code: "KeyK", windowsVirtualKeyCode: 75 }, CTRL = 2, META = 4;

test("Ctrl and K goes to projects, their tabs, what is in them, tasks and commands", { skip }, async () => {
  const s = await setup((b) => (answers(b) ? anthropic({ text: "Found nothing." }) : use("sleep", { seconds: 60 })), { default_action: "allow", name: "Shop" });
  const other = path.join(s.root, "other");
  mkdirSync(other);
  mkdirSync(s.file(".agents/skills/baking"), { recursive: true });
  writeFileSync(s.file(".agents/skills/baking/SKILL.md"), "---\nname: baking\ndescription: How to bake\n---\nBake.");
  const ok = async (url, body) => { const r = await s.post(url, body); assert.ok(r.status < 300, `${url}: ${r.error}`); return r; };
  await ok("/api/projects", { id: "blog", name: "Blog", folder: other, devshell: "off" });
  await s.save({ name: "webserver", script: "sleep 100", description: "Shows the shop", enabled: false });
  await ok("/api/crons", { project: "blog", enabled: false, def: { expr: "0 3 * * *", title: "Nightly 100% tidy", prompt: "x" } });
  await ok("/api/secrets", { project: "p", name: "SHOP_KEY", value: "never-shown" });
  await ok("/api/templates/save", { id: 0, project: "", name: "bugfix_form", text: "Fix it" });
  await ok("/api/memory/write", { project: "p", file: "prices.md", text: "Prices", about: "What things cost" });
  await ok("/api/graph/write", { project: "p", nodes: [{ key: "till.one", type: "module", title: "The till" }] });
  await ok("/api/ideas/save", { id: 0, title: "Sell umbrellas", content: "When it rains" });
  const made = await ok("/api/components/save", { id: 0, title: "Umbrella stand", description: "A stand" });
  await ok("/api/components/save", { id: made.id, done: true });

  const list = await s.get("/api/places");
  assert.deepEqual(list.map((x) => [x.tab, x.project, x.name, x.key]), [["services", "p", "webserver", ""], ["cron", "blog", "Nightly 100% tidy", ""], ["templates", "", "bugfix_form", ""], ["secrets", "p", "SHOP_KEY", ""], ["graph", "p", "The till", "till.one"], ["ideas", "", "Sell umbrellas", ""], ["components", "", "Umbrella stand", ""]]);
  assert.ok(!JSON.stringify(list).includes("never-shown"));

  const id = await s.task("Look for gold"), page = await open(s.base);
  await s.ends(id, "running");
  const press = (modifiers, k = K) => page.send("Input.dispatchKeyEvent", { type: "keyDown", ...k, modifiers }), arrow = (key) => press(0, { key, code: key, windowsVirtualKeyCode: key === "ArrowDown" ? 40 : 38 });
  const isOpen = `!!document.querySelector("#palette[open]")`, all = `[...document.querySelectorAll("#palette li")].map((l) => l.firstChild.textContent)`, chosen = `document.querySelector("#palette li[aria-selected=true]")?.firstChild.textContent`;
  const look = async (words) => { if (!(await page.js(isOpen))) await press(CTRL); await page.until("the palette", isOpen); await page.type("#palette input", words); };
  /** Types that, waits until this is the first, and takes it. */
  const goes = async (words, first, hash) => {
    await look(words);
    await page.until(`${first} for ${words}`, `${chosen} === ${JSON.stringify(first)}`);
    await page.js(`document.querySelector("#page > .page").dataset.before = "1"`);
    await page.enter();
    await page.until(hash, `location.hash === ${JSON.stringify(hash)} && !${isOpen} && !document.querySelector("[data-before]")`);
  };
  const pointed = (name) => page.until(`${name} pointed at`, `document.activeElement.tabIndex === -1 && document.activeElement.innerText.includes(${JSON.stringify(name)})`);

  // A project by its name, one of its tabs, and what is on them.
  await goes("shop", "Shop", "#/project/p");
  await goes("blog trig", "Blog › Triggers", "#/project/blog/triggers");
  await goes("webs", "webserver", "#/project/p/services"); await pointed("webserver");
  await shot(page, "palette-pointed");
  await goes("nightly", "Nightly 100% tidy", "#/project/blog/cron"); await pointed("Nightly 100% tidy");
  await goes("shop_key", "SHOP_KEY", "#/project/p/secrets"); await pointed("SHOP_KEY");
  await goes("bugfix", "bugfix_form", "#/settings/templates"); await pointed("bugfix_form");
  await goes("prices", "prices.md", "#/project/p/memory"); await pointed("prices.md");
  await goes("baking", "baking", "#/project/p/skills"); await pointed("baking");
  await goes("the till", "The till", "#/project/p/graph/till.one");
  // A map that is left while it still loads an entry doesn't write its address over that of the next page.
  await page.js(`window.realFetch = fetch; window.fetch = async (url, o) => { const r = await realFetch(url, o); if (String(url).includes("/graph/entry")) await new Promise((r) => { window.letGo = r; }); return r; }`);
  await page.visit("inbox");
  await goes("the till", "The till", "#/project/p/graph/till.one");
  await page.until("an entry that loads", "!!window.letGo");
  await page.visit("inbox");
  await page.js(`letGo(); window.fetch = realFetch; new Promise((r) => setTimeout(r, 300))`);
  assert.equal(await page.js("location.hash"), "#/inbox");
  await goes("umbrella stand", "Umbrella stand", "#/ideas/all"); await pointed("Umbrella stand");
  await goes("provider", "Settings › Models", "#/settings/models");
  await goes("recorder", "Recorder", "#/recorder");

  // The words that nothing has go to the search, whatever is in them.
  await goes("50% of/gold?", "Search all conversations for “50% of/gold?”", "#/search/50%25%20of%2Fgold%3F");
  await page.see("No conversation has that.");
  assert.equal(await page.js(`document.querySelector("#page input[name=text]").value`), "50% of/gold?");

  // From a text field, too; a task, and then what belongs to it, by the arrows.
  assert.equal(await page.js("document.activeElement.name"), "text");
  await goes("look for", "Look for gold", `#/task/${id}`);
  await page.until("its buttons", `[...document.querySelectorAll("#task-actions button")].some((b) => b.textContent === "Pause")`);
  await press(CTRL);
  await page.until("what belongs to it", `${all}.includes("This task › Changes") && ${all}.includes("Shop › Services") && !${all}.includes("Blog › Services")`);
  await shot(page, "palette");
  await look(">");
  assert.deepEqual(await page.js(all), ["Note a thought", "Stop", "Pause", "Pause after this turn", "Show as: Reagent (traditional)"]);
  await arrow("ArrowDown"); await arrow("ArrowDown"); await arrow("ArrowUp");
  assert.equal(await page.js(chosen), "Stop");
  // The same key closes it, and so does Escape.
  await press(CTRL);
  await page.until("closed", `!${isOpen}`);
  await look("> reagent");
  await page.enter();
  await page.until("the other view", `!!document.querySelector(".as-reagent")`);
  await look("> stop");
  assert.equal(await page.js(chosen), "Stop");
  await page.enter();
  await s.ends(id, "paused");
  assert.ok((await s.get(`/api/chats/${id}/events/0`)).events.some((e) => e.text === "Stopped."));
  await look("> cancel");
  await page.see("No such command here.");
  await page.enter();
  assert.equal(await page.js(isOpen), true);
  await press(CTRL);
  await look("> note");
  await page.enter();
  await page.until("the thought", `document.activeElement === document.querySelector("#thought textarea")`);

  // With a dialog open there is something to lose.
  await page.visit(`task/${id}`);
  await page.click("Rename");
  await press(CTRL);
  assert.equal(await page.js(isOpen), false);
  await page.click("Cancel");

  // What runs in a terminal gets Ctrl and K, which is echoed as ^K. Cmd and K opens the palette there as well.
  await page.visit(`task/${id}/terminals`);
  await page.click("New terminal");
  const lines = `(() => { const b = document.querySelector("#job-screen > div")?.terminal?.buffer.active; return Array.from({ length: b?.length ?? 0 }, (_, i) => b.getLine(i).translateToString(true)).join("\\n"); })()`;
  await page.until("a prompt", `${lines}.includes("$") && !!document.activeElement.closest(".terminal")`);
  // Not every bash can edit its line, so this doesn't ask one to.
  await page.send("Input.insertText", { text: "echo rea''dy; cat" });
  await page.enter();
  await page.until("cat", `${lines}.includes("ready")`);
  await press(CTRL);
  await page.until("the key in the terminal", `${lines}.includes("^K")`);
  assert.equal(await page.js(isOpen), false);
  await press(META);
  await page.until("the palette over a terminal", isOpen);
  page.close();
});
