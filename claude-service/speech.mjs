// Speech to text, with the engine that the user chose. pleico sends that choice along with each piece
// of audio, so nothing about it is kept here.
//
//   POST /speech/status      {} -> {program, models: [{name, about, size, state, have, problem}]}
//   POST /speech/model       {name, action: download | cancel | remove}
//   POST /speech/transcribe  {engine: whisper | server | deepseek, model, url, key, audio} -> {id}
//   POST /speech/result      {id} -> {state: working | done | failed | lost, text, seconds, engine, problem}
//
// `audio` is a WAV file in base64. A transcription takes seconds, and pleico's server has one thread, so it
// goes on here by itself and is asked for. Audio and text are private: they are only ever in memory, in no
// message of an error, and an answer is forgotten once it was given out.
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, createWriteStream, mkdirSync, statSync } from "node:fs";
import { rename, rm, statfs } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { McpError } from "./mcp.mjs";

const DEEPSEEK = "https://api.deepseek.com/v1/tools/asr";
const HUGGING_FACE = "https://huggingface.co";
/** DeepSeek's limits. They suit the others too: the page cuts long before. */
const MAX_BYTES = 8 * 1024 * 1024, MAX_SECONDS = 120;
/** Below the 300 seconds after which `fetch` gives up by itself, with words that help nobody. */
const PATIENCE_MS = 280000;
const KEPT_MS = 10 * 60000;

