// Speech to text end to end, without a browser: how the recording is cut, the routes, and the command line.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeEngine, fakeModels, fakeWhisper, wav } from "../claude-service/speech-fakes.mjs";
import { wavSeconds } from "../claude-service/speech.mjs";
import { cleanups, pleico, sleep, start, startService } from "./helpers.mjs";
import { CHUNK, Cutter, toWav } from "../web/speech.js";

const sound = (loud) => Float32Array.from({ length: CHUNK }, (_, i) => loud * Math.sqrt(2) * Math.sin(i / 3));
/** Feeds [tenths of a second, loudness] pairs in, and returns the length of each piece. */
function cut(...parts) {
  const c = new Cutter(), out = [];
  for (const [n, loud] of parts) for (let i = 0; i < n; i++) { const p = c.push(sound(typeof loud === "function" ? loud(i) : loud)); if (p) out.push(p.length); }
  return { out, rest: c.end()?.length ?? 0 };
}

test("a recording is cut at pauses", () => {
  // Silence in front is left out, but for half a second.
  assert.deepEqual(cut([30, 0], [50, 0.1], [20, 0.0002], [30, 0.1]), { out: [5 + 50 + 15], rest: 5 + 30 });
  // What is short waits for a longer pause.
  assert.deepEqual(cut([10, 0.1], [10, 0], [10, 0.1], [20, 0]), { out: [45], rest: 0 });
  assert.deepEqual(cut([10, 0.1], [10, 0], [70, 0.1], [7, 0], [9, 0.1]), { out: [97], rest: 9 });
  assert.deepEqual(cut([10, 0.1], [30, 0]), { out: [25], rest: 0 });
  // Nobody pauses: at the quietest place of the last five seconds, and nothing is lost.
  const r = cut([400, (i) => (i === 230 ? 0.02 : 0.1)]);
  assert.deepEqual(r.out, [231]);
  assert.equal(r.out[0] + r.rest, 400);
  // Five minutes of speech, which has short gaps at least.
  const long = cut([3000, (i) => (i % 12 ? 0.1 : 0.005)]);
  assert.ok(long.out.every((n) => n <= 250) && long.out.reduce((a, b) => a + b, 0) + long.rest === 3000);
  // A quiet voice counts, and silence and the steady noise of a room don't for long.
  assert.equal(cut([10, 0.006]).rest, 10);
  assert.deepEqual(cut([600, 0]), { out: [], rest: 0 });
  assert.ok(cut([1200, 0.01]).out.length <= 3);
});

test("the page's WAV is one that the service takes", async () => {
  const b = Buffer.from(await toWav([sound(0.1), Float32Array.from([2, -2])]).arrayBuffer());
  assert.equal(wavSeconds(b), 0.1 + 2 / 16000);
  assert.deepEqual([b.readInt16LE(b.length - 4), b.readInt16LE(b.length - 2)], [32767, -32767]);
});

async function site(options) {
  const dir = mkdtempSync(path.join(tmpdir(), "pleico-speech-")), w = fakeWhisper(dir), m = await fakeModels();
  cleanups.push(() => { m.host.close(); rmSync(dir, { recursive: true, force: true }); });
  const env = await startService(undefined, { ...m.options, env: w.env, ...options }), s = await start(env);
  const send = async (audio) => { const r = await fetch(`${s.base}/api/speech/pieces`, { method: "POST", headers: { "x-pleico": "1" }, body: audio }); return { status: r.status, ...(await r.json()) }; };
  const hear = async (audio = wav()) => {
    const { id, error } = await send(audio);
    if (!id) return { error };
    for (;;) { const r = await s.post(`/api/speech/pieces/${id}`); if (r.state !== "working") return r; await sleep(20); }
  };
  const cli = (args, input) => pleico(env.PLEICO_DATA, ["speech", ...args], { input, env: { ...env, PLEICO_PORT: new URL(s.base).port } });
  return { ...s, m, w, send, hear, cli, state: env.PLEICO_DATA };
}

