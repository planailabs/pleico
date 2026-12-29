// Chats: the list, the conversation, and sending.
import { $, api, button, dialog, el, fill } from "./core.js";
import { config, editItem, loadConfig } from "./settings.js";
import { projects } from "./projects.js";
import { openJobs } from "./jobs.js";
import { diffView, postDiff, showDiff } from "./diff.js";
import { listWorktrees } from "./worktrees.js";
import { designForm, openProposal, templateForm } from "./library.js";

let chats = [], chat = null, next = 0, running = false, live = null, generation = 0, cost = 0, task = {}, todo = [], used = 0;
const open = new Map(); // approval id -> its box

function pretty(input) {
  try {
    return Object.entries(JSON.parse(input)).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
  } catch { return input; }
}

function fold(title, body, bad) {
  const d = el("details");
  d.append(el("summary", bad ? "bad" : "", title), el("pre", "", body));
  return d;
}

function firstLine(input) {
  const line = pretty(input).split("\n")[0];
  return line.length > 110 ? line.slice(0, 110) + "…" : line;
}

/** Ends a question: what it asked stays, what one could click goes. */
function settle(id) { open.get(id)?.querySelector(".row-inline")?.remove(); open.delete(id); }

/** The buttons of a decision, [decision, label] each, and a field for why not. */
function choices(id, options) {
  const row = el("div", "row-inline"), why = el("input");
  why.setAttribute("aria-label", "Reason, if you say no"); why.placeholder = "Reason, if you say no";
  row.append(...options.map(([decision, label]) => button(label, () => attempt(() => api(`/chats/${chat}/decisions`, { id, decision, reason: decision === "deny" ? why.value : "" })), decision === "allow" ? "main" : "")), why);
  return row;
}

function render(e) {
  switch (e.kind) {
    case "user": return e.by ? fold(`Message from ${sender(e.by)}`, e.text) : el("div", "user", e.text);
    case "question": {
      const box = el("div", "ask"), form = el("form", "row-inline"), input = el("input");
      box.append(el("p", "", e.text));
      const answer = (text) => attempt(() => api(`/chats/${chat}/answer`, { id: e.id, text }));
      input.setAttribute("aria-label", "Your answer"); input.placeholder = "Your answer";
      form.append(...JSON.parse(e.input || "[]").map((o) => button(o, () => answer(o))), input, el("button", "main", "Answer"));
      form.onsubmit = (ev) => { ev.preventDefault(); if (input.value.trim()) answer(input.value); };
      box.append(form);
      open.set(e.id, box);
      return box;
    }
    case "answer": {
      settle(e.id);
      return el("div", "note", `You answered: ${e.text}`);
    }
    case "assistant": {
      const box = el("div");
      if (e.text) box.append(el("div", "assistant", e.text));
      for (const c of e.calls ?? []) box.append(fold(`${c.name} ${firstLine(c.input)}`, pretty(c.input)));
      return box.childNodes.length ? box : null;
    }
    case "tool_result": {
      // Whoever asked during this call has gone, also if the turn was stopped before an answer.
      for (const id of [...open.keys()]) settle(id);
      return fold(`${e.error ? "Failed" : "Result"}: ${e.name}`, e.text ?? "", e.error);
    }
    case "approval_request": {
      const box = el("div", "ask");
      box.append(el("p", "", `Allow ${e.name}?`), el("p", "note", e.text ?? ""), el("pre", "", pretty(e.input ?? "")));
      // Throwing work away takes an answer each time.
      box.append(choices(e.id, [["allow", "Allow"], ["deny", "Deny"], ...(current()?.project && e.name !== "worktree_drop" ? [["always", "Always allow this"]] : [])]));
      open.set(e.id, box);
      return box;
    }
    case "merge_request": {
      const box = el("div", "ask");
      box.append(el("p", "", `Merge ${e.name}?`), el("p", "message", e.text), diffView(e.input ?? ""), choices(e.id, [["allow", "Merge"], ["deny", "Send back"]]));
      open.set(e.id, box);
      return box;
    }
    case "approval": {
      settle(e.id);
      return el("div", e.error ? "note bad" : "note", e.text);
    }
    case "compact": return fold("Conversation compacted. The model now sees this summary and the most recent messages.", e.text);
    case "context": return fold(e.text ? `Read: ${e.name}` : `No longer applies: ${e.name}`, e.text ?? "");
    case "profile": case "notice": return el("div", "note", e.text);
    case "error": {
      const box = el("div", "bad", e.text + " ");
      const b = el("button", "", "Try again");
      b.onclick = () => attempt(() => api(`/chats/${chat}/retry`, {}));
      box.append(b);
      return box;
    }
  }
  return null;
}

