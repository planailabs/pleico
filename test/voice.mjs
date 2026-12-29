// A browser that hears a WAV file in the place of a microphone. Import this before anything that starts one.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { wav } from "../claude-service/speech-fakes.mjs";
import { cleanups } from "./helpers.mjs";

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
const { open: openPage, skip: none } = await import("./cdp.mjs");

/** Never with the microphone of whoever runs the tests. */
export async function open(url) {
  const page = await openPage(url);
  const labels = await page.js(`navigator.mediaDevices.enumerateDevices().then((all) => all.filter((d) => d.kind === "audioinput").map((d) => d.label))`);
  assert.ok(labels.length && labels.every((l) => /fake/i.test(l)), `these are not the fake microphones: ${labels}`);
  return page;
}
export const skip = none;
