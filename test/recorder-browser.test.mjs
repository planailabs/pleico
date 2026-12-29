// The recorder in a real browser that hears a WAV file: speak, read, send, and nothing else on the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fakeEngine } from "../claude-service/speech-fakes.mjs";
import { anthropic, cleanups, fakeProvider, start, startService } from "./helpers.mjs";
import { told, wait } from "./services-setup.mjs";
import { open, skip } from "./voice.mjs";

const SHOWN = `[...document.querySelectorAll("a, button, textarea, input, select")].filter((e) => e.checkVisibility()).map((e) => e.getAttribute("aria-label") ?? e.textContent)`;

test("an idea is spoken, read and sent", { skip }, async () => {
  const e = await fakeEngine(async ({ n }) => ({ body: { text: `piece ${n}` } }));
  cleanups.push(e.close);
  const p = await fakeProvider(() => anthropic({ text: "ok" })), s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: p.url });
  const page = await open(`${s.base}/#/recorder`), press = (label) => page.js(`document.querySelector('[aria-label="${label}"]').click()`);
  const shot = async (name, width) => {
    if (!process.env.SHOTS) return;
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    writeFileSync(`${process.env.SHOTS}/${name}-${width}.png`, Buffer.from((await page.send("Page.captureScreenshot")).data, "base64"));
    await page.send("Emulation.clearDeviceMetricsOverride");
  };
  await page.until("the microphone", `document.activeElement.getAttribute("aria-label") === "Speak"`);
  assert.deepEqual(await page.js(SHOWN), ["Back to pleico", "Speak", "Type instead"]);
  // Without an engine it says so, and where to set one up.
  await press("Speak");
  await page.see("Set it up");
  await s.post("/api/speech", { engine: "server", url: e.url });
  await press("Speak");
  await page.until("the level", `Number(document.querySelector(".mic").style.getPropertyValue("--level")) > 0.3`);
  await page.until("the first piece, while it listens", `document.querySelector(".recorder textarea").value === "piece 1" && !!document.querySelector('[aria-label="Stop"]')`);
  // There is nothing to send while one is speaking.
  assert.deepEqual(await page.js(SHOWN), ["Back to pleico", "Stop", "What you said"]);
  await shot("recorder", 1200); await shot("recorder", 390);
  await page.until("the next words", `Number(document.querySelector(".mic").style.getPropertyValue("--level")) > 0.3`);
  await press("Stop");
  await page.until("all of it, to send", `document.querySelector(".recorder textarea").value === "piece 1 piece 2" && ${SHOWN}.includes("Send")`);
  await shot("recorder-done", 1200);
  // It can be corrected first.
  await page.type(".recorder textarea", "A dark mode");
  const before = (await s.get("/api/chats")).length;
  await page.click("Send");
  await page.see("Sent. Say the next one");
  assert.deepEqual(await page.js(SHOWN), ["Back to pleico", "Speak", "Type instead"]);
  const chats = await s.get("/api/chats");
  assert.equal(chats.length, before + 1);
  assert.equal(chats.find((c) => c.origin === "ideas").title, "Idea: A dark mode");
  await wait("the collector", () => p.requests.some((r) => told(r.body).includes("A dark mode")));
  // The rest of pleico is there again after leaving.
  await page.click("Back to pleico");
  await page.until("the navigation", `document.querySelector("#nav").checkVisibility()`);
  page.close();
});

test("an idea is typed instead, without any speech to text", { skip }, async () => {
  const p = await fakeProvider(() => anthropic({ text: "ok" })), s = await start({ ANTHROPIC_BASE_URL: p.url });
  const page = await open(`${s.base}/#/recorder`), picture = () => page.js(`document.querySelector(".mic svg").innerHTML`);
  const focused = (label) => page.until(`the focus on ${label}`, `document.activeElement.getAttribute("aria-label") === "${label}"`);
  await focused("Speak");
  const microphone = await picture();
  await page.click("Type instead");
  await focused("What you have in mind");
  assert.notEqual(await picture(), microphone);
  assert.deepEqual(await page.js(SHOWN), ["Back to pleico", "Type", "What you have in mind", "Speak instead"]);
  await page.type(".recorder textarea", "A light mode");
  await page.until("something to send", `${SHOWN}.includes("Send")`);
  if (process.env.SHOTS) for (const width of [1200, 390]) {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    writeFileSync(`${process.env.SHOTS}/typing-${width}.png`, Buffer.from((await page.send("Page.captureScreenshot")).data, "base64"));
  }
  // The big button leads to the text, and what is there stays when one changes over and back.
  await page.js(`document.querySelector(".mic").focus(); document.querySelector(".mic").click()`);
  await focused("What you have in mind");
  await page.click("Speak instead");
  await focused("Go on speaking");
  assert.equal(await picture(), microphone);
  assert.equal(await page.js(`document.querySelector(".recorder textarea").value`), "A light mode");
  await page.click("Type instead");
  await page.click("Send");
  await page.see("Sent. Type the next one");
  await focused("What you have in mind");
  assert.equal((await s.get("/api/chats")).find((c) => c.origin === "ideas").title, "Idea: A light mode");
  page.close();
});
