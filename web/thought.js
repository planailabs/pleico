// A thought at any time: a small form at the bottom right of every page. What is said goes to the collector,
// with where one is in pleico. It makes no work; whoever wants that reflects on the idea later.
import { $, api, button, el, link } from "./core.js";
import { dictation } from "./dictate.js";

/** Where something was said, in words. `version` is the last write of the map that was shown. */
export function placeName(page, version) {
  let parts;
  try { parts = page.split("/").map(decodeURIComponent); } catch { return page; }
  const [name, project, tab, key] = parts;
  if (name !== "project" || tab !== "graph") return page;
  return [`the map of ${project}`, key && `entry ${key}`, version && `version ${version}`].filter(Boolean).join(", ");
}

const open = $("note-thought");
let form;

/** Made when it is first opened, so that until then no page has a second text field. */
function make() {
  const text = el("textarea"), says = el("p", "note"), box = el("input"), along = el("label", "along"), name = el("span"), send = el("button", "main", "Note it"), row = el("div", "row-inline"), { button: speak, status, mic } = dictation(text);
  let place = { page: "", version: 0 };
  form = el("form"); form.id = "thought";
  form.setAttribute("aria-label", "A thought");
  text.rows = 4; text.placeholder = "Anything that comes to mind"; text.setAttribute("aria-label", "A thought");
  says.setAttribute("role", "status");
  box.type = "checkbox"; box.checked = true;
  along.append(box, name);
  row.append(speak, send, button("Close", () => show(false)));
  form.append(text, status, along, row, says);

  // A thought belongs to where it began, and until then the form goes along.
  function locate() {
    if (text.value) return;
    place = { page: location.hash.replace(/^#\/?/, "") || "inbox", version: Number(document.querySelector("#page [data-version]")?.dataset.version ?? 0) };
    name.textContent = `Say that I was at ${placeName(place.page, place.version)}`;
  }
  // A map changes the address without the event, and brings its version later, so the focus counts as well.
  addEventListener("hashchange", locate);
  for (const kind of ["focus", "beforeinput"]) text.addEventListener(kind, locate);
  function show(on) {
    form.hidden = !on;
    open.setAttribute("aria-expanded", on);
    // Nobody is listened to by a form that isn't shown.
    if (!on) { if (mic.state === "listening") mic.stop(); return open.focus(); }
    says.replaceChildren();
    locate();
    text.focus();
  }
  form.show = show;
  form.onkeydown = (ev) => {
    if (ev.key === "Escape") show(false);
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); form.requestSubmit(); }
  };
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    if (send.disabled) return;
    send.disabled = true;
    says.className = "note"; says.replaceChildren();
    try {
      if (mic.state !== "idle") await mic.stop();
      // What isn't transcribed yet says so itself, and offers to try again.
      if (mic.state !== "idle" || mic.waiting || !text.value.trim()) return;
      text.readOnly = true;
      await api("/ideas/collect", { text: text.value, ...(box.checked ? place : {}) });
      text.value = ""; box.checked = true;
      says.replaceChildren("Noted. It is kept under ", link("Ideas", "ideas"), ".");
    } catch (e) { says.className = "bad"; says.textContent = `${e.message} It is not noted yet.`; } finally { send.disabled = text.readOnly = false; text.focus(); }
  };
  document.body.append(form);
}

open.onclick = () => { if (!form) make(); form.show(open.getAttribute("aria-expanded") !== "true"); };
