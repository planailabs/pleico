// The recorder: say what you have in mind, or type it, and send it off. There is a microphone or a keyboard,
// the text, and a button to send it; whatever comes of it happens in the background, and asks in the inbox.
import { addPage, api, button, el, link, sure } from "./core.js";
import { microphone, speechSetup } from "./speech.js";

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

addPage("recorder", async (box) => {
  const hero = el("div", "recorder"), mic = el("button", "mic"), words = el("textarea"), says = el("p", "note"), row = el("div", "row-inline"), leave = link("Back to pleico", "inbox");
  let typing = false;
  mic.type = "button"; mic.append(icon(MIC));
  words.readOnly = true; words.rows = 1;
  says.setAttribute("role", "status");
  leave.className = "leave";

  // What was corrected by hand stays when the user goes on speaking.
  const fit = () => { words.style.height = "auto"; words.style.height = `${words.scrollHeight}px`; };
  const m = microphone({
    onText: (piece) => { words.value = `${words.value.trimEnd()} ${piece}`.trim(); draw(); words.scrollTop = words.scrollHeight; },
    onState: () => draw(),
    onLevel: (level) => {
      mic.style.setProperty("--level", level.toFixed(2));
      // Nobody is listened to by a page that isn't shown.
      if (!mic.isConnected) m.stop();
    },
  });
  const send = button("Send", async () => {
    send.disabled = true;
    try {
      await api("/ideas/collect", { text: words.value });
      m.clear(); words.value = "";
      draw(typing ? "Sent. Type the next one whenever you like." : "Sent. Say the next one whenever you like.");
      begin();
    } catch (e) { draw(e.message, true); } finally { send.disabled = false; }
  }, "main");
  const again = button("Try again", () => m.retry()), anew = sure(button("Start over"), () => { m.clear(); words.value = ""; draw(); begin(); }, "Forget all of it?");
  const begin = () => (typing ? words : mic).focus();
  // What is there already stays, so one can speak first and go on by hand.
  const other = button("Type instead", () => {
    typing = !typing;
    mic.replaceChildren(icon(typing ? KEYBOARD : MIC));
    hero.classList.toggle("typing", typing);
    draw(); begin();
  }, "quiet");

  function draw(text = "", bad = false) {
    const { state, problem, waiting } = m, listens = state === "listening", busy = state === "transcribing";
    mic.classList.toggle("on", listens);
    mic.setAttribute("aria-label", typing ? "Type" : listens ? "Stop" : words.value ? "Go on speaking" : "Speak");
    if (typing) mic.removeAttribute("aria-pressed"); else mic.setAttribute("aria-pressed", listens);
    words.setAttribute("aria-label", typing ? "What you have in mind" : "What you said");
    words.placeholder = typing ? "What do you have in mind?" : "";
    other.textContent = typing ? "Speak instead" : "Type instead";
    other.hidden = listens || busy;
    if (!listens) mic.style.setProperty("--level", 0);
    words.hidden = !words.value && !typing; words.readOnly = listens || busy;
    fit();
    const now = text || (problem ? `${problem}${waiting ? ` ${Math.ceil(waiting)} seconds of your words are kept until then.` : ""}` : busy ? "Transcribing" : "");
    // The same words again would be read out again.
    if (says.textContent !== now) says.textContent = now;
    says.className = bad || problem ? "bad" : "note";
    // Sending is for when all is said and there.
    const offered = listens || busy ? [] : [...(problem && waiting ? [again] : []), ...(words.value.trim() ? [send] : []), ...(words.value.trim() || waiting ? [anew] : [])];
    if (offered.length !== row.childElementCount || offered.some((o) => !o.isConnected)) row.replaceChildren(...offered);
  }

  mic.onclick = async () => {
    if (typing) return words.focus();
    if (m.state === "listening") return m.stop();
    mic.disabled = true;
    try {
      const { ready, why } = await speechSetup();
      if (!ready) { draw(why, true); says.append(" ", link("Set it up", "settings/speech")); return; }
      await m.start();
    } catch (e) { draw(e.message, true); } finally { mic.disabled = false; mic.focus(); }
  };
  words.oninput = () => draw();
  hero.append(mic, words, row, other, says);
  box.append(leave, hero);
  draw();
  mic.focus();
});

// Nothing else is on this page, not even the navigation.
const alone = () => document.body.classList.toggle("alone", location.hash.startsWith("#/recorder"));
addEventListener("hashchange", alone);
alone();