function show(message) { $("log").append(el("div", "bad", message)); $("log").scrollTop = $("log").scrollHeight; }
async function attempt(f) { try { return await f(); } catch (e) { show(e.message); } }

async function poll(mine) {
  while (mine === generation && chat) {
    try {
      const r = await api(`/chats/${chat}/events/${next}`);
      if (mine !== generation) return;
      const log = $("log"), atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      live?.remove(); live = null;
      for (const e of r.events) {
        const node = render(e);
        if (e.kind === "todo") todo = JSON.parse(e.input);
        if (e.kind === "assistant") used += e.tokens ?? 0;
        cost += e.cost ?? 0;
        if (node) log.append(node);
        if (e.kind === "assistant" && e.tokens) $("context").textContent = `${Math.round(e.tokens / 1000)}k of ${Math.round(windowOf() / 1000)}k tokens`;
        if (e.kind === "compact") $("context").textContent = "just compacted";
      }
      next = r.next;
      if (cost) $("cost").textContent = `$${cost < 1 ? cost.toFixed(4) : cost.toFixed(2)}`;
      if (r.events.some((e) => e.kind === "profile")) loadChats();
      task = r.task;
      drawTask();
      if (r.live) { live = el("div", "assistant", r.live); live.setAttribute("aria-live", "off"); log.append(live); }
      else if (r.running && !open.size) { live = el("div", "note", "Working…"); log.append(live); }
      if (!r.running) for (const id of [...open.keys()]) settle(id);
      if (atEnd && (r.events.length || live)) log.scrollTop = log.scrollHeight;
      running = r.running;
      if (Date.now() - listed > (running ? 3000 : 6000) || task.state !== current()?.state) { listed = Date.now(); await loadChats(); }
      $("go").disabled = $("text").disabled = task.state === "cancelled";
      $("compact").disabled = running || task.state === "cancelled";
      document.title = "pleico";
    } catch { document.title = "pleico (reconnecting)"; } // The server restarts during a deploy.
    await new Promise((r) => setTimeout(r, running ? 300 : 1200));
  }
}

export function select(id) {
  chat = id; next = 0; running = false; live = null; cost = 0; todo = []; used = 0; task = {}; drawTask(); open.clear();
  $("log").replaceChildren(); $("context").textContent = $("cost").textContent = "";
  location.hash = id;
  drawChats();
  poll(++generation);
}

const current = () => chats.find((c) => c.id === chat);
const profileOf = (c) => c?.profile || config.kinds.find((k) => k.name === c?.kind)?.profile || projects.find((p) => p.id === c?.project)?.profile || config.default_profile;
const windowOf = () => config.profiles.find((p) => p.name === profileOf(current()))?.context_window ?? 1000000;

function drawChats() {
  const c = current();
  $("where").textContent = c ? c.workspace + (c.kind ? ` · ${c.kind}` : "") : "No chat selected";
  $("profile").hidden = !c;
  if (c && document.activeElement !== $("profile")) fill($("profile"), config.profiles.map((p) => p.name), profileOf(c));
  const draw = (c) => {
    const b = el("button", c.parent ? "chat sub" : "chat", c.title);
    if (WORDS[c.state]) b.prepend(el("span", "state", { running: "● ", waiting: "? ", failed: "! " }[c.state] ?? "‖ "));
    if (WORDS[c.state]) b.append(el("span", "note", ` ${WORDS[c.state]}`));
    b.title = c.workspace;
    b.setAttribute("aria-current", c.id === chat);
    b.onclick = () => select(c.id);
    return b;
  };
  // Subtasks right under their parent.
  const nested = (list) => {
    const ids = new Set(list.map((c) => c.id)), below = (id) => list.filter((c) => c.parent === id).reverse().flatMap((c) => [c, ...below(c.id)]);
    return list.filter((c) => !ids.has(c.parent)).flatMap((c) => [c, ...below(c.id)]).map(draw);
  };
  const known = projects.filter((p) => chats.some((c) => c.project === p.id));
  const loose = chats.filter((c) => !known.some((p) => p.id === c.project));
  $("chats").replaceChildren(...known.flatMap((p) => [el("h2", "", p.name), ...nested(chats.filter((c) => c.project === p.id))]), ...(known.length && loose.length ? [el("h2", "", "Other folders")] : []), ...nested(loose));
}

const sender = (by) => (by.startsWith("task:") ? `task ${chats.find((c) => c.id === by.slice(5))?.title ?? by.slice(5)}` : by);
const WORDS = { new: "", done: "", running: "working", waiting: "waiting for you", queued: "in the queue", paused: "paused", stopped: "stopped", failed: "failed", cancelled: "cancelled" };

