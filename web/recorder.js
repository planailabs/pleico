// The recorder: say what you have in mind and send it off. There is a microphone, the text as it is spoken,
// and a button to send it; whatever comes of it happens in the background, and asks in the inbox.
import { addPage, api, button, el, link } from "./core.js";
import { microphone, speechSetup } from "./speech.js";

const SVG = "http://www.w3.org/2000/svg";
function icon() {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
  for (const d of ["M12 15a4 4 0 0 0 4-4V6a4 4 0 0 0-8 0v5a4 4 0 0 0 4 4Z", "M5.5 11a6.5 6.5 0 0 0 13 0", "M12 17.5V21"]) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

addPage("recorder", async (box) => {
  const hero = el("div", "recorder"), mic = el("button", "mic"), words = el("textarea"), says = el("p", "note"), row = el("div", "row-inline"), leave = link("Back to pleico", "inbox");
  mic.type = "button"; mic.append(icon());
  words.setAttribute("aria-label", "What you said"); words.readOnly = true; words.rows = 1;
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
      draw("Sent. Say the next one whenever you like.");
      mic.focus();
    } catch (e) { draw(e.message, true); } finally { send.disabled = false; }
  }, "main");
  const again = button("Try again", () => m.retry()), anew = button("Start over", () => { m.clear(); words.value = ""; draw(); mic.focus(); });

  function draw(text = "", bad = false) {
    const { state, problem, waiting } = m, listens = state === "listening", busy = state === "transcribing";
    mic.classList.toggle("on", listens);
    mic.setAttribute("aria-label", listens ? "Stop" : words.value ? "Go on speaking" : "Speak");
    mic.setAttribute("aria-pressed", listens);
    if (!listens) mic.style.setProperty("--level", 0);
    words.hidden = !words.value; words.readOnly = listens || busy;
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
    if (m.state === "listening") return m.stop();
    mic.disabled = true;
    try {
      const { ready, why } = await speechSetup();
      if (!ready) { draw(why, true); says.append(" ", link("Set it up", "settings/speech")); return; }
      await m.start();
    } catch (e) { draw(e.message, true); } finally { mic.disabled = false; mic.focus(); }
  };
  words.oninput = () => draw();
  hero.append(mic, words, row, says);
  box.append(leave, hero);
  draw();
  mic.focus();
});

// Nothing else is on this page, not even the navigation.
const alone = () => document.body.classList.toggle("alone", location.hash.startsWith("#/recorder"));
addEventListener("hashchange", alone);
alone();
