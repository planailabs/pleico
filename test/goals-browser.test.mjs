// A planner's plan on the page: agreeing to it, watching the goals, and dropping one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { anthropic, fakeProvider, isReview, start, verdict } from "./helpers.mjs";
import { answers, told, use } from "./services-setup.mjs";
import { open, skip } from "./cdp.mjs";

const STEPS = [
  ["plan_set", { outcome: "A <b>greeting</b> for everyone", limits: ["No network"] }],
  ["goal_add", { title: "It greets", description: "In one file", criteria: [{ text: "greet.txt says hello", kind: "command", command: "grep -q hello greet.txt" }] }],
  ["goal_add", { title: "It is loved", needs: ["g1"], criteria: [{ text: "Everybody loves it", kind: "verifier" }] }],
  ["plan_agree"], ["goal_work", { goal: "g1" }], "Waiting.", ["goal_check", { goal: "g1" }], ["goal_end", { goal: "g2", how: "blocked", why: "Nobody to ask" }], "All there is.",
];

test("a planner on the page", { skip }, async () => {
  const p = await fakeProvider((b) => {
    if (isReview(b)) return verdict("allow");
    const n = answers(b);
    if (told(b).includes("Reach this goal:")) return [() => use("shell", { script: "echo hello > greet.txt" }), () => use("finding_add", { text: "The folder was empty", evidence: "ls" }), () => anthropic({ text: "I did it." })][Math.min(n, 2)]();
    const step = STEPS[n] ?? "The end.";
    return typeof step === "string" ? anthropic({ text: step }) : use(step[0], step[1] ?? {});
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url }), page = await open(s.base);
  await s.post("/api/projects", { id: "site", name: "My site", folder: s.workspace, devshell: "off" });
  const shot = async (name, width) => {
    if (!process.env.SHOTS) return;
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 1100, deviceScaleFactor: 1, mobile: false });
    writeFileSync(`${process.env.SHOTS}/${name}-${width}.png`, Buffer.from((await page.send("Page.captureScreenshot", { captureBeyondViewport: true })).data, "base64"));
    await page.send("Emulation.clearDeviceMetricsOverride");
  };
  await page.visit("quick");
  await page.until("the form", `!!document.querySelector("[name=goals_ok]")`);
  const shown = `document.querySelector("[name=goals_ok]").checkVisibility()`;
  await page.js(`document.querySelectorAll("details").forEach((d) => { d.open = true; })`);
  assert.equal(await page.js(shown), false);
  await page.js(`{ const e = document.querySelector("#page [name=kind]"); e.value = "planner"; e.onchange(); }`);
  await page.until("the switch to start right away", shown);

  const made = await s.post("/api/chats", { project: "site", kind: "planner", prompt: "Greet" });
  await page.visit(`task/${made.id}/goals`);
  await page.see("You haven't agreed to the plan yet.");
  // As text, whatever is in it.
  await page.see("A <b>greeting</b> for everyone");
  await page.see("grep -q hello greet.txt");
  await shot("agree", 1200);
  await page.click("Start");
  await page.see("Goals, 1 of 2 proven");
  await page.see("Nobody to ask");
  await page.see("The folder was empty");
  await page.see("a command that failed before the work");
  await shot("goals", 1200); await shot("goals", 390);
  await page.js(`document.querySelector('[aria-label="Drop: It is loved"]').click()`);
  await page.see("Goals, 1 of 1 proven");
  assert.ok(await page.js(`!!document.querySelector('[aria-label="Open it again: It is loved"]')`));
  await page.click("Its worker");
  await page.see("subtask of");
  // Only planners have goals.
  assert.equal(await page.js(`[...document.querySelectorAll("#task-tabs a")].some((a) => a.textContent === "Goals")`), false);

  await page.visit("settings/models");
  await page.see("Set goals, have them worked on, and prove them");
});
