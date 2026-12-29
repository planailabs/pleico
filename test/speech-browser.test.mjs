// Dictating in a real browser, which hears a WAV file in the place of a microphone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeEngine, fakeModels, fakeWhisper, wav } from "../claude-service/speech-fakes.mjs";
import { wavSeconds } from "../claude-service/speech.mjs";
import { anthropic, cleanups, fakeProvider, start, startService } from "./helpers.mjs";

// Something like a voice, in syllables, for three seconds; a pause of two and a half; and two more seconds.
const heard = mkdtempSync(path.join(tmpdir(), "pleico-voice-")), voice = path.join(heard, "voice.wav"), audio = wav(9, 48000);
for (let i = 0; i < (audio.length - 44) / 2; i++) {
  const t = i / 48000, speaks = (t > 0.5 && t < 3.5) || (t > 6 && t < 8), pitch = 130 + 25 * Math.sin(t * 5);
  let x = 0;
  if (speaks) for (let h = 1; h < 20; h++) x += Math.sin(2 * Math.PI * pitch * h * t) / h;
  audio.writeInt16LE(Math.round(5000 * x * Math.max(0, Math.sin(2 * Math.PI * 4 * t))), 44 + i * 2);
}
writeFileSync(voice, audio);
cleanups.push(() => rmSync(heard, { recursive: true, force: true }));
process.env.PLEICO_BROWSER_FLAGS = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${voice}`].join("\n");
const { open: openPage, skip } = await import("./cdp.mjs");

/** Never with the microphone of whoever runs the tests. */
async function open(url) {
  const page = await openPage(url);
  const labels = await page.js(`navigator.mediaDevices.enumerateDevices().then((all) => all.filter((d) => d.kind === "audioinput").map((d) => d.label))`);
  assert.ok(labels.length && labels.every((l) => /fake/i.test(l)), `these are not the fake microphones: ${labels}`);
  return page;
}

/** A pleico whose engine answers with what `answer(n)` returns, and a page of it. */
async function site(answer, where = "quick") {
  const e = await fakeEngine(async ({ n }) => ({ body: { text: `piece ${n}` }, ...(await answer?.(n)) }));
  cleanups.push(e.close);
  const p = await fakeProvider(() => anthropic({ text: "ok" })), s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: p.url });
  if (answer !== undefined) await s.post("/api/speech", { engine: "server", url: e.url });
  const page = await open(`${s.base}/#/${where}`);
  const says = (text) => page.until(`"${text}"`, `[...document.querySelectorAll(".dictation [role=status]")].some((x) => x.checkVisibility() && x.textContent.includes(${JSON.stringify(text)}))`);
  return { ...s, e, p, page, says, value: (box) => page.js(`document.querySelector(${JSON.stringify(box)}).value`) };
}
const PROMPT = "textarea[name=prompt]";

