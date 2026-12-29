// For the tests of speech to text: a whisper-server, the place its models come from, and engines elsewhere.
import http from "node:http";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A WAV file of a tone, as the page makes them. */
export function wav(seconds = 1, rate = 16000) {
  const data = Buffer.alloc(Math.round(seconds * rate) * 2), head = Buffer.alloc(44);
  for (let i = 0; i < data.length / 2; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** Serves what `answer({url, headers, form, n})` returns: {status, headers, body}. Keeps the requests. */
export async function fakeEngine(answer) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    const form = req.method === "POST" ? await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData() : null;
    const r = { url: req.url, headers: req.headers, form, n: requests.length + 1 };
    requests.push(r);
    const { status = 200, headers = {}, body = {} } = await answer(r);
    res.writeHead(status, headers).end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Small files in the place of the models, for the options of `createSpeech`. */
export async function fakeModels(names = ["tiny", "base"]) {
  const files = new Map();
  const file = (name, size) => {
    const bytes = Buffer.alloc(size, name), f = { file: `ggml-${name}.bin`, from: `/m/${name}`, size, sha256: createHash("sha256").update(bytes).digest("hex") };
    files.set(f.from, bytes);
    return f;
  };
  const vad = file("vad", 100), models = names.map((name, i) => ({ name, about: `about ${name}`, ...file(name, 1000 + i) }));
  let gate = Promise.resolve();
  const host = await fakeEngine(async ({ url }) => { const body = files.get(url); if (url !== "/m/vad") await gate; return { body }; });
  return { files, host, options: { vad, models, from: host.url }, /** Holds models back until the function it returns is called. */ hold: () => { let go; gate = new Promise((r) => { go = r; }); return go; } };
}

/**
 * A folder with a whisper-server in it, which says how long the audio was, and notes how it was started.
 * Files in the folder steer it: `slow` and `broken`.
 */
export function fakeWhisper(folder) {
  mkdirSync(folder, { recursive: true });
  const program = path.join(folder, "whisper-server"), log = path.join(folder, "starts.jsonl");
  writeFileSync(program, `#!${process.execPath}
const http = require("node:http"), fs = require("node:fs"), dir = ${JSON.stringify(folder)};
const args = process.argv.slice(2), arg = (name) => args[args.indexOf(name) + 1];
if (fs.existsSync(dir + "/broken")) { console.error("failed to load model"); process.exit(3); }
if (!fs.existsSync(arg("--model")) || !fs.existsSync(arg("--vad-model"))) { console.error("no model"); process.exit(4); }
fs.appendFileSync(dir + "/starts.jsonl", JSON.stringify({ pid: process.pid, args, env: Object.keys(process.env) }) + "\\n");
let ready = false;
setTimeout(() => { ready = true; }, 150);
http.createServer(async (req, res) => {
  if (req.url === "/health") return res.writeHead(ready ? 200 : 503).end("{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
  while (fs.existsSync(dir + "/slow")) await new Promise((r) => setTimeout(r, 20));
  const size = form.get("file").size - 44;
  res.end(JSON.stringify({ text: " heard " + (size / 32000).toFixed(1) + "\\n seconds\\n" }));
}).listen(Number(arg("--port")), arg("--host"));
`);
  chmodSync(program, 0o755);
  return { env: { PATH: folder, HOME: folder, PLEICO_CLAUDE_TOKEN: "tok" }, starts: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}
