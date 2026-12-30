// The recorder in a real browser that hears a WAV file: speak, and it is sent; or type, and send it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fakeEngine } from "../claude-service/speech-fakes.mjs";
import { anthropic, cleanups, fakeProvider, start, startService } from "./helpers.mjs";
import { told, wait } from "./services-setup.mjs";
import { open, skip } from "./voice.mjs";

const MIC = `document.querySelector(".mic")`, CLICK = `${MIC}.click()`, LOADS = `getComputedStyle(document.querySelector(".loader")).visibility === "visible"`;
const WORDS = `document.querySelector(".words").textContent`, TIME = `document.querySelector(".time").textContent`;
const RING = `getComputedStyle(${MIC}, "::after").animationName === "recording"`, GREY = `${MIC}.classList.contains("off")`;
const SHOWN = `[...document.querySelectorAll("a, button, textarea, input, select")].filter((e) => e.checkVisibility()).map((e) => e.getAttribute("aria-label") ?? e.textContent)`;

test("an idea is spoken and sent", { skip }, async () => {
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
  await page.until("the way to the settings", `${SHOWN}.includes("Set it up")`);
  await s.post("/api/speech", { engine: "server", url: e.url });
  const before = (await s.get("/api/chats")).length;
  await press("Speak");
  await page.until("the level", `Number(${MIC}.style.getPropertyValue("--level")) > 0.3`);
  await page.until("the first piece, while it listens", `${WORDS} === "piece 1" && !!document.querySelector('[aria-label="Stop"]')`);
  // The time counts, and nothing but the microphone is offered.
  assert.match(await page.js(TIME), /^00:00:0[3-9]$/);
  assert.deepEqual(await page.js(SHOWN), ["Back to pleico", "Stop"]);
  await shot("recorder", 1200); await shot("recorder", 390);
  await page.until("the next words", `Number(${MIC}.style.getPropertyValue("--level")) > 0.3`);
  assert.equal((await s.get("/api/chats")).length, before);
  await press("Stop");
  await page.see("Sent.");
  assert.equal(await page.js(WORDS), "piece 1 piece 2");
  assert.match(await page.js(TIME), /^audio 00:00:\d\d$/);
  assert.deepEqual(await page.js(SHOWN), ["Back to pleico", "Speak", "Type instead"]);
  await shot("recorder-done", 1200);
  const chats = await s.get("/api/chats");
  assert.equal(chats.length, before + 1);
  assert.equal(chats.find((c) => c.origin === "ideas").title, "Idea: piece 1 piece 2");
  await wait("the collector", () => p.requests.some((r) => told(r.body).includes("piece 1 piece 2")));
  // The next one starts from nothing. Leaving while it records forgets it.
  await press("Speak");
  await page.until("a fresh recording", `${WORDS} === "" && /^00:00:0[01]$/.test(${TIME})`);
  await page.until("the next words", `Number(${MIC}.style.getPropertyValue("--level")) > 0.3`);
  // The rest of pleico is there again after leaving.
  await page.click("Back to pleico");
  await page.until("the navigation", `document.querySelector("#nav").checkVisibility()`);
  await page.js(`new Promise((r) => setTimeout(r, 1000))`);
  assert.deepEqual([(await s.get("/api/chats")).length, e.requests.length], [before + 1, 2]);
  page.close();
});