test("speech to text through the server", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("whisper is set up from the command line and transcribes", async () => {
      const s = await site(), show = async () => JSON.parse((await s.cli(["show", "--json"])).out);
      assert.match((await s.hear()).error, /No engine/);
      assert.deepEqual([(await show()).ready, (await s.get("/api/speech")).why], [false, "No engine for speech to text is set up."]);
      assert.equal((await s.cli(["use", "whisper", "--model", "tiny"])).code, 0);
      assert.match((await s.cli(["show"])).err, /tiny isn't downloaded/);
      assert.equal(s.m.host.requests.length, 0);
      assert.equal((await s.cli(["download", "tiny"])).code, 0);
      assert.equal((await show()).ready, true);
      assert.equal((await s.hear(wav(1.5))).text, "heard 1.5 seconds");
      s.m.files.set("/m/base", Buffer.from("bad"));
      const bad = await s.cli(["download", "base"]);
      assert.deepEqual([bad.code, /didn't arrive/.test(bad.err)], [1, true]);
      assert.equal((await s.cli(["remove", "tiny"])).code, 0);
      assert.match((await show()).why, /isn't downloaded/);
      assert.match((await s.cli(["use", "siri"])).err, /the engine is whisper, server or deepseek/);
      assert.equal((await s.cli(["use", "off"])).code, 0);
      assert.equal((await show()).engine, "");
    }),

    t.test("DeepSeek's key is kept and never shown, and what it heard is counted", async () => {
      const d = await fakeEngine(({ n }) => (n === 1 ? { status: 401, body: { error: { message: "bad key sk-hush" } } } : { body: { text: "Fix the build.", duration_ms: 1200 } }));
      cleanups.push(d.close);
      const s = await site({ deepseek: d.url });
      assert.equal((await s.cli(["use", "deepseek"])).code, 0);
      assert.match((await s.get("/api/speech")).why, /needs an API key/);
      assert.equal((await s.cli(["use", "deepseek", "--key"], "sk-hush\n")).code, 0);
      assert.equal(d.requests.length, 0);
      const failed = await s.hear();
      assert.deepEqual([failed.state, failed.problem], ["failed", "DeepSeek answered 401: bad key ***"]);
      assert.equal((await s.hear()).text, "Fix the build.");
      await s.hear();
      const now = await s.get("/api/speech");
      assert.deepEqual([now.ready, now.keys.deepseek, now.deepseek.seconds, now.deepseek.cost.toFixed(6)], [true, "stored", 4, (4 / 3600 * 0.116).toFixed(6)]);
      for (const shown of [now, await s.get("/api/config"), (await s.cli(["show", "--json"])).out]) assert.ok(!JSON.stringify(shown).includes("sk-hush"));
      // Neither the text nor the audio is anywhere on the disk.
      for (const f of readdirSync(s.state, { recursive: true, withFileTypes: true })) if (f.isFile()) { const b = readFileSync(path.join(f.parentPath, f.name)); assert.ok(!b.includes("Fix the build") && !b.includes("WAVEfmt"), f.name); }
    }),

    t.test("what isn't meant for it is refused", async () => {
      const s = await site();
      assert.equal((await s.post("/api/speech", { engine: "server", url: "http://example.com" })).status, 400);
      const e = await fakeEngine(() => ({ body: { text: "hi" } }));
      cleanups.push(e.close);
      assert.equal((await s.post("/api/speech", { engine: "server", url: e.url, key: "k1" })).status, 200);
      assert.equal((await s.hear()).text, "hi");
      assert.equal(e.requests[0].headers.authorization, "Bearer k1");
      assert.match((await s.send("not audio")).error, /not a 16-bit PCM WAV/);
      assert.match((await s.send(wav(121))).error, /120 seconds/);
      assert.equal((await s.post("/api/speech/pieces/nobody")).state, "lost");
      assert.equal((await fetch(`${s.base}/api/speech/pieces`, { method: "POST", body: wav() })).status, 403);
      assert.equal(e.requests.length, 1);
      // A key is for the address it was entered for.
      await s.post("/api/speech", { engine: "server", url: `${e.url}/other` });
      assert.equal((await s.get("/api/speech")).keys.server, "missing");
      const tools = await pleico(s.state, ["speech", "show"], { env: { PLEICO_TASK: "c1" } });
      assert.match(tools.err, /command line is for the user/);
    }),
  ]);
});
