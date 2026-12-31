// On a task's page: forking from an entry, the goal above the message box, and what / suggests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { anthropic } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";
import { open, shot, skip } from "./cdp.mjs";

test("forks, goals and commands on the page", { skip }, async () => {
  const s = await setup((b) => {
    const n = answers(b);
    if (told(b).includes("Never ends")) return n % 2 ? anthropic({ text: "A round." }) : use("sleep", { seconds: 60 });
    return [use("write_file", { path: "a.txt", content: "two" }), use("write_file", { path: "a.txt", content: "three" }), anthropic({ text: "All **done**." })][n] ?? anthropic({ text: "END" });
  }, { default_action: "allow" });
  const git = (...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { cwd: s.workspace });
  git("init", "-q", "-b", "main"); writeFileSync(s.file("a.txt"), "one"); git("add", "-A"); git("commit", "-qm", "f");
  const id = await s.task("Do it"), page = await open(s.base);
  await s.ends(id);
  await page.visit(`task/${id}`);
  await page.see("All done.");

  // Each entry has one, each call its own, and it is only seen when pointed at.
  const forks = `[...document.querySelectorAll("#log .fork")]`;
  assert.deepEqual(await page.js(`[...document.querySelectorAll("#log > *")].filter((e) => !e.hidden && e.querySelectorAll(".fork").length !== 1).map((e) => e.outerHTML)`), []);
  assert.equal(await page.js(`document.querySelector("#log .user").textContent.trim()`), "Do it");
  const look = `getComputedStyle(document.querySelector("#log .user > .fork")).opacity`;
  assert.equal(await page.js(look), "0");
  // The page may still be moving, so the pointer follows.
  await wait("the button", async () => {
    const { x, y } = await page.js(`(() => { const e = document.querySelector("#log .user"); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + 30, y: r.y + 10 }; })()`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    return (await page.js(look)) === "1";
  });
  // By keyboard as well.
  await page.js(`document.querySelector("#log details .fork").focus({ focusVisible: true })`);
  assert.equal(await page.js(`getComputedStyle(document.querySelector("#log details .fork")).opacity`), "1");
  await shot(page, "fork-focus");

  // After the first result. The button doesn't fold or unfold what it stands in.
  const result = `[...document.querySelectorAll("#log details")].find((d) => d.textContent.startsWith("Result: write_file"))`;
  await page.js(`${result}.querySelector(".fork").click()`);
  assert.equal(await page.js(`${result}.open`), false);
  await page.see("The files that the fork works with");
  assert.equal(await page.js(`document.querySelector("#edit-dialog select").value`), "then");
  await shot(page, "fork-dialog");
  await page.click("Fork");
  await page.see("forked from");
  await page.see("Go on without a message");
  const fork = await page.js(`location.hash.split("/")[2]`), m = await s.state(fork);
  assert.notEqual(fork, id);
  assert.equal(execFileSync("cat", ["a.txt"], { cwd: m.workspace, encoding: "utf8" }), "two");
  await shot(page, "forked");

  // Suggestions, by keyboard. Enter takes one, and doesn't send it.
  const text = `document.querySelector("#text")`, options = `[...document.querySelectorAll(".suggest:not([hidden]) li strong")].map((x) => x.textContent)`;
  const key = (key, code) => page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: code });
  await page.type("#text", "/");
  assert.deepEqual(await page.js(options), ["/goal", "/goal:verified"]);
  await shot(page, "suggest");
  await key("Escape", 27);
  assert.deepEqual(await page.js(options), []);
  await page.type("#text", "/go");
  await key("ArrowDown", 40);
  assert.equal(await page.js(`document.getElementById(${text}.getAttribute("aria-activedescendant")).querySelector("strong").textContent`), "/goal:verified");
  await page.enter();
  assert.equal(await page.js(`${text}.value`), "/goal:verified ");
  assert.deepEqual(await page.js(options), []);
  assert.equal((await s.state(fork)).state, "new");
  await page.send("Input.insertText", { text: "Never ends" });
  await page.enter();
  await page.see("Goal: Never ends");
  await page.see("round 1 of 25");
  await page.see("has to be confirmed");
  await shot(page, "goal");

  // With a goal there is more to say about it.
  await page.type("#text", "/goal p");
  assert.deepEqual(await page.js(options), ["/goal pause"]);
  await page.enter(); await page.enter();
  await page.see("Resume goal");
  await page.click("Edit goal");
  await page.type("#edit-dialog textarea", "Never ends, really");
  await page.click("Save");
  await page.see("Goal: Never ends, really");
  await page.click("Resume goal");
  await page.see("Pause goal");
  await page.sure("Drop goal");
  await page.until("no goal", `document.querySelector("#goal").hidden`);
  assert.equal((await s.state(fork)).goal, null);
  await page.click("Set a goal");
  await page.see("Who says that it is reached");
  await page.click("Cancel");

  await page.visit("quick");
  await page.type("#page [name=prompt]", "/goal:");
  assert.deepEqual(await page.js(options), ["/goal:verified"]);
  await key("Tab", 9);
  assert.equal(await page.js(`document.querySelector("#page [name=prompt]").value`), "/goal:verified ");

  // Enter alone is a new line there; with Ctrl it starts the task, and only one.
  const before = (await s.get("/api/chats")).length;
  await page.type("#page [name=prompt]", "started by keys");
  await page.enter();
  assert.match(await page.js(`document.querySelector("#page [name=prompt]").value`), /^started by keys\n$/);
  for (let i = 0; i < 2; i++) await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
  await page.until("the task", `location.hash.startsWith("#/task/")`);
  await page.see("started by keys");
  assert.equal((await s.get("/api/chats")).length, before + 1);
  page.close();
});
