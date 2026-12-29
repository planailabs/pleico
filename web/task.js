// One task: what it waits for, how it stands, what one can do with it, and its conversation.
import { $, addPage, api, button, el, fill, go, keep, link, sleep, tabs } from "./core.js";
import { config, editItem } from "./settings.js";
import { showJobs } from "./jobs.js";
import { diffView } from "./diff.js";
import { markdown } from "./markdown.js";
import { projects } from "./projects.js";
import { ago, count, glyph, loadTasks, money, nameOf, tasks, treeRows, WORDS } from "./tasks.js";

// The task that is shown, or was shown last: its page is kept, so that a draft and the place in it are
// still there when one comes back.
let view = null, id = "", next = 0, running = false, live = null, generation = 0, cost = 0, task = {}, todo = [], used = 0, context = "", drawn = "", listed = 0, reports = [], cut = false, design = null, designAt = "";
const open = new Map(); // request id -> {box, slot}: asked on top, with a place in the log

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

function thoughts(text, open) {
  const d = el("details", "thoughts");
  d.open = open;
  d.append(el("summary", "", "Thinking"), markdown(text));
  return d;
}

/** Puts a question on top of the page; the node returned keeps its place in the conversation. */
function ask(request, box) {
  const slot = el("div");
  slot.hidden = true;
  open.set(request, { box, slot });
  part("asks").append(box);
  return slot;
}

/** Ends a question: what it asked moves to the conversation, what one could click goes. */
function settle(request) {
  const o = open.get(request);
  if (!o) return;
  o.box.querySelector(".row-inline")?.remove();
  o.slot.replaceWith(o.box);
  open.delete(request);
}

/** The buttons of a decision, [decision, label] each, and a field for why not. */
function choices(request, options) {
  const row = el("div", "row-inline"), why = el("input");
  why.setAttribute("aria-label", "Reason, if you say no"); why.placeholder = "Reason, if you say no";
  row.append(...options.map(([decision, label]) => button(label, () => attempt(() => api(`/chats/${id}/decisions`, { id: request, decision, reason: decision === "deny" ? why.value : "" })), decision === "allow" ? "main" : "")), why);
  return row;
}

function render(e) {
  // Whoever asked died with its turn, and asks again if need be. A question still stands.
  if (e.name === "revived") for (const [asked, { box }] of [...open]) if (!box.dataset.question) settle(asked);
  switch (e.kind) {
    case "user": return e.by ? fold(`Message from ${sender(e.by)}`, e.text) : el("div", "user", e.text);
    case "question": {
      const box = el("div", "ask"), form = el("form", "row-inline"), input = el("input");
      box.dataset.question = "yes";
      box.append(markdown(e.text));
      const answer = (text) => attempt(() => api(`/chats/${id}/answer`, { id: e.id, text }));
      input.setAttribute("aria-label", "Your answer"); input.placeholder = "Your answer";
      const more = current()?.origin === "design" ? [["You decide", "You decide."], ["Propose now", "Don't ask any more. Decide the rest yourself, and propose now."]] : [];
      form.append(...[...JSON.parse(e.input || "[]").map((o) => [o, o]), ...more].map(([label, text]) => button(label, () => answer(text))), input, el("button", "main", "Answer"));
      form.onsubmit = (ev) => { ev.preventDefault(); if (input.value.trim()) answer(input.value); };
      box.append(form);
      return ask(e.id, box);
    }
    case "answer": {
      settle(e.id);
      return el("div", "note", `You answered: ${e.text}`);
    }
    case "assistant": {
      const box = el("div");
      if (e.thinking) box.append(thoughts(e.thinking, false));
      if (e.text) box.append(markdown(e.text, "assistant"));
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
      box.append(choices(e.id, [["allow", "Allow"], ["deny", "Deny"], ...(task.project && e.name !== "worktree_drop" ? [["always", "Always allow this"]] : [])]));
      return ask(e.id, box);
    }
    case "merge_request": {
      const box = el("div", "ask");
      box.append(el("p", "", `Merge ${e.name}?`), markdown(e.text), diffView(e.input ?? ""), choices(e.id, [["allow", "Merge"], ["deny", "Send back"]]));
      return ask(e.id, box);
    }
    case "approval": {
      settle(e.id);
      return el("div", e.error ? "note bad" : "note", e.text);
    }
    case "compact": {
      const d = el("details");
      d.append(el("summary", "", "Conversation compacted. The model now sees this summary and the most recent messages."), markdown(e.text));
      return d;
    }
    case "context": return fold(e.text ? `Read: ${e.name}` : `No longer applies: ${e.name}`, e.text ?? "");
    case "profile": case "notice": return el("div", "note", e.text);
    case "error": {
      const box = el("div", "bad", e.text + " ");
      const b = el("button", "", "Try again");
      b.onclick = () => attempt(() => api(`/chats/${id}/retry`, {}));
      box.append(b);
      return box;
    }
  }
  return null;
}

