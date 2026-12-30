// Dictating into a text box, and the settings for speech to text. What records is in speech.js.
import { api, button, el, go, keep, link, panel, section, sure } from "./core.js";
import { editForm } from "./settings.js";
import { microphone, speechSetup } from "./speech.js";

/**
 * A button that takes down what is said, and a line that says how it goes. The text goes in where the
 * cursor is, to be read and changed; nothing is sent by itself.
 */
export function dictation(textarea) {
  const status = el("div", "note dictation"), words = el("span"), meter = el("meter"), buttons = el("span");
  words.setAttribute("role", "status");
  // How loud it is changes all the time, which nobody wants read out.
  meter.setAttribute("aria-hidden", "true");
  status.append(meter, words, buttons);

  const mic = microphone({
    onText: (text) => {
      const at = textarea.selectionEnd, { value } = textarea;
      const before = at && !/\s/.test(value[at - 1]) ? " " : "", after = at < value.length && !/\s/.test(value[at]) ? " " : "";
      textarea.setRangeText(before + text + after, at, at, "end");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    },
    onLevel: (level) => {
      meter.value = level;
      // Nobody is listened to by a page that isn't shown.
      if (!b.isConnected && mic.state === "listening") mic.stop();
    },
    onState: () => draw(),
  });

  const again = button("Try again", () => mic.retry()), drop = sure(button("Drop the recording"), () => { mic.clear(); b.focus(); });
  function draw(problem = mic.problem, more = []) {
    const { state, waiting } = mic, listens = state === "listening";
    b.textContent = listens ? "Stop dictating" : "Dictate";
    meter.hidden = !listens;
    const kept = problem && waiting ? ` ${Math.ceil(waiting)} seconds of your words are kept until then.` : "";
    const say = problem ? problem + kept : { listening: "Listening", transcribing: "Transcribing" }[state] ?? "";
    // The same words again would be read out again.
    if (words.textContent !== say) words.textContent = say;
    words.className = problem ? "bad" : "";
    const offered = problem && waiting ? [again, drop] : more;
    // Not drawn anew each time, or the keyboard would lose its place.
    if (offered.some((o) => !o.isConnected) || buttons.childElementCount !== offered.length) buttons.replaceChildren(...offered);
  }

  const b = button("Dictate", async () => {
    if (mic.state === "listening") return mic.stop();
    b.disabled = true;
    try {
      const { ready, why } = await speechSetup();
      // A form that is left loses what is in it, so then it only says where to go.
      if (!ready) return textarea.value ? draw(why, [link("Set it up", "settings/speech")]) : go("settings/speech");
      await mic.start();
    } catch (e) { draw(e.message); } finally { b.disabled = false; if (b.isConnected) b.focus(); }
  });
  draw();
  return { button: b, status, mic };
}

// --- Settings ---

const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);
const ENGINES = { "": "None", whisper: "Whisper on the computer pleico runs on", server: "A server elsewhere: whisper-server, or OpenAI-compatible", deepseek: "DeepSeek" };

/** The engine that is looked at; undefined is the one in use. */
let wanted;

export const speech = panel(async (body) => {
  const now = await api("/speech"), s = section("Speech to text"), choose = el("select"), label = el("label", "", "Engine"), more = el("div");
  const send = async (form) => { await api("/speech", form); wanted = undefined; await speech.refresh(); }, save = (form) => speech.attempt(() => send(form));
  const act = (name, action) => speech.attempt(async () => { await api("/speech/model", { name, action }); await speech.refresh(); });
  choose.append(...Object.entries(ENGINES).map(([value, name]) => Object.assign(el("option", "", name), { value })));
  choose.value = wanted ?? now.engine;
  label.append(choose);
  const named = (b, name) => { b.setAttribute("aria-label", `${b.textContent} ${name}`); return b; };
  const key = (engine) => ({ key: "key", label: "API key", type: "password", hint: { stored: "One is stored. Empty: as it is; - forgets it", environment: "Taken from DEEPSEEK_API_KEY. One entered here is used instead", missing: engine === "server" ? "Empty: it needs none" : "None yet" }[now.keys[engine]] });

  function whisper() {
    const out = [el("p", "note", "The audio stays on this computer. Larger models make fewer mistakes and take longer. They come from huggingface.co/ggerganov/whisper.cpp.")];
    if (now.problem) return [...out, el("p", "bad", now.problem)];
    if (!now.program) out.push(el("p", "bad", "whisper-server is not installed. Install whisper.cpp (whisper-cpp in Nix and Homebrew) so that it is on pleico's PATH, and restart pleico. Or use a server elsewhere."));
    return [...out, ...now.models.map((m) => {
      const row = el("div", "item"), text = el("div"), used = now.engine === "whisper" && now.model === m.name;
      text.append(el("strong", "", m.name), el("div", "note", `${size(m.size)} · ${m.about}${used ? " · in use" : ""}`));
      if (m.state === "loading") {
        const bar = Object.assign(el("progress"), { max: m.size, value: Math.min(m.have, m.size) });
        bar.setAttribute("aria-label", `Download of ${m.name}`);
        text.append(bar, el("span", "note", ` ${size(m.have)} of ${size(m.size)}`));
      }
      if (m.state === "interrupted") text.append(el("div", "note", "The download was interrupted."));
      if (m.problem) text.append(el("div", "bad", m.problem));
      row.append(text);
      if (m.state === "ready") row.append(...(used ? [] : [named(button("Use", () => save({ engine: "whisper", model: m.name })), m.name)]), sure(named(button("Remove"), m.name), () => act(m.name, "remove")));
      else row.append(m.state === "loading" ? named(button("Cancel", () => act(m.name, "cancel")), m.name) : named(button("Download", () => act(m.name, "download")), m.name));
      return row;
    })];
  }

  const own = (engine) => ({ engine, url: now.url, model: now.engine === engine ? now.model : "", key: "" });
  const PARTS = {
    "": () => [el("p", "note", "With an engine, the text boxes for prompts can be dictated into. The microphone needs https, or localhost.")],
    whisper,
    server: () => [el("p", "note", "The audio is sent to this address."), editForm([
      { key: "url", label: "Address", required: true, hint: "Of a whisper-server, such as http://box.lan:8080, or whole, such as https://example.com/v1/audio/transcriptions" },
      { key: "model", label: "Model", hint: "Only for the second kind, such as whisper-1" }, key("server"),
    ], own("server"), send)],
    deepseek: () => [el("p", "note", `The audio is sent to DeepSeek, for $${now.deepseek.hour} an hour by its price list. So far: ${Math.round(now.deepseek.seconds / 60)} minutes, about $${now.deepseek.cost.toFixed(2)}.`), editForm([key("deepseek")], own("deepseek"), send)],
  };
  // Choosing one only shows what it needs; it is used once that is there.
  const draw = () => more.replaceChildren(...PARTS[choose.value]());
  choose.onchange = () => { wanted = choose.value; draw(); if (!choose.value) save({ engine: "" }); };
  s.append(label, more);
  if (now.engine && !now.ready) s.append(el("p", "bad", now.why));
  draw();
  // The keyboard stays where it was.
  const at = body.contains(document.activeElement) ? document.activeElement.getAttribute("aria-label") : null;
  body.replaceChildren(s);
  if (at) [...s.querySelectorAll("[aria-label]")].find((e) => e.getAttribute("aria-label") === at)?.focus();
  // As long as something is on its way.
  if (now.models.some((m) => m.state === "loading")) keep(s, 1000, async () => { if (choose.value === "whisper") await speech.refresh(); });
});