/** The part of the page about the task as a whole: its buttons, todo list and unread messages. */
let drawn = "", listed = 0;
function drawTask() {
  const now = JSON.stringify([chat, task, todo, cost, used]);
  if (now === drawn) return;
  drawn = now;
  const act = (label, path, body = {}) => button(label, () => attempt(async () => { const r = await api(`/chats/${chat}/${path}`, body); await loadChats(); if (r.id) select(r.id); }));
  const busy = ["running", "waiting"].includes(task.state), actions = [];
  if (busy) actions.push(act("Stop", "stop"), act("Pause", "pause"));
  if (task.state === "queued") actions.push(act("Start now", "retry"));
  if (["paused", "stopped", "failed"].includes(task.state)) actions.push(act("Resume", "retry"));
  if (task.state && task.state !== "cancelled" && task.state !== "new") actions.push(act("Cancel", "cancel"));
  if (["done", "failed", "cancelled", "paused", "stopped"].includes(task.state)) actions.push(act("Clone", "clone"));
  if (task.branch) actions.push(button("Changes", () => showChanges(busy)));
  $("branch").textContent = task.branch ? `on ${task.branch}, for ${task.base}` : "";
  if (current()?.origin === "design" && task.state === "done") actions.push(button("Proposal", () => attempt(() => openProposal(chat)), "main"));
  if (task.state) actions.push(button("Jobs", () => openJobs(chat)), button("Budget", editBudget), button("Rename", rename));
  $("task-actions").replaceChildren(...actions);
  const pinned = [];
  if (task.parent) { const c = chats.find((x) => x.id === task.parent); pinned.push(button(`Subtask of ${c?.title ?? task.parent}`, () => select(task.parent))); }
  if (WORDS[task.state] && !busy) pinned.push(el("div", "note", `This task is ${WORDS[task.state]}${task.why ? `: ${task.why}` : ""}.`));
  const b = task.budget;
  if (b && (b.tokens || b.cost || b.minutes)) pinned.push(el("div", "note", "Budget: " + [b.tokens && `${used} of ${b.tokens} tokens`, b.cost && `$${cost.toFixed(2)} of $${b.cost}`, b.minutes && `${task.started ? Math.floor((Date.now() - task.started) / 60000) : 0} of ${b.minutes} minutes`].filter(Boolean).join(", ")));
  if (todo.some((t) => t.status === "pending" || t.status === "in_progress")) {
    const list = el("ul", "todo");
    list.setAttribute("aria-label", "Todo list");
    list.append(...todo.map((t) => el("li", t.status, `${{ done: "✓", in_progress: "▸", cancelled: "–", pending: "○" }[t.status]} ${t.text}`)));
    pinned.push(list);
  }
  for (const m of task.messages ?? []) {
    const box = el("div", "from", `${m.from ? `From ${sender(m.from)}` : "Not read yet"}: ${m.text}`);
    if (!m.from) box.append(" ", act("Take back", "unsend", { id: m.id }));
    pinned.push(box);
  }
  $("pinned").replaceChildren(...pinned);
}

function showChanges(busy) {
  const id = chat;
  showDiff(`${task.branch}, compared with ${task.base}`, postDiff(`/chats/${id}/diff`), busy ? undefined : {
    warning: `This deletes the branch ${task.branch} and everything in its worktree. Work that isn't in ${task.base} is lost.`,
    run: () => api(`/chats/${id}/discard`, {}),
  });
}

function editBudget() {
  const b = task.budget;
  editItem("Budget of this task", [
    { key: "tokens", label: "Tokens, read and written", type: "number", hint: "0: no limit" },
    { key: "cost", label: "Cost in $", type: "price", hint: "0: no limit" },
    { key: "minutes", label: "Minutes since it started", type: "number", hint: "0: no limit" },
  ], b, async (out) => { await api(`/chats/${chat}/budget`, out); if (task.state === "paused") await api(`/chats/${chat}/retry`, {}); });
}

function rename() {
  editItem("Rename", [{ key: "text", label: "Title", required: true }], { text: task.title }, async (out) => { await api(`/chats/${chat}/title`, out); await loadChats(); });
}

async function loadChats() { chats = await api("/chats"); drawChats(); }

export function redraw() { drawChats(); }

export async function openChat(id) { await loadChats(); select(id); }

// The templates of the chosen project, and what reads the chosen one's form.
let templates = [], filled = () => ({});

