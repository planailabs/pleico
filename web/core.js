// Small helpers every part of the page uses.
export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  let res = await fetch("/api" + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", "x-pleico": "1" }, body: JSON.stringify(body) });
  if (res.status === 401) location.reload(); // The session is over; the server sends the login page.
  let data = await res.json();
  // Another machine does it, and the server doesn't wait for that. Whoever called this can.
  for (let ms = 50; res.status === 202 && data.call; ms = Math.min(ms * 2, 1000)) {
    if (!data.here) throw new Error(data.away);
    await sleep(ms);
    res = await fetch(`/api/machines/calls/${data.call}`);
    data = await res.json();
  }
  // It isn't done yet, and whoever asks for the same again gets it once it is.
  if (res.status === 202 && data.again) { await sleep(150); return api(path, body); }
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A button that isn't a form's submit button. */
export function button(label, onclick, cls = "") {
  const b = el("button", cls, label);
  b.type = "button";
  b.onclick = onclick;
  return b;
}

/** Whether a question of `sure` is open in there. Then nothing may be drawn anew, or it would be gone. */
export const isAsking = (box) => !!box.querySelector("[data-sure]");

/**
 * Has a button for what can't be undone ask first: the first press asks on the button itself, the second
 * does it, and after 5 seconds it is as before. `question` may be a function; an empty one means that
 * there is nothing to ask. Returns the button.
 */
export function sure(b, f, question = `${b.textContent} for good?`) {
  let back = null;
  // A key that is held down, and the second half of a double click, are no second thought.
  b.addEventListener("keydown", (ev) => { if (ev.repeat) ev.preventDefault(); });
  b.onclick = (ev) => {
    if (ev.detail > 1) return;
    const asks = back ? "" : typeof question === "function" ? question() : question;
    if (!asks) { back?.(); return f(ev); }
    const label = b.textContent, name = b.getAttribute("aria-label"), said = el("span", "unseen");
    b.dataset.sure = "1"; b.textContent = asks;
    if (name) b.setAttribute("aria-label", name.startsWith(label) ? asks + name.slice(label.length) : `${asks} ${name}`);
    // Beside the button, because what is outside an open dialog isn't read out.
    said.setAttribute("role", "alert");
    said.textContent = `Press again within 5 seconds: ${name ?? label}`;
    b.after(said);
    const timer = setTimeout(() => back(), 5000);
    back = () => { clearTimeout(timer); back = null; delete b.dataset.sure; b.textContent = label; if (name) b.setAttribute("aria-label", name); said.remove(); };
  };
  return b;
}

/** Fills a select; `items` are names or [value, label] pairs. Keeps `value` even if it is unknown. */
export function fill(select, items, value = "") {
  const pairs = items.map((i) => (Array.isArray(i) ? i : [i, i]));
  if (!pairs.some(([v]) => v === value)) pairs.push([value, `${value} (gone)`]);
  select.replaceChildren(...pairs.map(([v, label]) => { const o = el("option", "", label); o.value = v; return o; }));
  select.value = value;
}

/** A dialog whose form is sent to `submit`; it closes unless that fails, and shows why. */
export function dialog(id, submit) {
  const d = $(id), form = d.querySelector("form"), alert = d.querySelector("[role=alert]");
  form.onsubmit = async (ev) => {
    if (ev.submitter?.value === "cancel") return;
    ev.preventDefault();
    alert.textContent = "";
    try { await submit(form); d.close(); } catch (e) { alert.textContent = e.message; }
  };
  return d;
}

/** The input of a call as lines, maybe `without` one of its fields. */
export function pretty(input, without) {
  try {
    return Object.entries(JSON.parse(input)).filter(([k]) => k !== without && k !== "_title").map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
  } catch { return input; }
}

/** Reads a JSON object that somebody typed; nothing is `null`. Says what is wrong with anything else. */
export function readObject(text, what) {
  if (!text.trim()) return null;
  let v;
  try { v = JSON.parse(text); } catch (e) { throw new Error(`${what} isn't JSON: ${e.message}`); }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} has to be a JSON object, such as {"repo": "owner/name"}`);
  return v;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function link(label, path, cls) {
  const a = el("a", cls, label);
  a.href = `#/${path}`;
  return a;
}

// --- Pages: `#/name/argument/...`, each drawn into #page ---

const pages = {};
/** `draw(box, ...args)` fills a page. What it leaves running has to stop once `box` is no longer shown. */
export const addPage = (name, draw) => { pages[name] = draw; };
export function go(path) { if (location.hash === `#/${path}`) showPage(); else location.hash = `/${path}`; }

/** Where a page belongs in the navigation. */
const UNDER = { project: "projects", task: "projects", proposal: "projects" };

