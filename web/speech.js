// Speech to text for any page: records, cuts at pauses, and hands on the text while the user goes on
// speaking. It draws nothing. The audio stays in this page's memory until its text is there; it is sent
// to pleico, which passes it to the engine chosen in the settings, and is kept nowhere.
//
//   import { microphone, speechSetup } from "./speech.js";
//
//   const { ready, why } = await speechSetup();   Is an engine set up? If not, lead to #/settings/speech.
//
//   const mic = microphone({ onText, onState, onLevel });      all three may be left out
//     onText(piece, mic)   the text of the next piece, in the order it was spoken; never empty
//     onState(mic)         something below has changed, except `level`
//     onLevel(level, mic)  about ten times a second while it listens
//
//   await mic.start()   Asks for the microphone and listens. True once it does. False if it can't: then the
//                       state is "failed" and `problem` says why. Goes on after an earlier stop.
//   await mic.stop()    Lets go of the microphone and sends the last piece at once. Resolves when all that was
//                       said is transcribed, or when that failed.
//   mic.retry()         Tries again after a failure: first the piece that failed, then those after it.
//   mic.clear()         Stops, and forgets the text and the audio that waits. Back to "idle".
//
//   mic.state     "idle"          not listening, and nothing waits
//                 "listening"     hears the user; earlier pieces may be on their way
//                 "transcribing"  no longer listening, but text is still to come
//                 "failed"        no longer listening, and `problem` says what went wrong
//                                 (with `waiting` at 0 there is nothing to try again: no microphone, or nothing heard)
//   mic.level     0 to 1, how loud it is right now; 0 when it doesn't listen
//   mic.text      all text since the start or the last clear(), pieces joined by a space
//   mic.problem   what went wrong, for the user to read, or "". It may be set while "listening": the user can
//                 go on, nothing is lost, and the next piece tries again by itself, or retry() at once
//   mic.waiting   seconds of audio that have no text yet; what clear() would lose
//
// A button for a text box, with all that belongs to it, is `dictation(textarea)` in dictate.js.
// It goes on listening if the element that started it leaves the page: whoever uses it calls stop() then.
import { api, sleep } from "./core.js";

export const RATE = 16000;
/** The worklet hands on a tenth of a second at a time; everything below counts in these. */
export const CHUNK = RATE / 10;
// A pause of 1.5 seconds ends a piece, and one of 0.7 seconds if it is 8 seconds long: engines need the words
// around a word. 25 seconds are the most.
const SHORT_PAUSE = 7, LONG_PAUSE = 15, ENOUGH = 80, LONGEST = 250, LOOK_BACK = 50, LEAD = 5;

const rmsOf = (chunk) => Math.sqrt(chunk.reduce((sum, x) => sum + x * x, 0) / chunk.length);

/**
 * Cuts what comes in at pauses. Speech is what is well above the quietest sound of late; in doubt it is
 * speech, because whoever transcribes can tell better. Silence before anybody speaks is left out.
 */
export class Cutter {
  chunks = []; loudness = []; voiced = 0; quiet = 0; floor = 0.0005;

  /** Takes a chunk; returns the chunks of a piece if one has come to its end, else null. */
  push(chunk) {
    const rms = rmsOf(chunk);
    // It follows the noise of a room up slowly, and down at once.
    this.floor = Math.max(Math.min(rms, this.floor * 1.01), 0.0005);
    const speaks = rms > Math.max(0.004, this.floor * 3);
    this.chunks.push(chunk); this.loudness.push(rms);
    if (speaks) { this.voiced++; this.quiet = 0; } else this.quiet++;
    if (!this.voiced) { while (this.chunks.length > LEAD) { this.chunks.shift(); this.loudness.shift(); } return null; }
    const n = this.chunks.length;
    if (this.quiet >= LONG_PAUSE || (this.quiet >= SHORT_PAUSE && n >= ENOUGH)) return this.end();
    if (n < LONGEST) return null;
    // No pause for a long time: where it was quietest of late, which is hardly in the middle of a word.
    const late = this.loudness.slice(-LOOK_BACK), at = n - LOOK_BACK + late.indexOf(Math.min(...late)) + 1;
    const piece = this.chunks.splice(0, at);
    this.loudness.splice(0, at);
    // The rest is the beginning of the next piece; nobody paused, so it counts as spoken.
    this.voiced = this.chunks.length ? 1 : 0;
    this.quiet = Math.min(this.quiet, this.chunks.length);
    return piece;
  }