test("dictating", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("the text comes piece by piece, where the cursor is, and is sent by nobody", async () => {
      const s = await site(() => ({})), { page } = s, before = (await s.get("/api/chats")).length;
      await page.type(PROMPT, "Fix please");
      await page.js(`{ const e = document.querySelector("${PROMPT}"); e.setSelectionRange(3, 3); [...document.querySelectorAll("button")].find((b) => b.textContent === "Dictate").focus(); }`);
      await page.enter();
      await s.says("Listening");
      await page.until("the level", `document.querySelector(".dictation meter").value > 0.3`);
      await page.until("the first piece, while it listens", `document.querySelector("${PROMPT}").value === "Fix piece 1 please" && document.activeElement.textContent === "Stop dictating"`);
      await page.until("the next words", `document.querySelector(".dictation meter").value > 0.3`);
      // The button has kept the keyboard.
      await page.enter();
      await page.until("the last piece", `document.querySelector("${PROMPT}").value === "Fix piece 1 piece 2 please"`);
      await page.until("the end", `[...document.querySelectorAll("button")].some((b) => b.textContent === "Dictate") && document.querySelector(".dictation meter").hidden && !document.querySelector(".dictation [role=status]").textContent`);
      const [one, two, ...more] = await Promise.all(s.e.requests.map(async (r) => Buffer.from(await r.form.get("file").arrayBuffer())));
      assert.equal(more.length, 0);
      assert.equal(one.readUInt32LE(24), 16000);
      // At most half a second in front, three seconds, and the pause that ended it.
      assert.ok(wavSeconds(one) > 3 && wavSeconds(one) < 6 && wavSeconds(two) < 4, `${wavSeconds(one)} and ${wavSeconds(two)} seconds`);
      const loudest = (b) => { let n = 0; for (let i = 44; i < b.length; i += 2) n = Math.max(n, Math.abs(b.readInt16LE(i))); return n; };
      assert.ok(loudest(one) > 2000, `it is only ${loudest(one)} loud`);
      assert.equal((await s.get("/api/chats")).length, before);
      page.close();
    }),

    t.test("a piece that fails is kept, said at once, and comes first when it is tried again", async () => {
      let works = false;
      const s = await site(() => (works ? {} : { status: 500, body: { error: "out of order" } })), { page } = s;
      await page.click("Dictate");
      await s.says("answered 500: out of order");
      await s.says("seconds of your words are kept");
      assert.equal(await page.js(`[...document.querySelectorAll("button")].some((b) => b.textContent === "Stop dictating")`), true);
      await page.until("the next words", `document.querySelector(".dictation meter").value > 0.3`);
      await page.click("Stop dictating");
      await page.until("the failure", `[...document.querySelectorAll("button")].some((b) => b.textContent === "Dictate")`);
      await s.says("out of order");
      const failed = s.e.requests.length, first = s.e.requests[0].form.get("file").size;
      works = true;
      // A deploy in between: the server that is asked for the text doesn't know the piece.
      await page.js(`{ const real = fetch; let once = true; window.fetch = async (url, o) => (once && /pieces\\/./.test(url) ? ((once = false), new Response('{"state":"lost"}')) : real(url, o)); }`);
      await page.click("Try again");
      await page.until("both pieces", `document.querySelector("${PROMPT}").value === "piece ${failed + 2} piece ${failed + 3}"`);
      const sizes = s.e.requests.slice(failed).map((r) => r.form.get("file").size);
      assert.deepEqual(sizes.slice(0, 2), [first, first]);
      assert.equal(sizes.length, 3);
      page.close();
    }),

    t.test("dropping a recording forgets it, and leaving the page ends the listening", async () => {
      const s = await site(() => ({ status: 500 }), "quick"), { page } = s;
      await page.click("Dictate");
      await s.says("Listening");
      await page.click("Stop dictating");
      await s.says("Nothing was heard");
      await page.click("Dictate");
      await s.says("words are kept");
      await page.click("Drop the recording");
      await page.until("nothing left", `!document.querySelector(".dictation [role=status]").textContent && !document.querySelector(".dictation button")`);
      await page.js(`{ const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (o) => (window.stream = await real(o)); }`);
      await page.click("Dictate");
      await s.says("Listening");
      await page.visit("inbox");
      await page.until("the microphone to be let go", `window.stream.getTracks().every((t) => t.readyState === "ended")`);
      page.close();
    }),

    t.test("what the browser refuses is explained", async () => {
      const s = await site(() => ({})), { page } = s;
      for (const [name, words] of [["NotAllowedError", "Allow it in the browser's settings"], ["NotFoundError", "There is no microphone"]]) {
        await page.js(`void (navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("no", "${name}"); })`);
        await page.click("Dictate");
        await s.says(words);
      }
      await page.js(`void Object.defineProperty(window, "isSecureContext", { value: false })`);
      await page.click("Dictate");
      await s.says("only to pages with https, or on localhost");
      page.close();
    }),

    t.test("without an engine the button leads to the settings, where a model is downloaded and used", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "pleico-speech-")), w = fakeWhisper(dir), m = await fakeModels();
      cleanups.push(() => { m.host.close(); rmSync(dir, { recursive: true, force: true }); });
      const p = await fakeProvider(() => anthropic({ text: "ok" })), s = await start({ ...(await startService(undefined, { ...m.options, env: w.env })), ANTHROPIC_BASE_URL: p.url });
      const page = await open(`${s.base}/#/quick`), has = (text) => page.see(text);
      const label = async (text) => { const b = `document.querySelector('[aria-label="${text}"]')`; await page.until(text, `!!${b}`); await page.js(`${b}.click()`); };
      // What is typed already isn't lost.
      await page.type(PROMPT, "Half a thought");
      await page.click("Dictate");
      await has("No engine for speech to text is set up.");
      await page.type(PROMPT, "");
      await page.js(`document.querySelector("${PROMPT}").value = ""`);
      await page.click("Dictate");
      await page.until("the settings", `location.hash === "#/settings/speech"`);
      await has("The microphone needs https, or localhost");
      const choose = (v) => page.js(`{ const x = [...document.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "deepseek")); x.value = "${v}"; x.dispatchEvent(new Event("change")); }`);
      await choose("deepseek");
      await has("$0.116 an hour");
      await choose("whisper");
      assert.equal(m.host.requests.length, 0);
      const go = m.hold();
      await label("Download tiny");
      await page.until("the progress", `document.querySelector("progress")?.value === 100`);
      go();
      await label("Use tiny");
      await has("in use");
      // And in a task.
      await page.visit(`task/${s.id}`);
      await page.click("Dictate");
      await page.until("the level", `document.querySelector(".dictation meter").value > 0.3`);
      await page.click("Stop dictating");
      await page.until("the text", `/^heard \\d+\\.\\d seconds$/.test(document.querySelector("#text").value)`);
      assert.equal(p.requests.length, 0);
      page.close();
    }),
  ]);
});
