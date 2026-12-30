// The recorder: say what you have in mind, and it is sent off; or type it, and send it. There is a microphone, how
// long it has listened, and the text, or a keyboard and a text field; whatever comes of it happens in the
// background, and asks in the inbox.
import { addPage, api, button, el, link } from "./core.js";
import { askMicrophone, microphone, speechSetup } from "./speech.js";

const SVG = "http://www.w3.org/2000/svg";
const MIC = ["M12 15a4 4 0 0 0 4-4V6a4 4 0 0 0-8 0v5a4 4 0 0 0 4 4Z", "M5.5 11a6.5 6.5 0 0 0 13 0", "M12 17.5V21"];
const KEYBOARD = ["M4.5 6h15A2.5 2.5 0 0 1 22 8.5v7a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 15.5v-7A2.5 2.5 0 0 1 4.5 6Z", "M6 9.7h.01M9 9.7h.01M12 9.7h.01M15 9.7h.01M18 9.7h.01M6 12.2h.01M9 12.2h.01M12 12.2h.01M15 12.2h.01M18 12.2h.01", "M8.5 15h7"];
function icon(paths) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

/** Seconds as hh:mm:ss. */
const clock = (s) => [s / 3600, (s / 60) % 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":");

addPage("recorder", async (box) => {
  const hero = el("div", "recorder"), mic = el("button", "mic"), time = el("p", "time"), words = el("p", "words"), draft = el("textarea"), says = el("p", "note"), loader = el("div", "loader"), row = el("div", "row-inline"), leave = link("Back to pleico", "inbox"), setUp = link("Set it up", "settings/speech");
  mic.type = "button"; mic.append(icon(MIC));
  let typing = false;
  draft.setAttribute("aria-label", "What you have in mind"); draft.placeholder = "What do you have in mind?";
  says.setAttribute("role", "status");
  leave.className = "leave";
  // `says` has it in words.
  loader.setAttribute("aria-hidden", "true");

  // Whether the browser gives the microphone: null while it asks, then why not, or "".
  let refused = null, asking = null;
  const ask = () => (asking ??= askMicrophone().then((why) => { refused = why; asking = null; draw(); }));
  // What the user has switched on, from the click on; null once it is off. `on` when it listens.
  let turn = null;
  // What the page says until the next click, and what it offers with that.
  let note = "", bad = false, offer = null, sending = false;
  const tell = (text, isBad = false, more = null) => { note = text; bad = isBad; offer = more; draw(); };

  const m = microphone({
    onText: () => { draw(); words.scrollTop = words.scrollHeight; },
    onState: ({ state }) => { if (turn?.on && state !== "listening") turn = null; draw(); },
    onLevel: (level) => {
      mic.style.setProperty("--level", level.toFixed(2));
      time.textContent = clock(m.seconds);
      // Nobody is listened to by a page that isn't shown, and half a thought isn't sent.
      if (!mic.isConnected) m.clear();
    },
  });
  const again = button("Try again", async () => { tell(""); await m.retry(); await finish(); });
  const send = button("Send", async () => {
    const problem = await collect(draft.value);
    if (!problem) draft.value = "";
    tell(problem || "Sent. Type the next one whenever you like.", !!problem);
    draft.focus();
  }, "main");
  const other = button("Type instead", () => {
    typing = !typing;
    // Spoken words that couldn't be sent go on by hand. Audio without its text stays with the microphone.
    if (typing && offer === again) { draft.value = `${draft.value.trimEnd()} ${m.text}`.trim(); m.clear(); }
    mic.replaceChildren(icon(typing ? KEYBOARD : MIC));
    other.textContent = typing ? "Speak instead" : "Type instead";
    hero.classList.toggle("typing", typing);
    tell("");
    (typing ? draft : mic).focus();
  }, "quiet");

  function draw() {
    const { state, problem, waiting, text } = m, listens = state === "listening", busy = state === "transcribing" || sending, starts = !!turn && !listens;
    mic.classList.toggle("on", listens);
    mic.classList.toggle("off", !typing && refused !== "");
    // Another recording would push out words that aren't sent yet.
    const held = document.activeElement === mic, back = mic.disabled && !busy;
    mic.disabled = busy;
    if (back && (held || document.activeElement === document.body)) mic.focus();
    loader.classList.toggle("on", m.pending || sending);
    mic.setAttribute("aria-label", typing ? "Type" : listens || starts ? "Stop" : refused ? "Allow the microphone" : "Speak");
    if (typing) mic.removeAttribute("aria-pressed"); else mic.setAttribute("aria-pressed", listens || starts);
    if (!listens) mic.style.setProperty("--level", 0);
    time.hidden = typing || !m.seconds; time.textContent = `${listens ? "" : "audio "}${clock(m.seconds)}`;
    words.hidden = typing || !text;
    draft.hidden = !typing; draft.readOnly = sending;
    draft.style.height = "auto"; draft.style.height = `${draft.scrollHeight}px`;
    other.hidden = listens || busy || starts;
    if (words.textContent !== text) words.textContent = text;
    const now = note || (typing ? (sending ? "Sending" : "") : problem ? `${problem}${waiting ? ` ${Math.ceil(waiting)} seconds of your words are kept until then.` : ""}` : sending ? "Sending" : busy ? "Transcribing" : refused === null ? "Allow the microphone when the browser asks." : refused || (starts ? "Starting" : ""));
    // The same words again would be read out again.
    if (says.textContent !== now) says.textContent = now;
    says.className = bad || (!typing && (problem || (refused && !note && !busy))) ? "bad" : "note";
    // Only what went wrong needs more than the microphone.
    const more = listens || busy || starts ? null : typing ? (draft.value.trim() ? send : null) : offer ?? (problem && (waiting || text) ? again : null);
    if (row.firstChild !== more) row.replaceChildren(...(more ? [more] : []));
  }

  /** Hands an idea to the collector. Returns what went wrong, or "". */
  async function collect(text) {
    sending = true;
    tell("");
    try { await api("/ideas/collect", { text }); return ""; } catch (e) { return e.message; } finally { sending = false; }
  }
  /** Sends it off once all of it is there. What failed waits for "Try again". */
  async function finish() {
    if (m.state !== "idle") return;
    if (!m.text) return tell("No words were recognized. Try it again.", true);
    const problem = await collect(m.text);
    if (problem) tell(`${problem} Your words are not sent yet.`, true, again); else tell("Sent. Press the microphone for the next one.");
  }
  mic.onclick = async () => {
    if (typing) return draft.focus();
    // A click while it is on always ends it, also while it still starts.
    if (turn) {
      const { on } = turn;
      turn = null;
      await m.stop();
      return on ? finish() : undefined;
    }
    const mine = (turn = {});
    try {
      tell("");
      if (refused !== "") { refused = null; draw(); await ask(); }
      if (turn !== mine) return;
      if (refused) { turn = null; return draw(); }
      const { ready, why } = await speechSetup();
      if (turn !== mine) return;
      if (!ready) { turn = null; return tell(why, true, setUp); }
      // Only now that it can record is the last one forgotten.
      m.clear();
      const listens = await m.start();
      if (turn !== mine) return;
      if (listens) mine.on = true; else { turn = null; refused = m.problem; draw(); }
    } catch (e) { if (turn === mine) { turn = null; tell(e.message, true); } }
  };
  draft.oninput = () => tell("");
  hero.append(mic, time, words, draft, loader, row, other, says);
  box.append(leave, hero);
  draw();
  mic.focus();
  // Asked for on arrival, so that the first click records. Not waited for: the page is there meanwhile.
  ask();
  // Changed in the browser's settings while the page is open.
  navigator.permissions?.query({ name: "microphone" }).then((p) => { p.onchange = () => { if (mic.isConnected && p.state !== "prompt") ask(); }; }, () => {});
});

// Nothing else is on this page, not even the navigation.
const alone = () => document.body.classList.toggle("alone", location.hash.startsWith("#/recorder"));
addEventListener("hashchange", alone);
alone();
