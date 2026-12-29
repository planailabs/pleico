import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { createSpeech, MODELS, VAD, wavSeconds } from "./speech.mjs";
import { fakeEngine, fakeModels, fakeWhisper, wav } from "./speech-fakes.mjs";

const cleanups = [];
after(() => { for (const f of cleanups) f(); });

async function until(what, f) {
  for (let i = 0; i < 400; i++) { const r = await f(); if (r) return r; await sleep(20); }
  assert.fail(`timed out waiting for ${what}`);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function setup(more = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "pleico-speech-")), bin = path.join(dir, "bin"), w = fakeWhisper(bin), m = await fakeModels();
  const speech = createSpeech(dir, { ...m.options, env: w.env, ...more });
  cleanups.push(() => { speech.close(); m.host.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const model = (name) => speech.status().models.find((x) => x.name === name);
  const get = async (name) => { await speech.act({ name, action: "download" }); return until(`the end of the download of ${name}`, () => model(name).state !== "loading" && model(name)); };
  const hear = async (engine, audio = wav()) => { const { id } = speech.transcribe({ ...engine, audio: audio.toString("base64") }); return until("a result", () => { const r = speech.result({ id }); return r.state !== "working" && r; }); };
  return { dir, bin, w, m, speech, model, get, hear, steer: (file, on) => (on ? writeFileSync(path.join(bin, file), "") : rmSync(path.join(bin, file))) };
}

test("speech to text", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("only a WAV of 16 bits, 8 MB and 120 seconds is taken", () => {
      assert.equal(wavSeconds(wav(2.5)), 2.5);
      assert.equal(wavSeconds(wav(120)), 120);
      assert.throws(() => wavSeconds(wav(121)), /120 seconds/);
      assert.throws(() => wavSeconds(Buffer.alloc(9 * 1024 * 1024)), /8 MB/);
      for (const bad of [Buffer.alloc(0), Buffer.alloc(100), wav(1).subarray(0, 40), wav(0), wav(1, 0)]) assert.throws(() => wavSeconds(bad), /not a 16-bit PCM WAV/);
      const eight = wav(1); eight.writeUInt16LE(8, 34);
      assert.throws(() => wavSeconds(eight), /not a 16-bit PCM WAV/);
    }),

    t.test("the models are pinned by size and sum", () => {
      for (const m of [...MODELS, VAD]) assert.ok(/^[0-9a-f]{64}$/.test(m.sha256) && m.size > 500000 && /\/resolve\/[0-9a-f]{40}\/ggml-/.test(m.from));
    }),

    t.test("a model is only downloaded when asked, shows how far it is, and is checked", async () => {
      const { speech, m, model, get, hear, dir } = await setup();
      assert.deepEqual(speech.status().models.map((x) => x.state), ["missing", "missing"]);
      assert.match((await hear({ engine: "whisper", model: "tiny" })).problem, /tiny isn't downloaded/);
      assert.equal(m.host.requests.length, 0);
      const go = m.hold();
      await speech.act({ name: "tiny", action: "download" });
      await until("the first bytes", () => model("tiny").have === 100);
      assert.deepEqual([model("tiny").state, model("tiny").size], ["loading", 1000]);
      await assert.rejects(speech.act({ name: "base", action: "download" }), /tiny is being downloaded/);
      await assert.rejects(speech.act({ name: "tiny", action: "download" }), /tiny is being downloaded/);
      await assert.rejects(speech.act({ name: "tiny", action: "remove" }), /Cancel that first/);
      go();
      await until("the model", () => model("tiny").state === "ready");
      await speech.act({ name: "tiny", action: "remove" });
      assert.equal(model("tiny").state, "missing");
      // Damaged on the way, or not what it was.
      m.files.set("/m/base", Buffer.alloc(1001, "x"));
      const bad = await get("base");
      assert.deepEqual([bad.state, /didn't arrive as whisper.cpp publishes it/.test(bad.problem)], ["missing", true]);
      m.files.set("/m/base", Buffer.alloc(5000, "base"));
      assert.match((await get("base")).problem, /didn't arrive/);
      assert.deepEqual(readdirSync(path.join(dir, "speech")), ["ggml-vad.bin"]);
      await assert.rejects(speech.act({ name: "../x", action: "remove" }), /no model called/);
      await assert.rejects(speech.act({ name: "tiny", action: "format" }), /Unknown action/);
    }),

    t.test("a download can be cancelled, and one that a restart interrupts is told of", async () => {
      const { speech, m, model, dir } = await setup(), go = m.hold();
      await speech.act({ name: "tiny", action: "download" });
      await until("the first bytes", () => model("tiny").have === 100);
      await speech.act({ name: "tiny", action: "cancel" });
      await until("its end", () => model("tiny").state === "missing");
      assert.equal(model("tiny").problem, "");
      go();
      writeFileSync(path.join(dir, "speech", "ggml-tiny.bin.part"), "half");
      assert.equal(model("tiny").state, "interrupted");
      speech.close();
      await assert.rejects(speech.act({ name: "tiny", action: "download" }), /restarting/);
    }),

    t.test("whisper-server is started when needed, only here, once, and ends when it rests", async () => {
      const { w, get, hear, model, speech } = await setup({ idleMs: 400 });
      assert.equal((await get("tiny")).state, "ready");
      assert.equal(w.starts().length, 0);
      const engine = { engine: "whisper", model: "tiny" };
      assert.deepEqual(await Promise.all([hear(engine), hear(engine, wav(2))]), [{ state: "done", text: "heard 1.0 seconds", seconds: 1, engine: "whisper" }, { state: "done", text: "heard 2.0 seconds", seconds: 2, engine: "whisper" }]);
      const [first, ...more] = w.starts();
      assert.equal(more.length, 0);
      const arg = (name) => first.args[first.args.indexOf(name) + 1];
      assert.deepEqual([arg("--host"), arg("--language"), path.basename(arg("--model"))], ["127.0.0.1", "auto", "ggml-tiny.bin"]);
      assert.ok(first.args.includes("--vad") && !first.args.includes("--convert") && !first.env.includes("PLEICO_CLAUDE_TOKEN"));
      await until("its end", () => !alive(first.pid));
      assert.equal((await hear(engine)).text, "heard 1.0 seconds");
      assert.equal(w.starts().length, 2);
      // Another model takes its place, and a removed one runs no longer.
      await get("base");
      assert.equal((await hear({ engine: "whisper", model: "base" })).state, "done");
      await speech.act({ name: "base", action: "remove" });
      await until("both to end", () => w.starts().every((s) => !alive(s.pid)));
      assert.equal(model("base").state, "missing");
    }),

    t.test("what goes wrong with whisper-server is said, and the next piece starts it anew", async () => {
      const { w, get, hear, steer, bin, speech } = await setup(), engine = { engine: "whisper", model: "tiny" };
      await get("tiny");
      steer("broken", true);
      assert.match((await hear(engine)).problem, /ended with status 3: failed to load model/);
      steer("broken", false);
      assert.equal((await hear(engine)).state, "done");
      steer("slow", true);
      const waits = hear(engine);
      await sleep(100);
      process.kill(w.starts()[0].pid, "SIGKILL");
      assert.match((await waits).problem, /was killed, probably for lack of memory/);
      steer("slow", false);
      assert.equal((await hear(engine)).state, "done");
      rmSync(path.join(bin, "whisper-server"));
      speech.close();
      await until("its end", () => !alive(w.starts()[1].pid));
      const none = await setup({ env: { PATH: "/nowhere" } });
      await none.get("tiny");
      assert.equal(none.speech.status().program, false);
      assert.match((await none.hear(engine)).problem, /was not found\. Install whisper\.cpp .* or enter the address/);
    }),

    t.test("whisper-server ends with this service, even if that is killed", async () => {
      const { w, get, dir } = await setup();
      await get("tiny");
      const script = `import { createSpeech } from ${JSON.stringify(path.join(import.meta.dirname, "speech.mjs"))};
        import { fakeModels, fakeWhisper, wav } from ${JSON.stringify(path.join(import.meta.dirname, "speech-fakes.mjs"))};
        const m = await fakeModels(), s = createSpeech(${JSON.stringify(dir)}, { ...m.options, env: ${JSON.stringify(w.env)} });
        s.transcribe({ engine: "whisper", model: "tiny", audio: wav().toString("base64") });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" });
      const [{ pid }] = await until("its start", () => (w.starts().length ? w.starts() : null));
      child.kill("SIGKILL");
      await until("its end", () => !alive(pid));
    }),

    t.test("DeepSeek gets the file and the key, is tried again when busy, and its errors don't show the key", async () => {
      const said = [{ status: 503, headers: { "retry-after": "0" } }, { status: 429, headers: { "retry-after": "0" } }, { body: { request_id: "r", text: "What is the weather?", duration_ms: 1000 } }, { status: 401, body: { error: { message: "Your api key sk-1 is invalid" } } }, { status: 503, headers: { "retry-after": "0" } }, { status: 503, headers: { "retry-after": "0" } }, { status: 503, headers: { "retry-after": "0" }, body: { error: "busy" } }, { body: "<html>" }, { status: 302, headers: { location: "https://elsewhere.example/" } }];
      const d = await fakeEngine(({ n }) => said[n - 1]);
      cleanups.push(d.close);
      const { hear } = await setup({ deepseek: `${d.url}/v1/tools/asr` }), engine = { engine: "deepseek", key: "sk-1" };
      assert.deepEqual(await hear(engine), { state: "done", text: "What is the weather?", seconds: 1, engine: "deepseek" });
      const r = d.requests[2];
      assert.deepEqual([d.requests.length, r.url, r.headers.authorization, [...r.form.keys()]], [3, "/v1/tools/asr", "Bearer sk-1", ["file"]]);
      assert.deepEqual(Buffer.from(await r.form.get("file").arrayBuffer()), wav());
      assert.equal((await hear(engine)).problem, "DeepSeek answered 401: Your api key *** is invalid");
      assert.equal((await hear(engine)).problem, "DeepSeek answered 503: busy");
      assert.match((await hear(engine)).problem, /isn't a transcript/);
      assert.match((await hear(engine)).problem, /can't be reached/);
      assert.equal(d.requests.length, 9);
      assert.match((await hear({ engine: "deepseek" })).problem, /needs an API key/);
    }),

    t.test("a server elsewhere is spoken to as whisper-server or as OpenAI, by its address", async () => {
      const e = await fakeEngine(() => ({ body: { text: " hi " } }));
      cleanups.push(e.close);
      const { hear } = await setup();
      for (const more of [{ url: e.url }, { url: `${e.url}/v1/audio/transcriptions`, model: "whisper-1", key: "k" }, { url: `${e.url}/own/inference` }]) assert.equal((await hear({ engine: "server", ...more })).text, "hi");
      const seen = e.requests.map((r) => [r.url, r.form.get("model"), r.form.get("language"), r.form.get("response_format"), r.headers.authorization]);
      assert.deepEqual(seen, [["/inference", null, "auto", "json", undefined], ["/v1/audio/transcriptions", "whisper-1", null, "json", "Bearer k"], ["/own/inference", null, "auto", "json", undefined]]);
      e.close();
      assert.match((await hear({ engine: "server", url: e.url })).problem, /127\.0\.0\.1:\d+ can't be reached/);
      assert.match((await hear({ engine: "" })).problem, /No engine/);
    }),

    t.test("audio is never written down, and a result is given out once", async () => {
      const { speech, get, dir } = await setup();
      await get("tiny");
      const { id } = speech.transcribe({ engine: "whisper", model: "tiny", audio: wav().toString("base64") });
      await until("the result", () => speech.result({ id }).state === "done");
      assert.equal(speech.result({ id }).state, "lost");
      assert.deepEqual(readdirSync(path.join(dir, "speech")).sort(), ["ggml-tiny.bin", "ggml-vad.bin"]);
      assert.ok(!existsSync(path.join(dir, "speech.wav")));
    }),
  ]);
});