const newDialog = dialog("new-dialog", async (form) => {
  const { id } = await api("/chats", { ...filled(), workspace: form.workspace.value, profile: form.profile.value, kind: form.kind.value, project: form.project.value, worktree: form.worktree.value, locks: form.locks.value.split(",").map((l) => l.trim()).filter(Boolean), budget: { tokens: Number(form.tokens.value), cost: Number(form.cost.value), minutes: Number(form.minutes.value) } });
  form.reset();
  await loadChats();
  select(id);
  $("text").disabled = false;
  $("text").focus();
});
/** Opens the dialog for a new chat; `wanted` may name a project and a template to start from. */
export function openNew(wanted = {}) {
  const form = newDialog.querySelector("form");
  fill(form.project, [["", "None, just a folder"], ...projects.map((p) => [p.id, p.name])], wanted.project ?? current()?.project ?? "");
  const defaultProfile = () => config.kinds.find((k) => k.name === form.kind.value)?.profile || projects.find((p) => p.id === form.project.value)?.profile || config.default_profile;
  fill(form.kind, [["", "Any work"], ...config.kinds.map((k) => [k.name, k.description ? `${k.name}: ${k.description}` : k.name])]);
  fill(form.profile, [["", `Default (${config.default_profile})`], ...config.profiles.map((p) => p.name)]);
  form.kind.onchange = () => {
    form.profile.options[0].textContent = `Default (${defaultProfile()})`;
    $("folder-field").hidden = !!form.project.value;
  };
  const offerWorktrees = async () => {
    const id = form.project.value;
    fill(form.worktree, [["", "None, the project's folder"]]);
    $("worktree-field").hidden = true;
    const list = id ? await listWorktrees(id) : [];
    if (id !== form.project.value || !list.length) return;
    fill(form.worktree, [["", "None, the project's folder"], ...list.map((w) => [w.name, `${w.name} (${w.branch})${w.exclusive ? ", one task at a time" : ""}`])]);
    $("worktree-field").hidden = false;
  };
  const alert = newDialog.querySelector("[role=alert]");
  const worktrees = () => offerWorktrees().catch((e) => { alert.textContent = e.message; });
  const choose = () => {
    const t = templates[form.template.value];
    filled = templateForm($("template-fields"), t);
    // One that is for another project means that project.
    if (t?.project && t.project !== form.project.value) { form.project.value = t.project; form.kind.onchange(); worktrees(); }
  };
  const load = async (name) => {
    const project = form.project.value;
    alert.textContent = "";
    templates = [];
    fill(form.template, [["", "Nothing"]]);
    choose();
    try {
      const found = await api("/templates", { id: project });
      if (project !== form.project.value) return;
      templates = found;
      fill(form.template, [["", "Nothing"], ...templates.map((t, i) => [String(i), `${t.name}${t.project && t.project !== project ? ` (${t.project})` : ""}: ${t.problem ? "broken" : t.description}`])]);
      const at = templates.findIndex((t) => t.name === name);
      if (at >= 0) form.template.value = String(at);
      choose();
    } catch (e) { alert.textContent = e.message; }
  };
  form.template.onchange = choose;
  form.project.onchange = () => { form.kind.onchange(); load(); worktrees(); };
  $("new-design").onclick = () => designForm({ project: form.project.value, workspace: form.workspace.value });
  form.kind.onchange();
  load(wanted.template);
  worktrees();
  newDialog.showModal();
}
$("new").onclick = () => openNew();
$("profile").onchange = () => attempt(async () => { await api(`/chats/${chat}/profile`, { profile: $("profile").value }); await loadChats(); });

$("compact").onclick = () => attempt(() => api(`/chats/${chat}/compact`, {}));
$("send").onsubmit = async (ev) => {
  ev.preventDefault();
  const text = $("text").value;
  if (!text.trim() || $("go").disabled) return;
  $("go").disabled = true;
  if (await attempt(() => api(`/chats/${chat}/messages`, { text }))) { $("text").value = ""; $("log").scrollTop = $("log").scrollHeight; loadChats(); }
  $("go").disabled = false;
};
$("text").onkeydown = (ev) => { if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $("send").requestSubmit(); } };

// A link to a task, from a notification or typed in, while the page is open.
addEventListener("hashchange", () => attempt(async () => {
  const wanted = location.hash.slice(1);
  if (wanted === chat) return;
  await loadChats();
  if (chats.some((c) => c.id === wanted)) select(wanted);
}));

export async function start(loadMore) {
  await attempt(async () => {
    await loadConfig();
    await loadMore();
    await loadChats();
    const wanted = location.hash.slice(1);
    if (chats.some((c) => c.id === wanted)) select(wanted); else if (chats.length) select(chats[0].id);
  });
  document.body.dataset.ready = "1";
}
