// Tasks in lists: a row for each, and what their states are called.
import { api, el } from "./core.js";
import { projects } from "./projects.js";

export let tasks = [];
export async function loadTasks() { tasks = await api("/chats"); return tasks; }

const GLYPHS = { new: "·", queued: "◷", running: "▶", waiting: "?", paused: "‖", stopped: "■", done: "✓", failed: "✗", cancelled: "–" };
export const WORDS = { new: "new", done: "done", running: "working", waiting: "waiting for you", queued: "in the queue", paused: "paused", stopped: "stopped", failed: "failed", cancelled: "cancelled" };
/** A state is a sign with a name, never only a color. */
export function glyph(state) {
  const g = el("span", `glyph ${state}`, GLYPHS[state] ?? "·");
  g.title = WORDS[state] ?? state;
  g.setAttribute("role", "img");
  g.setAttribute("aria-label", g.title);
  return g;
}

export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
}
export const money = (x) => (x ? `$${x < 1 ? x.toFixed(4) : x.toFixed(2)}` : "");
export const count = (n) => (n < 1000 ? `${n}` : n < 1e6 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`);
export const nameOf = (project) => projects.find((p) => p.id === project)?.name ?? project;

export const isActive = (t) => ["running", "waiting", "queued", "paused"].includes(t.state);

export function taskRow(t, { depth = 0, project = false } = {}) {
  const a = el("a", "task-row");
  a.href = `#/task/${t.id}`;
  a.style.paddingLeft = `${8 + depth * 20}px`;
  const why = t.away ? `waits for ${t.machine}, which is away` : t.over ? `over its budget: ${t.over}` : t.state === "waiting" ? `waits for ${t.waiting}` : t.state === "queued" ? t.why : ["failed", "paused", "stopped"].includes(t.state) ? WORDS[t.state] : "";
  a.append(glyph(t.state), el("span", "title", t.title));
  if (project) a.append(el("span", "note", t.project ? nameOf(t.project) : t.workspace));
  if (t.machine) a.append(el("span", "note", `on ${t.machine}`));
  if (why) a.append(el("span", "why", why));
  a.append(el("span", "note used", [t.tokens && `${count(t.tokens)} tokens`, money(t.cost), ago(t.last)].filter(Boolean).join(" · ")));
  return a;
}

/** Subtasks right under their parent; one whose parent isn't listed stands by itself. */
export function treeRows(list, options) {
  const ids = new Set(list.map((t) => t.id)), below = (id, depth) => list.filter((t) => t.parent === id).reverse().flatMap((t) => [taskRow(t, { ...options, depth }), ...below(t.id, depth + 1)]);
  return list.filter((t) => !ids.has(t.parent)).flatMap((t) => [taskRow(t, options), ...below(t.id, 1)]);
}