const part = (name) => view.querySelector(`#${name}`);
async function attempt(f) { part("task-alert").textContent = ""; try { return await f(); } catch (e) { part("task-alert").textContent = e.message; } }

const current = () => tasks.find((t) => t.id === id);
const windowOf = () => config.profiles.find((p) => p.name === part("profile").value)?.context_window ?? 1000000;
const sender = (by) => (by.startsWith("task:") ? `task ${tasks.find((t) => t.id === by.slice(5))?.title ?? by.slice(5)}` : by);

async function poll(mine) {
  while (mine === generation && view.isConnected) {
    try {
      const r = await api(`/chats/${id}/events/${next}`);
      if (mine !== generation) return;
      const log = part("log");
      live?.remove(); live = null;
      task = { ...r.task, project: current()?.project };
      for (const e of r.events) {
        const node = render(e);
        if (e.kind === "todo") todo = JSON.parse(e.input);
        if (e.kind === "assistant") used += e.tokens ?? 0;
        // The last words of a turn are its report.
        if (e.kind === "user") cut = e.name === "cut";
        if (e.kind === "assistant" && e.text && !e.calls?.length) {
          // One that was cut off at the output limit goes on in the next.
          if (cut && reports.length) reports.push({ ...e, text: reports.pop().text + e.text }); else reports.push(e);
          cut = false;
        }
        cost += e.cost ?? 0;
        if (node) log.append(node);
        if (e.kind === "assistant" && e.tokens) context = `${Math.round(e.tokens / 1000)}k of ${Math.round(windowOf() / 1000)}k tokens in view`;
        if (e.kind === "compact") context = "just compacted";
      }
      next = r.next;
      if (r.live || r.thinking) {
        live = el("div");
        live.setAttribute("aria-live", "off");
        if (r.thinking) live.append(thoughts(r.thinking, !r.live));
        if (r.live) live.append(markdown(r.live, "assistant"));
        log.append(live);
      }
      else if (r.running && !open.size) { live = el("div", "note", "Working…"); log.append(live); }
      if (!r.running) for (const request of [...open.keys()]) settle(request);
      running = r.running;
      if (Date.now() - listed > (running ? 3000 : 6000) || task.state !== current()?.state || r.events.some((e) => e.kind === "profile")) { listed = Date.now(); await loadTasks(); }
      if (mine !== generation) return;
      draw();
      part("go").disabled = part("text").disabled = task.state === "cancelled";
      part("compact").disabled = running || task.state === "cancelled";
      document.title = `${task.title} · pleico`;
    } catch { document.title = "pleico (reconnecting)"; } // The server restarts during a deploy.
    await sleep(running ? 300 : 1200);
  }
}