let arrived = null;
/** Goes there, and calls `then` once that page is drawn. */
export function goThen(path, then) { arrived = then; go(path); }

export async function showPage() {
  const then = arrived;
  arrived = null;
  const hash = location.hash.slice(1);
  // What links looked like before there were pages.
  if (/^c\d/.test(hash)) return location.replace(`#/task/${hash}`);
  const [name = "inbox", ...args] = hash.split("/").filter(Boolean).map(decodeURIComponent);
  const box = el("div", "page");
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  $("page").replaceChildren(box);
  for (const a of $("nav").querySelectorAll("a")) {
    const here = a.hash === `#/${UNDER[name] ?? name}`;
    if (here) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  scrollTo(0, 0);
  try {
    if (pages[name]) await pages[name](box, ...args); else box.append(el("p", "note", "There is no such page."), link("To the inbox", "inbox"));
  } catch (e) { box.append(el("p", "bad", e.message)); }
  if (box.isConnected) then?.(box);
}

/** Calls `f` again and again while `box` is on the page, but not while it asks for a second thought. The server restarts during a deploy, so failures don't count. */
export async function keep(box, ms, f) {
  for (;;) {
    await sleep(ms);
    if (!box.isConnected) return;
    if (!document.hidden && !isAsking(box)) try { await f(); } catch { /* the next time, then */ }
  }
}

/**
 * A part of a page that draws itself: `draw(body, project)`. `show(into, project)` puts it on a page.
 * It shows its errors, and is only ever in one place.
 */
export function panel(draw) {
  const box = el("div", "panel"), alert = el("p", "bad");
  alert.setAttribute("role", "alert");
  const p = {
    box, body: el("div"), project: undefined,
    attempt: async (f) => { alert.textContent = ""; try { return await f(); } catch (e) { alert.textContent = e.message; } },
    refresh: () => { const { body, project } = p; return p.attempt(() => draw(body, project)); },
    show: (into, project) => {
      // A body of its own each time: what an earlier drawing still brings must not land in this one.
      p.body = el("div"); p.project = project;
      box.replaceChildren(p.body, alert);
      into.append(box);
      return p.refresh();
    },
  };
  return p;
}

const nameIn = (e) => e.getAttribute("aria-label") ?? e.getAttribute("href") ?? e.closest("[data-id]")?.dataset.id ?? e.textContent;
/** Puts `nodes` into `box` instead of what is there, and gives the focus to what had it before, by its name. */
export function redraw(box, ...nodes) {
  const at = document.activeElement, had = box.contains(at) && at !== box, alike = () => [...box.querySelectorAll(at.tagName)].filter((e) => nameIn(e) === name);
  const name = had && nameIn(at), nth = had ? alike().indexOf(at) : 0;
  box.replaceChildren(...nodes);
  if (had) alike().at(nth)?.focus();
}

/** Whether somebody types, chooses or marks something in there, which drawing anew would take away. */
export const isBusy = (box) => { const at = document.activeElement, marked = getSelection(); return (box.contains(at) && at.matches("textarea, select, input:not([type=checkbox])")) || (!marked.isCollapsed && box.contains(marked.anchorNode)); };

/**
 * A panel that follows what happens. `draw(data, project)` makes a node of what `load(project)` brings, again
 * only when that is new, and not while somebody types in it, is asked something, or has a dialog open.
 * `clock`: how many ms may pass until ages on it are written anew; 0 if it has none.
 */
export function following(load, draw, ms = 1000, clock = 5000) {
  let running = null, shown = "";
  const p = panel(async (body, project) => {
    if (running !== body) {
      running = body;
      keep(body, ms, async () => { if (!document.querySelector("dialog[open]") && !isBusy(body)) await update(body, project, false); });
    }
    await update(body, project, true);
  });
  async function update(body, project, forced) {
    const data = await load(project);
    const now = JSON.stringify([data, clock && Math.floor(Date.now() / clock)]);
    // While it loaded, somebody may have begun something. A question stays also if an earlier action wanted
    // this; what is new is drawn once it is over.
    if (isAsking(body) || (!forced && (now === shown || isBusy(body)))) return;
    shown = now;
    redraw(body, draw(data, project));
  }
  return p;
}

export function section(title, ...buttons) {
  const s = el("section"), head = el("header");
  head.append(el("h2", "", title), ...buttons);
  s.append(head);
  return s;
}

/** Tabs that are links: [path, label] each. */
export function tabs(label, items, current) {
  const nav = el("nav", "tabs");
  nav.setAttribute("aria-label", label);
  nav.append(...items.map(([path, name]) => { const a = link(name, path); if (path === current) a.setAttribute("aria-current", "page"); return a; }));
  return nav;
}