  /** All that is left, if anybody spoke in it. */
  end() {
    const piece = this.voiced ? this.chunks : null;
    this.chunks = []; this.loudness = []; this.voiced = 0; this.quiet = 0;
    return piece;
  }
}

/** Chunks of samples from -1 to 1 as a WAV file: mono, 16 bits. */
export function toWav(chunks) {
  const n = chunks.reduce((sum, c) => sum + c.length, 0), v = new DataView(new ArrayBuffer(44 + n * 2));
  const word = (at, text) => { for (let i = 0; i < 4; i++) v.setUint8(at + i, text.charCodeAt(i)); };
  word(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); word(8, "WAVE"); word(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  word(36, "data"); v.setUint32(40, n * 2, true);
  let at = 44;
  for (const c of chunks) for (const x of c) { v.setInt16(at, Math.round(Math.max(-1, Math.min(1, x)) * 32767), true); at += 2; }
  return new Blob([v.buffer], { type: "audio/wav" });
}

export const speechSetup = async () => { const { ready, why } = await api("/speech"); return { ready, why }; };

/** Like `api`, but it never loads the page anew: the audio is only in here. */
async function post(path, body) {
  const res = await fetch(`/api/speech/pieces${path}`, { method: "POST", headers: { "x-pleico": "1" }, body });
  if (res.status === 401) throw Object.assign(new Error("You are logged out. Log in again in another tab, then try again here."), { final: true });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

/** The text of a piece. A deploy in between is no failure: the next server is asked, and gets the audio again. */
async function transcribe(wav) {
  for (let id, taken = false, missed = 0; ;) {
    try {
      if (!id) ({ id } = await post("", wav));
      taken = true;
      const r = await post(`/${id}`);
      if (r.state === "done") return r.text;
      if (r.state === "failed") throw Object.assign(new Error(r.problem), { final: true });
      if (r.state === "lost") { id = undefined; if (++missed > 3) throw Object.assign(new Error("pleico lost the recording on its way to the engine."), { final: true }); }
      await sleep(250);
    } catch (e) {
      // What is wrong with the settings is said at once; only a server that is away is waited for.
      if (e.final || (!taken && !(e instanceof TypeError)) || ++missed > 15) throw e instanceof TypeError ? new Error("pleico doesn't answer.") : e;
      await sleep(1000);
    }
  }
}

function whyNot(e) {
  if (!isSecureContext || !navigator.mediaDevices) return "The browser gives the microphone only to pages with https, or on localhost. Open pleico that way to dictate.";
  if (e?.name === "NotAllowedError") return (document.permissionsPolicy ?? document.featurePolicy)?.allowsFeature("microphone") === false
    ? "The header Permissions-Policy, which a proxy in front of pleico seems to add, forbids the microphone. It has to allow microphone=(self)."
    : "The browser doesn't let this page use the microphone. Allow it in the browser's settings for this site.";
  if (e?.name === "NotFoundError") return "There is no microphone.";
  if (e?.name === "NotReadableError") return "The microphone can't be opened. Perhaps another program uses it.";
  return e ? `The microphone can't be used: ${e.message}` : "";
}

export function microphone({ onText, onState, onLevel } = {}) {
  let cutter = new Cutter(), queue = [], pumping = null, opening = null, closing = null, open = null, level = 0, text = "", problem = "", heard = false;

  const mic = {
    get state() { return open ? "listening" : problem ? "failed" : queue.length ? "transcribing" : "idle"; },
    get level() { return level; },
    get text() { return text; },
    get problem() { return problem; },
    get waiting() { return [...queue.map((p) => p.seconds), cutter.voiced ? cutter.chunks.length / 10 : 0].reduce((a, b) => a + b, 0); },

    start() {
      if (open && !closing) return Promise.resolve(true);
      return (opening ??= Promise.resolve(closing).then(begin).finally(() => { opening = null; }));
    },

    async stop() {
      if (opening) await opening;
      if (open) { await close(); add(cutter.end()); if (!heard) problem ||= "Nothing was heard. Is the right microphone chosen, and is it switched on?"; }
      changed();
      // A failure that stood already isn't tried again by itself.
      if (!problem || pumping) await pump();
    },

    retry() { problem = ""; const all = pump(); changed(); return all; },

    clear() {
      // Whatever is still on its way belongs to the old queue.
      queue = []; pumping = null; cutter = new Cutter(); text = problem = "";
      if (opening) opening.then(() => mic.clear());
      // The last moment that still comes in is forgotten, too.
      else if (open) close().then(() => { cutter = new Cutter(); changed(); });
      changed();
    },
  };

  const guard = (ev) => { if (open || queue.length) ev.preventDefault(); };
  function changed() {
    // Leaving the page would lose what isn't transcribed; the browser asks first.
    if (open || queue.length) addEventListener("beforeunload", guard); else removeEventListener("beforeunload", guard);
    onState?.(mic);
  }

  function add(piece) {
    if (!piece) return;
    heard = true;
    queue.push({ wav: toWav(piece), seconds: piece.length / 10 });
    pump();
  }

  function pump() {
    if (pumping || !queue.length) return pumping ?? Promise.resolve();
    const mine = queue;
    problem = "";
    const run = (async () => {
      while (mine.length) {
        let said;
        try { said = await transcribe(mine[0].wav); } catch (e) { if (mine === queue) problem = e.message; break; }
        if (mine !== queue) return;
        mine.shift();
        if (said) { text += (text && " ") + said; onText?.(said, mic); }
        changed();
      }
    })().finally(() => { if (pumping === run) { pumping = null; changed(); } });
    return (pumping = run);
  }

  async function begin() {
    problem = "";
    heard = false;
    let stream, context;
    try {
      problem = whyNot();
      if (problem) return false;
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      context = new AudioContext();
      await context.audioWorklet.addModule("/web/speech-worklet.js");
      // Nothing above half the lower rate may be left when the worklet takes fewer samples, or it would come back as noise.
      let last = context.createMediaStreamSource(stream);
      for (const Q of [0.51, 0.6, 0.9, 2.56]) { const f = new BiquadFilterNode(context, { type: "lowpass", frequency: 7000, Q: 20 * Math.log10(Q) }); last.connect(f); last = f; }
      const node = new AudioWorkletNode(context, "pleico-samples", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit", processorOptions: { rate: RATE, chunk: CHUNK } });
      last.connect(node);
      open = { stream, context, node };
      node.port.onmessage = ({ data }) => take(data);
      for (const t of stream.getTracks()) t.onended = async () => { await mic.stop(); problem ||= "The microphone is gone. What was said before is kept."; changed(); };
      // Some browsers let it wait for a click, and this may come a moment after one.
      context.resume().catch(() => {});
      changed();
      return true;
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      context?.close();
      problem = whyNot(e);
      return false;
    } finally { if (!open) changed(); }
  }

  function take(chunk) {
    const rms = rmsOf(chunk);
    // From -60 to -10 decibels, which is about how loud it seems to people.
    level = open && rms > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(rms) + 60) / 50)) : 0;
    const piece = cutter.push(chunk), had = queue.length;
    add(piece);
    if (queue.length !== had) changed();
    onLevel?.(level, mic);
  }

  /** Lets go of the microphone, once the worklet has handed over the last moment. */
  const close = () => (closing ??= letGo().finally(() => { closing = null; }));
  async function letGo() {
    const { stream, context, node } = open;
    for (const t of stream.getTracks()) t.onended = null;
    const { port } = node;
    await new Promise((done) => {
      const each = port.onmessage;
      port.onmessage = (ev) => { if (ev.data) each(ev); else done(); };
      port.postMessage("end");
      setTimeout(done, 300);
    });
    port.onmessage = null;
    stream.getTracks().forEach((t) => t.stop());
    context.close();
    open = null;
    level = 0;
    onLevel?.(0, mic);
  }

  return mic;
}