/** Everything but the conversation. Draws only what changed, or it would take the focus away. */
function draw() {
  const t = current();
  const now = JSON.stringify([id, task, todo, cost, used, t, context, open.size, reports.length, tasks.filter((x) => x.parent === id), Math.floor(Date.now() / 60000)]);
  if (now === drawn || !t) return;
  drawn = now;
  const act = (label, path, body = {}) => button(label, () => attempt(async () => { const r = await api(`/chats/${id}/${path}`, body); if (r.id) go(`task/${r.id}`); else await loadTasks(); }));

  part("glyph").replaceChildren(glyph(task.state));
  part("title").textContent = task.title;
  Object.assign(part("project"), { textContent: t.project ? nameOf(t.project) : "", href: `#/project/${t.project}`, hidden: !t.project });
  part("facts").textContent = [WORDS[task.state] + (task.why ? `: ${task.why}` : "") + (task.pause_after ? ", and pauses after this turn" : ""), t.kind, used && `${count(used)} tokens used`, money(cost), context, `${ago(t.created)} old`, t.origin && `from ${t.origin}`].filter(Boolean).join(" · ");
  part("where").replaceChildren(`In ${task.workspace}${task.branch ? `, on ${task.branch}, for ${task.base}` : ""}`);
  if (task.parent) part("where").append(" · subtask of ", link(tasks.find((x) => x.id === task.parent)?.title ?? task.parent, `task/${task.parent}`));

  const busy = ["running", "waiting"].includes(task.state), over = budgetLines().some((b) => b.over), actions = [];
  if (busy) actions.push(act("Stop", "stop"), act("Pause", "pause"), task.pause_after ? act("Don't pause after this turn", "pause-after", { off: true }) : act("Pause after this turn", "pause-after"));
  if (task.state === "queued") actions.push(act("Start now", "retry"));
  if (["paused", "stopped", "failed"].includes(task.state)) actions.push(act("Resume", "retry"));
  if (task.state !== "cancelled" && task.state !== "new") actions.push(act("Cancel", "cancel"));
  if (["done", "failed", "cancelled", "paused", "stopped"].includes(task.state)) actions.push(act("Clone", "clone"));
  const designed = t.origin === "design" && task.state === "done" ? `${id} ${reports.length}` : "";
  if (designed && designAt !== designed) {
    // Whether its report has a proposal only the server can tell.
    designAt = designed; design = null;
    api(`/design/${id}`).then((r) => { if (designAt === designed) { design = r; drawn = ""; } }, () => { designAt = ""; });
  }
  if (designed && design?.found) actions.push(button("Proposal", () => go(`proposal/${id}`), "main"));
  if (t.origin === "sweeper") actions.push(button("What it closed and proposes", () => go("settings/sweeper"), "main"));
  actions.push(button("Budget", editBudget, over && task.state === "paused" ? "main" : ""), button("Rename", rename));
  part("task-actions").replaceChildren(...actions);
  if (document.activeElement !== part("profile")) {
    const kind = config.kinds.find((k) => k.name === t.kind)?.profile;
    fill(part("profile"), config.profiles.map((p) => p.name), t.profile || kind || projects.find((p) => p.id === t.project)?.profile || config.default_profile);
  }

  part("pinned").hidden = !open.size;
  part("pinned-title").textContent = open.size > 1 ? `${open.size} things wait for you` : "Waits for you";

  const unread = budgetLines().length ? [el("p", "note", `Budget: ${budgetLines().map((b) => b.text).join(", ")}`)] : [];
  for (const m of task.messages ?? []) {
    const box = el("div", "from", `${m.from ? `From ${sender(m.from)}` : "Not read yet"}: ${m.text}`);
    if (!m.from) box.append(" ", button("Edit", () => editItem("Edit the message", [{ key: "text", label: "Message", type: "textarea", rows: 8 }], { text: m.text }, (out) => api(`/chats/${id}/edit-message`, { id: m.id, text: out.text }))), " ", act("Take back", "unsend", { id: m.id }));
    unread.push(box);
  }
  if (designed && design && (!design.found || design.old)) {
    const box = el("div", "ask");
    box.append(el("p", "", "Its last answer has no proposal that can be read."), act("Ask it to write it again", "messages", { text: "Your last answer has no proposal that can be read. Write the whole proposal again, as the last ```json block of your answer, in the form your instructions give." }));
    unread.push(box);
  }
  part("unread").replaceChildren(...unread);

  part("reports").hidden = !reports.length || busy && reports.length < 2;
  if (part("reports").dataset.n !== String(reports.length)) {
    part("reports").dataset.n = reports.length;
    part("reports").replaceChildren(el("h2", "", reports.length === 1 ? "Report" : `${reports.length} reports`), ...reports.map((e, i) => {
      const d = el("details", "report");
      d.open = i === reports.length - 1;
      d.append(el("summary", "", `${reports.length > 1 ? `Number ${i + 1}, ` : ""}${new Date(e.at).toLocaleString()}`), markdown(e.text));
      return d;
    }));
  }

  const left = todo.filter((x) => x.status !== "cancelled");
  part("todo").hidden = !left.some((x) => x.status !== "done");
  const list = el("ul", "todo");
  list.setAttribute("aria-label", "Todo list");
  list.append(...todo.map((x) => el("li", x.status, `${{ done: "✓", in_progress: "▸", cancelled: "–", pending: "○" }[x.status]} ${x.text}`)));
  part("todo").replaceChildren(el("h2", "", `Todo, ${left.filter((x) => x.status === "done").length} of ${left.length} done`), list);

  const below = [], collect = (parent) => { for (const x of tasks) if (x.parent === parent) { below.push(x); collect(x.id); } };
  collect(id);
  part("subtasks").hidden = !below.length;
  part("subtasks").replaceChildren(el("h2", "", "Subtasks"), ...treeRows(below));
}

function budgetLines() {
  const b = task.budget, minutes = task.started ? Math.floor((Date.now() - task.started) / 60000) : 0;
  return b ? [b.tokens && { text: `${used} of ${b.tokens} tokens`, over: used >= b.tokens }, b.cost && { text: `$${cost.toFixed(2)} of $${b.cost}`, over: cost >= b.cost }, b.minutes && { text: `${minutes} of ${b.minutes} minutes`, over: minutes >= b.minutes }].filter(Boolean) : [];
}

