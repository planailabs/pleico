// "Go to": Ctrl and K finds whatever has a name, and runs a few commands. A > at the beginning leaves only those.
import { $, api, el, go, goThen } from "./core.js";
import { projects, loadProjects, TABS } from "./projects.js";
import { isActive, loadTasks, nameOf, tasks, WORDS } from "./tasks.js";
import { tabsOf } from "./task.js";

const SHOWN = 60;
// What the tab of an entry is about, for one of them.
const KINDS = { services: "service", triggers: "trigger", cron: "cron entry", sync: "sync", worktrees: "worktree", templates: "template", secrets: "secret", mcp: "MCP server", machines: "machine", "state-machines": "state machine", graph: "in the map", ideas: "idea", components: "component", memory: "memory", skills: "skill", rules: "rule" };
// Where those are that belong to no project.
const ALONE = { mcp: "mcp", "state-machines": "state-machines", ideas: "ideas/all", components: "ideas/all" };
const MORE = { models: "providers keys profiles", access: "password tokens sessions", notifications: "channels" };
/** Buttons of a task that may be pressed from here: nothing that is lost, and nothing that asks for more. */
const SAFE = ["Stop", "Pause", "Pause after this turn", "Don't pause after this turn", "Start now", "Go on without a message", "Resume"];

let dialog, text, list, said, settings = [], places = [], files = [], found = [], at = 0, moved = false, loading = null, filesAt = 0;

/** `group` says which come first where all else is equal; `usual`: whether it is there before anything is typed. */
const item = (group, label, note, path, more = {}) => ({ group, label, note, path, words: `${note} ${more.also ?? ""}`.toLowerCase(), usual: true, ...more });

function commands() {
  const out = [item(0, "Note a thought", "command", "", { run: () => { const b = $("note-thought"); if (b.getAttribute("aria-expanded") === "true") document.querySelector("#thought textarea").focus(); else b.click(); } })];
  const view = $("view-as"), press = (label, find) => { if (find()) out.push(item(0, label, "command", "", { run: () => find()?.click() })); };
  if (!view) return out;
  for (const label of SAFE) press(label, () => [...document.querySelectorAll("#task-actions button")].find((b) => b.textContent === label && !b.disabled));
  press("Compact", () => document.querySelector("#compact:not(:disabled)"));
  for (const o of view.options) if (!o.selected) out.push(item(0, `Show as: ${o.text}`, "command", "", { run: () => { view.value = o.value; view.dispatchEvent(new Event("change")); } }));
  return out;
}

/** The project and the task that one is at. */
function here() {
  const [name, id] = location.hash.slice(2).split("/");
  return name === "project" ? { project: id } : name === "task" ? { task: id, project: tasks.find((t) => t.id === id)?.project } : {};
}

function entry(p) {
  const kind = KINDS[p.tab], mine = p.project && projects.find((x) => x.id === p.project);
  // A template may be of a project that is gone.
  if (p.project && !mine) return [];
  const tab = p.tab === "rules" ? "skills" : p.tab;
  const path = mine ? `project/${p.project}/${tab}${p.key && `/${encodeURIComponent(p.key)}`}` : ALONE[tab] ?? `settings/${tab}`;
  return [item(6, p.name, `${kind}${mine ? ` · ${mine.name}` : ""}`, path, { also: `${tab} ${p.about}`, project: p.project, usual: false, find: !p.key })];
}

function everything() {
  const now = here();
  return [
    ...commands(),
    ...(now.task ? tabsOf().map(([tab, label]) => item(1, `This task › ${label}`, "", `task/${now.task}/${tab}`)) : []),
    ...projects.flatMap((p) => [
      item(4, p.name, "project", `project/${p.id}`, { also: `${p.id} ${p.folder}`, project: p.id }),
      ...Object.entries(TABS).map(([tab, [label]]) => item(2, `${p.name} › ${label}`, "", `project/${p.id}/${tab}`, { also: p.id, project: p.id, usual: p.id === now.project })),
    ]),
    ...tasks.map((t) => item(3, t.title, [WORDS[t.state] ?? t.state, t.project && nameOf(t.project)].filter(Boolean).join(" · "), `task/${t.id}`, { also: "task", project: t.project, usual: isActive(t) })),
    ...[...document.querySelectorAll("#nav nav a")].map((a) => item(5, a.firstChild.textContent, "page", a.hash.slice(2))),
    ...settings.map((s) => item(5, `Settings › ${s[0].toUpperCase()}${s.slice(1)}`, "", `settings/${s}`, { also: MORE[s], usual: false })),
    ...[...places, ...files].flatMap(entry),
  ].map((x) => ({ ...x, far: now.project && x.project === now.project ? 0 : 1 }));
}

/** How well a name fits, the less the better; null if it doesn't. Every word has to be somewhere. */
export function fit(label, words, wanted) {
  const name = label.toLowerCase();
  let sum = name === wanted.join(" ") ? -1 : 0;
  for (const w of wanted) {
    const i = name.indexOf(w);
    if (i === 0) continue;
    if (i > 0) sum += name.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(w)) ? 1 : 2;
    else if (words.includes(w)) sum += 3;
    else return null;
  }
  return sum;
}