// whisper.cpp's own files, at a fixed state of its repositories, with the size and SHA-256 they have there.
const WHISPER = "/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/";
export const MODELS = [
  { name: "tiny", about: "fastest, many mistakes", size: 77691713, sha256: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21" },
  { name: "base", about: "fast, enough for clear speech", size: 147951465, sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe" },
  { name: "small", about: "a good start without a graphics card", size: 487601967, sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b" },
  { name: "medium", about: "better, slow without a graphics card", size: 1533763059, sha256: "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208" },
  { name: "large-v3-turbo-q5_0", about: "nearly the best, in little memory", size: 574041195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" },
  { name: "large-v3-turbo", about: "nearly the best, and much faster than large-v3", size: 1624555275, sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69" },
  { name: "large-v3", about: "the best and the slowest", size: 3095033483, sha256: "64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2" },
].map((m) => ({ ...m, file: `ggml-${m.name}.bin`, from: `${WHISPER}ggml-${m.name}.bin` }));
/** Tells speech from other sounds, so that whisper doesn't make up words for a noise. Comes with every model. */
export const VAD = { file: "ggml-silero-v6.2.0.bin", from: "/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin", size: 885098, sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987" };

const sizeOf = (file) => { try { return statSync(file).size; } catch { return -1; } };
const inMB = (bytes) => `${Math.ceil(bytes / 1e6)} MB`;

/** The length of a 16-bit PCM WAV file. Refuses everything else, before it is sent anywhere. */
export function wavSeconds(wav) {
  if (wav.length > MAX_BYTES) throw new McpError("A piece of audio may have 8 MB at most.");
  const wrong = new McpError("The audio is not a 16-bit PCM WAV file.");
  if (wav.length < 44 || wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") throw wrong;
  let rate = 0;
  for (let at = 12; at + 8 <= wav.length; ) {
    const name = wav.toString("latin1", at, at + 4), size = wav.readUInt32LE(at + 4);
    if (name === "fmt " && at + 24 <= wav.length) {
      if (wav.readUInt16LE(at + 8) !== 1 || wav.readUInt16LE(at + 22) !== 16) throw wrong;
      rate = wav.readUInt32LE(at + 16);
    }
    if (name === "data") {
      const seconds = Math.min(size, wav.length - at - 8) / rate;
      if (!(seconds > 0 && Number.isFinite(seconds))) throw wrong;
      if (seconds > MAX_SECONDS) throw new McpError(`A piece of audio may be ${MAX_SECONDS} seconds long at most.`);
      return seconds;
    }
    at += 8 + size + (size % 2);
  }
  throw wrong;
}

function findProgram(name, env) {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, name);
    try { accessSync(file, constants.X_OK); if (dir) return file; } catch {}
  }
}

/** A port that nobody listens on right now. */
const freePort = () => new Promise((resolve, reject) => {
  const s = http.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/**
 * Sends a piece and returns the text. Never follows a redirect: the audio and the key go where the
 * user said, and nowhere else.
 */
async function ask(url, { key, fields = {}, who }, wav) {
  const signal = AbortSignal.timeout(PATIENCE_MS), hide = (text) => (key ? text.replaceAll(key, "***") : text);
  for (let tries = 1; ; tries++) {
    const form = new FormData();
    form.append("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    let res, text;
    try {
      res = await fetch(url, { method: "POST", body: form, redirect: "error", signal, headers: key ? { authorization: `Bearer ${key}` } : {} });
      text = await res.text();
    } catch (e) {
      if (signal.aborted) throw new McpError(`${who} took longer than ${PATIENCE_MS / 60000 | 0} minutes for this piece. A smaller model is faster.`);
      throw new McpError(hide(`${who} can't be reached: ${e.cause?.message || e.message}`));
    }
    if ((res.status === 429 || res.status === 503) && tries < 3) {
      const wait = res.headers.get("retry-after");
      await sleep(Math.min(wait !== null && Number(wait) >= 0 ? Number(wait) : tries * 2, 20) * 1000);
      continue;
    }
    let answer;
    try { answer = JSON.parse(text); } catch { /* said below */ }
    if (!res.ok) {
      const why = answer?.error?.message ?? answer?.message ?? answer?.error ?? "";
      throw new McpError(hide(`${who} answered ${res.status}${typeof why === "string" && why ? `: ${why.slice(0, 300)}` : ""}`));
    }
    if (typeof answer?.text !== "string") throw new McpError(`${who} answered with something that isn't a transcript. Is the address right?`);
    return { text: answer.text.replace(/\s+/g, " ").trim(), seconds: answer.duration_ms > 0 ? answer.duration_ms / 1000 : 0 };
  }
}

// Runs a program that ends when this service does, however that dies: the pipe closes then.
const KEEPER = `exec 3<&0
"$@" 3<&- </dev/null & program=$!
{ read -r _ <&3; kill $program; } >/dev/null 2>&1 & keeper=$!
wait $program; status=$?
kill $keeper 2>/dev/null
exit $status`;

export function createSpeech(dir, { models = MODELS, vad = VAD, from = HUGGING_FACE, deepseek = DEEPSEEK, idleMs = 10 * 60000, env = process.env } = {}) {
  const folder = path.join(dir, "speech"), place = (f) => path.join(folder, f.file);
  const there = (f) => sizeOf(place(f)) === f.size;
  const known = (name) => models.find((m) => m.name === name) ?? (() => { throw new McpError(`There is no model called ${name}. There are ${models.map((m) => m.name).join(", ")}.`); })();
  let closed = false;

  // --- Models ---

  /** The one download there is: {name, have, stop}. */
  let loading = null;
  /** Why the last download of a model failed, by its name. */
  const problems = new Map();

  /** What there is of a model. It is read from the disk each time, so it can't be wrong. */
  function stateOf(m) {
    if (loading?.name === m.name) return "loading";
    if (there(m) && there(vad)) return "ready";
    return sizeOf(`${place(m)}.part`) >= 0 ? "interrupted" : "missing";
  }

  async function fetchFile(f, job) {
    const part = `${place(f)}.part`, hash = createHash("sha256");
    const res = await fetch(from + f.from, { signal: job.stop.signal });
    if (!res.ok) throw new McpError(`${new URL(from).host} answered ${res.status}`);
    let have = 0;
    await pipeline(res.body, async function* (chunks) {
      for await (const c of chunks) {
        have += c.length; job.have += c.length;
        if (have > f.size) break;
        hash.update(c);
        yield c;
      }
    }, createWriteStream(part, { mode: 0o600 }));
    if (have !== f.size || hash.digest("hex") !== f.sha256) throw new McpError(`${f.file} didn't arrive as whisper.cpp publishes it, so it was thrown away. Try again.`);
    await rename(part, place(f));
  }

  /** Goes on by itself, and never fails: what went wrong is in `problems`. */
  async function download(m) {
    const job = (loading = { name: m.name, have: 0, stop: new AbortController() });
    problems.delete(m.name);
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const { bavail, bsize } = await statfs(folder), missing = [vad, m].filter((f) => !there(f)), needs = missing.reduce((n, f) => n + f.size, 0);
      // Some room stays, because everything else of pleico is on the same disk.
      if (bavail * bsize < needs + 200e6) throw new McpError(`${m.name} needs ${inMB(needs)}, and only ${inMB(bavail * bsize)} are free on the disk.`);
      for (const f of missing) await fetchFile(f, job);
    } catch (e) {
      // What a restart interrupts stays, and tells the page that there was something.
      if (closed) return;
      if (!job.stop.signal.aborted) problems.set(m.name, `The download failed: ${e.cause?.message || e.message}`);
      for (const f of [vad, m]) await rm(`${place(f)}.part`, { force: true }).catch(() => {});
    } finally { if (loading === job) loading = null; }
  }

  async function act({ name, action }) {
    const m = known(name);
    if (closed) throw new McpError("pleico is restarting. Try again in a moment.");
    if (action === "download") {
      if (stateOf(m) === "ready") return;
      if (loading) throw new McpError(`${loading.name} is being downloaded. Wait for it, or cancel it.`);
      void download(m);
    } else if (action === "cancel") {
      if (loading?.name === name) loading.stop.abort();
    } else if (action === "remove") {
      if (loading?.name === name) throw new McpError(`${name} is being downloaded. Cancel that first.`);
      if (running?.name === name) running.end();
      problems.delete(name);
      for (const file of [place(m), `${place(m)}.part`]) await rm(file, { force: true });
    } else throw new McpError(`Unknown action ${action}`);
  }

  // --- whisper-server ---

  /** The one that runs: {name, url: a promise, uses, end, ended}. */
  let running = null;

  function startWhisper(m) {
    const program = findProgram("whisper-server", env);
    if (!program) throw new McpError("whisper-server was not found. Install whisper.cpp (whisper-cpp in Nix and Homebrew) so that it is on pleico's PATH, and restart pleico, or enter the address of one that runs elsewhere.");
    if (stateOf(m) !== "ready") throw new McpError(`The model ${m.name} isn't downloaded. Do that in the settings, under Speech to text.`);
    // It has no use for what pleico may do.
    const { PLEICO_CLAUDE_TOKEN, ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, ...rest } = env;
    const w = { name: m.name, uses: 0, ended: null };
    const boot = async () => {
      const port = await freePort();
      if (w.ended) throw new McpError(w.ended);
      const child = spawn("/bin/sh", ["-c", KEEPER, "sh", program, "--host", "127.0.0.1", "--port", String(port), "--model", place(m), "--language", "auto",
        "--suppress-nst", "--vad", "--vad-model", place(vad), "--threads", String(Math.min(availableParallelism(), 8))], { cwd: folder, env: rest, stdio: ["pipe", "ignore", "pipe"] });
      child.stdin.on("error", () => {});
      w.child = child;
      // Only what it says until it listens is looked at: later it is about what was spoken.
      let said = "", listens = false;
      child.stderr.on("data", (d) => { if (!listens) said = (said + d).slice(-2000); });
      const gone = (why) => {
        w.ended ??= why;
        if (running === w) running = null;
      };
      child.on("error", (e) => gone(`whisper-server can't be started: ${e.message}`));
      child.on("exit", (code) => gone(code === 137 ? "whisper-server was killed, probably for lack of memory. A smaller model needs less." : `whisper-server ended with status ${code}${listens ? "" : `: ${said.trim().split("\n").slice(-3).join(" ")}`}`));
      for (let tries = 0; ; tries++) {
        if (w.ended) throw new McpError(w.ended);
        // It listens once the model is loaded.
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status !== 503) break; } catch { /* not yet */ }
        if (tries > 1200) { w.end(); throw new McpError("whisper-server didn't get ready within two minutes."); }
        await sleep(100);
      }
      listens = true; said = "";
      return `http://127.0.0.1:${port}/inference`;
    };
    w.end = () => {
      clearTimeout(w.timer);
      w.ended ??= "whisper-server was stopped.";
      if (running === w) running = null;
      w.child?.stdin.destroy();
    };
    running = w;
    w.url = boot();
    w.url.catch(() => w.end());
    return w;
  }

  async function whisper(name, wav) {
    const m = known(name);
    if (running && running.name !== name) running.end();
    const w = running ?? startWhisper(m);
    w.uses++;
    clearTimeout(w.timer);
    try {
      const url = await w.url;
      try { return await ask(url, { who: "whisper-server", fields: { response_format: "json" } }, wav); } catch (e) {
        // Its end is heard of a moment after the connection broke.
        for (let i = 0; i < 20 && !w.ended; i++) if (/can't be reached/.test(e.message)) await sleep(50); else break;
        throw w.ended ? new McpError(w.ended) : e;
      }
    } finally {
      if (--w.uses === 0 && !w.ended) { w.timer = setTimeout(w.end, idleMs); w.timer.unref(); }
    }
  }

  // --- Pieces ---

  function engine({ engine, model, url, key }, wav) {
    if (engine === "whisper") return whisper(model, wav);
    if (engine === "deepseek") {
      if (!key) throw new McpError("DeepSeek needs an API key. Enter it in the settings, under Speech to text.");
      return ask(deepseek, { who: "DeepSeek", key }, wav);
    }
    if (engine === "server") {
      const to = new URL(url), openai = to.pathname.endsWith("/audio/transcriptions");
      if (to.pathname === "/") to.pathname = "/inference";
      // whisper-server takes everything for English unless told otherwise; others detect it, and don't know "auto".
      return ask(to.href, { who: to.host, key, fields: { response_format: "json", ...(model && { model }), ...(!openai && { language: "auto" }) } }, wav);
    }
    throw new McpError("No engine for speech to text is set up. Choose one in the settings.");
  }

  const pieces = new Map();

  function transcribe(b) {
    if (closed) throw new McpError("pleico is restarting. Try again in a moment.");
    const wav = Buffer.from(String(b.audio ?? ""), "base64"), length = wavSeconds(wav), id = randomUUID();
    pieces.set(id, { state: "working" });
    (async () => engine(b, wav))().then(
      ({ text, seconds }) => ({ state: "done", text, seconds: seconds || length, engine: b.engine }),
      (e) => ({ state: "failed", problem: String(e?.message ?? e) }),
    ).then((result) => {
      pieces.set(id, result);
      // The page may be gone.
      setTimeout(() => pieces.delete(id), KEPT_MS).unref();
    });
    return { id };
  }

  /** Given out once, so that nothing is counted twice. `lost`: another service had it, before a restart. */
  function result({ id }) {
    const p = pieces.get(id) ?? { state: "lost" };
    if (p.state !== "working") pieces.delete(id);
    return p;
  }

  const status = () => ({
    program: !!findProgram("whisper-server", env),
    models: models.map((m) => ({ name: m.name, about: m.about, size: m.size, state: stateOf(m), have: loading?.name === m.name ? loading.have : 0, problem: problems.get(m.name) ?? "" })),
  });

  return {
    status, act, transcribe, result,
    /** Ends what runs. Pieces that are still worked on are sent again by the page. */
    close: () => { closed = true; loading?.stop.abort(); running?.end(); },
  };
}