function editBudget() {
  editItem("Budget of this task", [
    { key: "tokens", label: "Tokens, read and written", type: "number", hint: "0: no limit" },
    { key: "cost", label: "Cost in $", type: "price", hint: "0: no limit" },
    { key: "minutes", label: "Minutes since it started", type: "number", hint: "0: no limit" },
  ], task.budget, async (out) => { await api(`/chats/${id}/budget`, out); if (task.state === "paused") await api(`/chats/${id}/retry`, {}); });
}

function rename() {
  editItem("Rename", [{ key: "text", label: "Title", required: true }], { text: task.title }, async (out) => { await api(`/chats/${id}/title`, out); await loadTasks(); });
}

// --- The parts under the conversation's tabs ---

const TABS = [["transcript", "Transcript"], ["jobs", "Jobs"], ["terminals", "Terminals"], ["changes", "Changes"], ["memory", "Working memory"]];

async function drawTab(tab) {
  const other = part("other"), box = el("div");
  part("task-tabs").replaceChildren(...tabs("", TABS.map(([path, label]) => [`task/${id}/${path}`, label]), `task/${id}/${tab}`).childNodes);
  part("log").hidden = tab !== "transcript";
  other.replaceChildren(box);
  if (tab === "jobs" || tab === "terminals") return showJobs(box, id, tab === "terminals");
  if (tab === "changes") return drawChanges(box);
  if (tab === "memory") { await drawNotes(box); keep(box, 2000, () => drawNotes(box)); }
}

async function drawChanges(box) {
  const mine = id;
  const { branch, base } = (await api(`/chats/${mine}/events/${Number.MAX_SAFE_INTEGER}`)).task;
  if (!branch) return box.append(el("p", "note", "It doesn't work in a worktree of its own."));
  const load = async () => (await api(`/chats/${mine}/diff`)).text, row = el("div", "row-inline"), diff = el("div");
  row.append(el("span", "note", `${branch}, compared with ${base}`), button("Refresh", () => attempt(async () => diff.replaceChildren(diffView(await load())))));
  if (!running) row.append(button("Discard…", () => {
    const warning = el("div", "warning");
    warning.setAttribute("role", "alert");
    warning.append(el("p", "", `This deletes the branch ${branch} and everything in its worktree. Work that isn't in ${base} is lost.`),
      button("Discard for good", () => attempt(async () => { await api(`/chats/${mine}/discard`, {}); box.replaceChildren(); await drawChanges(box); })), " ", button("Keep it", () => warning.remove()));
    box.querySelector(".warning")?.remove();
    row.after(warning);
  }));
  box.append(row, diff);
  diff.append(diffView(await load()));
}

async function drawNotes(box) {
  const notes = Object.entries(await api(`/chats/${id}/notes`));
  const table = el("table");
  table.append(...notes.map(([name, value]) => { const tr = el("tr"), td = el("td"); td.append(el("pre", "", value)); tr.append(el("th", "", name), td); return tr; }));
  box.replaceChildren(notes.length ? table : el("p", "note", "Nothing in its working memory."));
}

// --- The page ---

function fresh(wanted) {
  id = wanted; next = 0; running = false; live = null; cost = 0; todo = []; used = 0; task = {}; context = ""; drawn = ""; reports = []; cut = false; design = null; designAt = ""; open.clear();
  view = el("div");
  view.append($("task-view").content.cloneNode(true));
  part("send").onsubmit = async (ev) => {
    ev.preventDefault();
    const text = part("text").value;
    if (!text.trim() || part("go").disabled) return;
    part("go").disabled = true;
    if (await attempt(() => api(`/chats/${id}/messages`, { text }))) { part("text").value = ""; await attempt(loadTasks); }
    part("go").disabled = false;
  };
  part("text").onkeydown = (ev) => { if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); part("send").requestSubmit(); } };
  part("profile").onchange = () => attempt(async () => { await api(`/chats/${id}/profile`, { profile: part("profile").value }); await loadTasks(); });
  part("compact").onclick = () => attempt(() => api(`/chats/${id}/compact`, {}));
  part("pinned-fold").onclick = (ev) => {
    const fold = !part("asks").hidden;
    part("asks").hidden = fold;
    ev.target.textContent = fold ? "Unfold" : "Fold";
    ev.target.setAttribute("aria-expanded", !fold);
  };
}

addPage("task", async (box, wanted, tab = "transcript") => {
  await loadTasks();
  if (!box.isConnected) return;
  if (!tasks.some((t) => t.id === wanted)) throw new Error("There is no such task.");
  if (wanted !== id || !view) fresh(wanted);
  box.append(view);
  poll(++generation);
  await drawTab(TABS.some(([t]) => t === tab) ? tab : "transcript");
});