test("the microphone is asked for on arrival, and every click and answer shows", { skip }, async () => {
  let answer, hold;
  const e = await fakeEngine(async () => { await hold; return answer; });
  cleanups.push(e.close);
  const s = await start(await startService());
  await s.post("/api/speech", { engine: "server", url: e.url });
  const page = await open(`${s.base}/#/inbox`), says = (text) => page.until(`"${text}"`, `document.querySelector(".recorder [role=status]").textContent.includes(${JSON.stringify(text)})`);
  await page.js(`{
    const m = navigator.mediaDevices, real = m.getUserMedia.bind(m);
    window.asked = 0; window.streams = []; window.reply = () => Promise.reject(new DOMException("no", "NotAllowedError"));
    window.allow = async () => { const x = await real({ audio: true }); streams.push(x); return x; };
    navigator.permissions.query = async () => ({ state: "prompt" });
    m.getUserMedia = () => { asked++; return reply(); };
  }`);
  // Refused: grey, and it says why. A click asks again, and records once it is allowed.
  await page.visit("recorder");
  await says("Allow it in the browser's settings");
  assert.deepEqual(await page.js(`[asked, ${GREY}, ${RING}, ${MIC}.getAttribute("aria-label")]`), [1, true, false, "Allow the microphone"]);
  await page.js(`window.reply = allow; ${CLICK}`);
  await page.until("the ring", RING);
  assert.equal(await page.js(GREY), false);

  // One click ends it at once, and the wait for the text shows until it is there.
  let go;
  hold = new Promise((r) => { go = r; }); answer = { body: { text: "a thought" } };
  await page.until("a voice", `Number(${MIC}.style.getPropertyValue("--level")) > 0.3`);
  assert.equal(await page.js(`${CLICK}; ${RING}`), false);
  await page.until("the wait", LOADS);
  await says("Transcribing");
  assert.equal(await page.js(`${MIC}.disabled`), true);
  await page.until("the microphone to be let go", `streams.every((x) => x.getTracks().every((t) => t.readyState === "ended"))`);
  go();
  await page.until("the text", `${WORDS}.startsWith("a thought") && !(${LOADS}) && !${MIC}.disabled`);

  // What fails is said, and so is that nothing was understood.
  for (const [now, words] of [[{ body: { text: "" } }, "No words were recognized"], [{ status: 500, body: { error: "out of order" } }, "out of order"]]) {
    answer = now;
    await page.js(CLICK);
    await page.until("a voice", `Number(${MIC}.style.getPropertyValue("--level")) > 0.3`);
    await page.js(CLICK);
    await says(words);
    await page.until("the wait to be over", `!(${LOADS}) && !(${RING})`);
  }

  // Nothing is lost: the words that failed are sent once they are there, and so are those that couldn't be sent.
  answer = { body: { text: "kept" } };
  await page.js(`{ const real = fetch; window.fetch = async (url, o) => { if (!String(url).includes("/ideas/collect")) return real(url, o); window.fetch = real; return new Response('{"error":"no room"}', { status: 500 }); }; }`);
  await page.click("Try again");
  await says("no room");
  // By hand it goes on with the same words.
  await page.js(`window.said = ${WORDS}`);
  await page.click("Type instead");
  assert.equal(await page.js(`!!said && document.querySelector(".recorder textarea").value === said`), true);
  const ideas = async () => (await s.get("/api/chats")).filter((c) => c.origin === "ideas").length, had = await ideas();
  await page.click("Send");
  await says("Sent.");
  await page.click("Speak instead");
  assert.equal(await ideas(), had + 1);

  // A click while the browser still asks takes it back, also if the user allows it afterwards.
  await page.js(`window.reply = () => new Promise((r) => { window.late = async () => r(await allow()); }); window.late = null; ${CLICK}`);
  await page.until("the question", `!!window.late`);
  assert.equal(await page.js(`${CLICK}; ${MIC}.getAttribute("aria-pressed")`), "false");
  await page.js(`late()`);
  await page.until("the late microphone to be let go", `streams.at(-1).getTracks().every((t) => t.readyState === "ended")`);
  assert.equal(await page.js(RING), false);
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
  await focused("Speak");
  assert.equal(await picture(), microphone);
  assert.equal(await page.js(`document.querySelector(".recorder textarea").value`), "A light mode");
  await page.click("Type instead");
  await page.click("Send");
  await page.see("Sent. Type the next one");
  await focused("What you have in mind");
  assert.equal((await s.get("/api/chats")).find((c) => c.origin === "ideas").title, "Idea: A light mode");
  page.close();
});