function draw() {
  const only = text.value.trimStart().startsWith(">"), typed = text.value.trim().replace(/^>\s*/, ""), wanted = typed.toLowerCase().split(/\s+/).filter(Boolean), kept = moved && found[at];
  const all = (only ? commands() : everything()).flatMap((x) => {
    if (!wanted.length) return x.usual ? [{ ...x, sum: 0 }] : [];
    const sum = fit(x.label, x.words, wanted);
    return sum === null ? [] : [{ ...x, sum }];
  });
  // Without words the groups go one after the other; with them, what fits best is first.
  all.sort((a, b) => a.sum - b.sum || (wanted.length ? a.far - b.far : 0) || a.group - b.group);
  found = all.slice(0, SHOWN);
  if (typed && !only) found.push(item(9, `Search all conversations for “${typed}”`, "", `search/${encodeURIComponent(typed)}`));
  // What comes in later must not move what somebody has chosen.
  at = Math.max(0, kept ? found.findIndex((x) => x.path === kept.path && x.label === kept.label) : 0);
  list.replaceChildren(...found.map((x, i) => {
    const o = el("li");
    o.id = `go-${i}`;
    o.setAttribute("role", "option");
    o.append(el("span", "", x.label), el("span", "note", x.note));
    o.onclick = () => take(x);
    return o;
  }));
  said.textContent = all.length > SHOWN ? `${all.length - SHOWN} more. Type more to narrow it down.` : only && !all.length ? "No such command here." : "";
  mark();
}

function mark() {
  [...list.children].forEach((o, i) => o.setAttribute("aria-selected", i === at));
  const o = list.children[at];
  if (!o) return text.removeAttribute("aria-activedescendant");
  text.setAttribute("aria-activedescendant", o.id);
  o.scrollIntoView({ block: "nearest" });
}

/** Brings the entry of this name on a page into view. If there is none, one is on its tab all the same. */
function point(box, name) {
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const e = walk.currentNode.parentElement;
    if (walk.currentNode.data.trim() !== name || e.closest("nav, option") || !e.checkVisibility()) continue;
    const whole = e.closest(".item, .goal, .card, tr") ?? e;
    whole.tabIndex = -1;
    whole.focus({ preventScroll: true });
    whole.scrollIntoView({ block: "center" });
    return;
  }
}

function take(x) {
  dialog.close();
  if (x.run) x.run(); else if (x.find) goThen(x.path, (box) => point(box, x.label)); else go(x.path);
}

/** What is there may have changed since the last time, but until that is known the old is shown. */
async function load() {
  const step = async (f) => { try { await f(); } catch (e) { return e.message; } if (dialog.open) draw(); };
  const problems = await Promise.all([
    step(loadTasks),
    step(async () => { places = await api("/places"); }),
    step(async () => {
      await loadProjects();
      // These are read from files, so not each time.
      if (Date.now() - filesAt < 60000) return;
      const from = here().project, ids = ["", ...projects.map((p) => p.id).sort((a, b) => (b === from) - (a === from))], seen = new Set();
      const all = (await Promise.all(ids.map((id) => api(`/places/${encodeURIComponent(id || "-")}`)))).flat();
      // The skills and rules that every project has count once. Their key is no part of an address.
      files = all.filter((p) => !p.key || (!seen.has(p.key) && seen.add(p.key))).map((p) => ({ ...p, key: "" }));
      filesAt = Date.now();
    }),
  ]);
  const bad = problems.find(Boolean);
  if (bad && dialog.open) said.textContent = `Not everything could be loaded: ${bad}`;
}

/** Made when it is first opened, so that until then no page has a second text field. */
function make() {
  dialog = el("dialog"); text = el("input"); list = el("ul", "suggest"); said = el("p", "note");
  dialog.id = "palette"; list.id = "palette-list";
  dialog.setAttribute("aria-label", "Go to");
  Object.assign(text, { type: "text", placeholder: "Go to a project, its tabs, a task…  > for commands", autocomplete: "off", spellcheck: false });
  for (const [k, v] of Object.entries({ role: "combobox", "aria-label": "Go to", "aria-expanded": "true", "aria-autocomplete": "list", "aria-controls": list.id })) text.setAttribute(k, v);
  list.setAttribute("role", "listbox"); list.setAttribute("aria-label", "What fits");
  said.setAttribute("role", "status");
  text.oninput = () => { moved = false; draw(); };
  text.onkeydown = async (ev) => {
    if (ev.isComposing || ev.altKey || ev.ctrlKey || ev.metaKey || !["ArrowDown", "ArrowUp", "Enter"].includes(ev.key)) return;
    ev.preventDefault();
    if (ev.key === "Enter") {
      if (ev.repeat) return;
      const typed = text.value;
      // Somebody quicker than the server doesn't mean the search, which is the last resort.
      if (found[at]?.group === 9 && !moved) await loading;
      if (dialog.open && text.value === typed && found[at]) take(found[at]);
      return;
    }
    if (!found.length) return;
    moved = true;
    at = (at + (ev.key === "ArrowDown" ? 1 : found.length - 1)) % found.length;
    mark();
  };
  // Beside it, which is the dialog itself: what is in it covers all but the border.
  dialog.onclick = (ev) => {
    const r = dialog.getBoundingClientRect();
    if (ev.target === dialog && (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom)) dialog.close();
  };
  dialog.append(text, list, said);
  document.body.append(dialog);
}

function toggle() {
  if (dialog?.open) return dialog.close();
  // Going somewhere would close it, with what was typed there.
  if (document.querySelector("dialog[open]")) return;
  if (!dialog) make();
  text.value = ""; moved = false;
  dialog.showModal();
  draw();
  loading = load();
}

export function offerPalette(names) {
  settings = names;
  $("open-palette").onclick = toggle;
  // A terminal keeps the key from coming here while its shell has a use for it.
  addEventListener("keydown", (ev) => {
    if (ev.key.toLowerCase() !== "k" || !(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey || ev.isComposing || ev.defaultPrevented) return;
    ev.preventDefault();
    if (!ev.repeat) toggle();
  });
}
