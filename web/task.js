// One task: what it waits for, how it stands, what one can do with it, and its conversation.
import { $, addPage, api, button, el, fill, go, isAsking, keep, link, pretty, redraw, sleep, sure, tabs } from "./core.js";
import { config, editItem, profileOptions } from "./settings.js";
import { drawGoals, isPlanner } from "./goals.js";
import { showJobs } from "./jobs.js";
import { showLog } from "./live.js";
import { suggest } from "./commands.js";
import { dictation } from "./dictate.js";
import { diffView } from "./diff.js";
import { markdown } from "./markdown.js";
import { projects } from "./projects.js";
import { followEnd } from "./scroll.js";
import { ago, count, glyph, loadTasks, money, nameOf, tasks, treeRows, WORDS } from "./tasks.js";

// The task that is shown, or was shown last: its page is kept, so that a draft and the place in it are
// still there when one comes back.
let view = null, id = "", next = 0, running = false, live = null, generation = 0, cost = 0, task = {}, todo = [], used = 0, drawn = "", listed = 0, reports = [], cut = false, design = null, designAt = "", judged = [];
// The contexts that a state machine made, by name, each with how much the model has in view there, the
// profile that a state chose and what it was last in; where the task is now, and which one is shown
// ("" for all). Without a state machine there is only `main`.
let contexts = new Map([["main", {}]]), at = "main", shown = "";
const open = new Map(); // request id -> {box, slot}: asked on top, with a place in the log

function fold(title, body, bad) {
  const d = el("details");
  d.append(el("summary", bad ? "bad" : "", title), el("pre", "", body));
  return d;
}

// How a task is shown, on this device: as a chat, with the message box at the bottom and calls folded, or as
// reagent did it, as wide as the page, with the message box on top and calls unfolded.
const VIEW = "task-view";
let viewAs = "chat";
try { if (localStorage.getItem(VIEW) === "reagent") viewAs = "reagent"; } catch { /* only a convenience */ }

/** A tool call or what came of it. */
function foldCall(title, body, bad) {
  const d = fold(title, body, bad);
  d.classList.add("call");
  d.open = viewAs === "reagent";
  return d;
}

/** Moves the parts to where the view has them, so that a draft stays. Also in the order that the keyboard takes. */
function arrange() {
  const chat = viewAs === "chat", late = ["unread", "command"].map(part);
  view.className = `as-${viewAs}`;
  part("view-as").value = viewAs;
  for (const d of view.querySelectorAll(".call")) d.open = !chat;
  if (chat) { view.append(...late.reverse(), part("compose")); part("compose").prepend(part("task-alert")); }
  else { view.querySelector(".controls").after(part("task-alert"), part("compose"), ...late); }
}

// On a narrow page the arrows are above the message box.
const composed = new ResizeObserver(([e]) => document.documentElement.style.setProperty("--compose", `${e.target.offsetHeight}px`));

function firstLine(input, without) {
  const line = pretty(input, without).split("\n")[0];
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
  o.box.dataset.context = o.slot.dataset.context;
  o.box.classList.toggle("elsewhere", o.slot.classList.contains("elsewhere"));
  forkable(o.box, o.number);
  o.slot.replaceWith(o.box);
  open.delete(request);
}

/** The buttons of a decision, [decision, label] each, and a field for what the task should know about it. */
function choices(request, options) {
  const row = el("div", "row-inline"), why = el("input");
  why.setAttribute("aria-label", "Comment for the task"); why.placeholder = "Comment for the task, if you like";
  row.append(...options.map(([decision, label]) => button(label, () => attempt(() => api(`/chats/${id}/decisions`, { id: request, decision, reason: why.value })), decision === "allow" ? "main" : "")), why);
  return row;
}

/** JSON as an object; what can't be read, such as text with a hidden secret in it, is an empty one. */
function parsed(text) { try { return JSON.parse(text) ?? {}; } catch { return {}; } }

/** Where a state begins: its name and context, what the model is told, and what else it sets. */
function drawState(e) {
  const box = el("div", "state"), head = el("div"), { setup = {}, ms } = parsed(e.input);
  const history = e.id === "clear" ? "which begins anew" : e.id === "summary" ? "which is summed up first" : e.id?.startsWith("fork:") ? `which begins as a copy of ${e.id.slice(5)}` : "";
  head.append("State ", el("strong", "", e.name), el("span", "note", [` in the context ${e.context}${history && `, ${history}`}`, ms && `the function took ${ms} ms`].filter(Boolean).join(" · ")));
  box.append(head);
  if (e.text) {
    // Long ones, such as a whole report, are folded.
    if (e.text.length > 1500) box.append(fold(`The model is told: ${e.text.slice(0, 100).split("\n")[0]}…`, e.text));
    else box.append(el("div", "note", "The model is told:"), el("div", "from", e.text));
  }
  const sets = [setup.system != null && `instructions: ${setup.system || "none of its own any more"}`, setup.base != null && `pleico's own instructions: ${setup.base ? "yes" : "no"}`, setup.tools && `tools: ${setup.tools.join(", ") || "none"}`, setup.profile != null && `profile: ${setup.profile || "the usual one"}`].filter(Boolean);
  if (sets.length) box.append(fold("What it sets", sets.join("\n")));
  for (const c of e.calls ?? []) box.append(foldCall(`The state machine calls ${c.name} ${firstLine(c.input, "_reason")}`, pretty(c.input, "_reason")));
  return box;
}

function render(e) {
  // Whoever asked died with its turn, and asks again if need be. A question still stands.
  if (e.name === "revived") for (const [asked, { box }] of [...open]) if (!box.dataset.question) settle(asked);
  switch (e.kind) {
    case "user": return e.by ? fold(`Message from ${sender(e.by)}`, e.text) : markdown(e.text, "user");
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
      for (const c of e.calls ?? []) box.append(foldCall(`${c.name} ${firstLine(c.input)}`, pretty(c.input)));
      return box.childNodes.length ? box : null;
    }
    case "machine": return fold(`Goes by the state machine ${e.name}`, e.text ?? "");
    case "state": return drawState(e);
    case "data": {
      const { json = "{}", contexts: own = "{}" } = parsed(e.input);
      const d = fold("The state machine stored something", [`state.json: ${JSON.stringify(parsed(json), null, 2)}`, ...Object.entries(parsed(own)).map(([name, v]) => `${name}: ${JSON.stringify(v, null, 2)}`)].join("\n"));
      d.className = "stored";
      return d;
    }
    // Below the script that made them.
    case "code_call": case "code_result": {
      if (e.kind === "code_result") for (const id of [...open.keys()]) settle(id);
      const d = e.kind === "code_call" ? foldCall(`${e.name} ${firstLine(e.input)}`, pretty(e.input)) : foldCall(`${e.error ? "Failed" : "Result"}: ${e.name}`, e.text ?? "", e.error);
      d.classList.add("coded");
      return d;
    }
    case "action": case "tool_result": {
      // Whoever asked during this call has gone, also if the turn was stopped before an answer.
      for (const id of [...open.keys()]) settle(id);
      return foldCall(`${e.error ? "Failed" : "Result"}${e.kind === "action" ? " for the state machine" : ""}: ${e.name}`, e.text ?? "", e.error);
    }
    case "approval_request": {
      const box = el("div", "ask");
      box.append(el("p", "", `Allow ${e.name}?`), el("p", "note", e.text ?? ""), el("pre", "", pretty(e.input ?? "")));
      // Throwing work away takes an answer each time.
      box.append(choices(e.id, [["allow", "Allow"], ["deny", "Deny"], ...(task.lasting?.includes(e.id) ? [["session", "Allow for this session"]] : []), ...(task.project && !["worktree_drop", "several calls"].includes(e.name) ? [["always", "Always allow this"]] : [])]));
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
    case "profile": case "notice": return el("div", "note", e.name === "log" ? `Log of the state machine: ${e.text}` : e.text);
    case "goal": return el("div", "note", e.text);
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

// --- Forks ---

/** A button that is there while one points at something, or has come to it by keyboard. */
function forkButton(n) {
  // Its words come from the style sheet, so that they aren't a part of what is said here.
  const b = el("button", "fork");
  b.type = "button"; b.title = "A new task with the conversation up to here";
  b.setAttribute("aria-label", "Fork here");
  b.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); fork(n); };
  return b;
}

/** Adds it to an entry of the conversation, and to each call in it. */
function forkable(node, n) {
  if (node.matches("details")) { node.querySelector("summary").append(forkButton(n)); return; }
  for (const d of node.querySelectorAll(":scope > .call")) d.querySelector("summary").append(forkButton(n));
  if (!node.firstElementChild?.matches(".call")) node.append(forkButton(n));
}

function fork(n) {
  const { from = 0, until = 0 } = task.files ?? {}, known = from && n >= from && (!until || n < until);
  editItem("Fork here", [{
    key: "files", label: "The files that the fork works with", type: "select",
    options: [...(known ? [["then", "As they were then, in a worktree of its own"]] : []), ["now", "As they are now, in a worktree of its own"], ["same", "The same folder as this task"]],
    hint: known ? "The fork has the conversation up to this point and waits for your message." : "The fork has the conversation up to this point and waits for your message. How the files were then wasn't kept: that needs a git repository, and a point after pleico began to keep them.",
  }], { files: known ? "then" : "now" }, async (out) => { const r = await api(`/chats/${id}/fork`, { at: n, files: out.files }); await loadTasks(); go(`task/${r.id}`); }, { save: "Fork" });
}

// --- The goal ---

const GOAL_WORDS = { active: "worked on", paused: "paused", blocked: "blocked", reached: "reached" };

function editGoal() {
  const g = task.goal?.state === "reached" ? null : task.goal;
  editItem(g ? "The goal" : "Set a goal", [
    { key: "text", label: "What is to be reached", type: "textarea", rows: 5, required: true, hint: "The task is kept at it, round after round, until it is reached. Best is something one can check." },
    { key: "verified", label: "Who says that it is reached", type: "select", options: [["", "The model itself"], ["yes", "Another agent has to confirm it"]] },
    { key: "rounds", label: "Rounds at most", type: "number", hint: "0: any number. The task's budget counts as well" },
  ], g ? { text: g.text, verified: g.verified ? "yes" : "", rounds: g.most } : { text: "", verified: "", rounds: 25 }, async (out) => { await api(`/chats/${id}/goal`, { action: g ? "edit" : "set", ...out, verified: !!out.verified }); await loadTasks(); });
}

function drawGoal() {
  const g = task.goal, box = part("goal"), now = JSON.stringify([g, task.state]);
  box.hidden = !g;
  if (box.dataset.now === now) return;
  box.dataset.now = now;
  if (!g) return box.replaceChildren();
  const act = (label, action) => button(label, () => attempt(() => api(`/chats/${id}/goal`, { action }))), over = task.state === "cancelled";
  const text = el("details"), row = el("div", "row-inline");
  text.append(el("summary", "", `Goal: ${g.text.split("\n")[0]}`), el("div", "message", g.text));
  if (g.reason) text.append(el("p", "note", g.reason));
  row.append(el("span", "note", [GOAL_WORDS[g.state], g.verified && "has to be confirmed", g.rounds && `round ${g.rounds}${g.most ? ` of ${g.most}` : ""}`].filter(Boolean).join(" · ")));
  if (!over && g.state === "active") row.append(act("Pause goal", "pause"));
  if (!over && ["paused", "blocked"].includes(g.state)) row.append(act("Resume goal", "resume"));
  if (!over && g.state !== "reached") row.append(button("Edit goal", editGoal));
  row.append(g.state === "reached" ? act("Hide", "clear") : sure(act("Drop goal", "clear"), () => attempt(() => api(`/chats/${id}/goal`, { action: "clear" }))));
  redraw(box, text, row);
}

const part = (name) => view.querySelector(`#${name}`);
async function attempt(f) { part("task-alert").textContent = ""; try { return await f(); } catch (e) { part("task-alert").textContent = e.message; } }

const current = () => tasks.find((t) => t.id === id);
const windowOf = (profile) => config.profiles.find((p) => p.name === (profile || part("profile").value))?.context_window ?? 1000000;
const sender = (by) => (by.startsWith("task:") ? `task ${tasks.find((t) => t.id === by.slice(5))?.title ?? by.slice(5)}` : by);

/** Keeps what an event says about its context, and returns that. */
function follow(e) {
  const name = e.context ?? "main";
  if (e.kind === "state") {
    const from = contexts.get(e.id?.startsWith("fork:") ? e.id.slice(5) : name);
    const { setup = {} } = parsed(e.input), kept = { ...from, state: e.name };
    if (e.id === "clear") kept.view = "";
    if (setup.profile != null) kept.profile = setup.profile;
    contexts.set(name, kept);
    at = name;
  } else if (!contexts.has(name)) contexts.set(name, {});
  const c = contexts.get(name);
  // Whoever moves the task to another profile means this context as well; a stand-in is only for a turn.
  if (e.kind === "profile" && e.by !== "stand-in") c.profile = "";
  if (e.kind === "assistant" && e.tokens) c.view = `${Math.round(e.tokens / 1000)}k of ${Math.round(windowOf(c.profile) / 1000)}k tokens in view`;
  if (e.kind === "compact") c.view = "just compacted";
  return name;
}

/** Puts something into the conversation, out of sight if only another context is shown. */
function put(node, name) {
  node.dataset.context = name;
  node.classList.toggle("elsewhere", !!shown && shown !== name);
  part("log").append(node);
}

/** The choice of a context, once there is more than one. Buttons are only added, so none loses the focus. */
function drawContexts() {
  const box = part("contexts");
  box.hidden = contexts.size < 2 || part("log").hidden;
  for (const name of contexts.size < 2 ? [] : ["", ...contexts.keys()]) {
    if ([...box.children].some((b) => b.dataset.name === name)) continue;
    const b = button(name || "All", () => {
      shown = name;
      for (const x of box.children) x.setAttribute("aria-pressed", x.dataset.name === shown);
      for (const x of part("log").children) x.classList.toggle("elsewhere", !!shown && shown !== x.dataset.context);
    });
    b.dataset.name = name;
    b.setAttribute("aria-pressed", name === shown);
    box.append(b);
  }
}

async function poll(mine) {
  let looked = 0;
  while (mine === generation && view.isConnected) {
    try {
      const r = await api(`/chats/${id}/events/${next}`);
      if (mine !== generation) return;
      live?.remove(); live = null;
      task = { ...r.task, project: current()?.project };
      for (const [i, e] of r.events.entries()) {
        const node = render(e), name = follow(e);
        // One that is asked on top gets it once it is in the conversation.
        const asked = open.get(e.id);
        if (asked?.slot === node && node) asked.number = r.numbers[i]; else if (node) forkable(node, r.numbers[i]);
        if (e.kind === "todo") todo = JSON.parse(e.input);
        if (e.kind === "assistant") used += e.tokens ?? 0;
        // The last words of a turn are its report.
        if (e.kind === "user") cut = e.name === "cut";
        if (e.kind === "assistant" && e.text && !e.calls?.length) {
          // One that was cut off at the output limit goes on in the next.
          if (cut && reports.length) reports.push({ ...e, text: reports.pop().text + e.text }); else reports.push(e);
          cut = false;
        }
        // A state machine may end a task with words of its own.
        if (e.kind === "notice" && e.name === "report") reports.push(e);
        // Who decided about calls, other than a rule: the approver, or it was left to the user.
        const word = e.kind === "approval_request" ? "Left to you" : e.kind === "approval" ? /^Auto-(approved|denied): /.exec(e.text)?.[0].slice(5, -2) : "";
        if (word) judged.push({ word, name: e.name, why: word === "Left to you" ? e.text : e.text.replace(/^[^:]*: /, "") });
        cost += e.cost ?? 0;
        if (node) put(node, name);
      }
      next = r.next;
      if (r.live || r.thinking) {
        live = el("div");
        live.setAttribute("aria-live", "off");
        if (r.thinking) live.append(thoughts(r.thinking, !r.live));
        if (r.live) live.append(markdown(r.live, "assistant"));
        put(live, at);
      }
      else if (r.running && !open.size) { live = el("div", "note", "Working…"); put(live, at); }
      if (!r.running) for (const request of [...open.keys()]) settle(request);
      running = r.running;
      if (Date.now() - listed > (running ? 3000 : 6000) || task.state !== current()?.state || r.events.some((e) => e.kind === "profile")) { listed = Date.now(); await loadTasks(); }
      // Another machine says what runs there only when somebody asks.
      if (running && task.machine && Date.now() - looked > 4000) { looked = Date.now(); api(`/chats/${id}/jobs`).catch(() => {}); }
      if (mine !== generation) return;
      draw();
      drawCommand(r.running ? r.task.command : null);
      part("go").disabled = part("text").disabled = task.state === "cancelled";
      part("compact").disabled = running || task.state === "cancelled";
      document.title = `${task.title} · pleico`;
    } catch { document.title = "pleico (reconnecting)"; } // The server restarts during a deploy.
    await sleep(running ? 300 : 1200);
  }
}

/** Everything but the conversation. Draws only what changed, or it would take the focus away. */
function draw() {
  const t = current(), { state, view: seen } = contexts.get(at);
  drawContexts();
  const now = JSON.stringify([id, task, todo, cost, used, t, state, at, seen, open.size, reports.length, judged.length, tasks.filter((x) => x.parent === id), Math.floor(Date.now() / 60000)]);
  if (now === drawn || !t || isAsking(view)) return;
  drawn = now;
  const doing = (path, body = {}) => () => attempt(async () => { const r = await api(`/chats/${id}/${path}`, body); if (r.id) go(`task/${r.id}`); else await loadTasks(); });
  const act = (label, path, body) => button(label, doing(path, body));

  const waits = task.state === "paused" && budgetLines().some((b) => b.over);
  part("glyph").replaceChildren(glyph(task.state));
  part("title").textContent = task.title;
  Object.assign(part("project"), { textContent: t.project ? nameOf(t.project) : "", href: `#/project/${t.project}`, hidden: !t.project });
  part("facts").textContent = [WORDS[task.state] + (task.why ? `: ${task.why}` : "") + (waits ? ", because its budget is used up" : "") + (task.away ? `: waits for ${task.machine}, which is away` : "") + (task.pause_after ? ", and pauses after this turn" : ""), t.kind, used && `${count(used)} tokens used`, money(cost), state && `in the state ${state}, context ${at}`, seen, `${ago(t.created)} old`, t.origin && `from ${t.origin}`].filter(Boolean).join(" · ");
  part("where").replaceChildren(`In ${task.workspace}${task.machine ? ` on ${task.machine}` : ""}${task.branch ? `, on ${task.branch}, for ${task.base}` : ""}`);
  if (task.forked) part("where").append(" · forked from ", link(tasks.find((x) => x.id === task.forked)?.title ?? task.forked, `task/${task.forked}`));
  if (task.parent) part("where").append(" · subtask of ", link(tasks.find((x) => x.id === task.parent)?.title ?? task.parent, `task/${task.parent}`));

  const busy = ["running", "waiting"].includes(task.state), actions = [];
  if (busy) actions.push(act("Stop", "stop"), act("Pause", "pause"), task.pause_after ? act("Don't pause after this turn", "pause-after", { off: true }) : act("Pause after this turn", "pause-after"));
  if (task.state === "queued") actions.push(act("Start now", "retry"));
  if (task.state === "new" && task.forked) actions.push(act("Go on without a message", "retry"));
  if (["paused", "stopped", "failed"].includes(task.state)) actions.push(act("Resume", "retry"));
  if (task.state !== "cancelled" && task.state !== "new") actions.push(sure(button("Cancel"), doing("cancel")));
  if (["done", "failed", "cancelled", "paused", "stopped"].includes(task.state)) actions.push(act("Clone", "clone"));
  const designed = t.origin === "design" && task.state === "done" ? `${id} ${reports.length}` : "";
  if (designed && designAt !== designed) {
    // Whether its report has a proposal only the server can tell.
    designAt = designed; design = null;
    api(`/design/${id}`).then((r) => { if (designAt === designed) { design = r; drawn = ""; } }, () => { designAt = ""; });
  }
  if (designed && design?.found) actions.push(button("Proposal", () => go(`proposal/${id}`), "main"));
  if (t.origin === "sweeper") actions.push(button("What it closed and proposes", () => go("settings/sweeper"), "main"));
  if ((!task.goal || task.goal.state === "reached") && task.state !== "cancelled" && !isPlanner(t.kind) && !config.kinds.find((k) => k.name === t.kind)?.state_machine) actions.push(button("Set a goal", editGoal));
  actions.push(button("Budget", editBudget), button("Rename", rename));
  redraw(part("task-actions"), ...actions);
  if (document.activeElement !== part("profile")) {
    const kind = config.kinds.find((k) => k.name === t.kind)?.profile;
    fill(part("profile"), profileOptions(), t.profile || kind || projects.find((p) => p.id === t.project)?.profile || config.default_profile);
  }

  drawGoal();
  // The form stays the same one, so that what is typed there stays, too; but another budget is used up anew.
  const raise = part("asks").querySelector(".raise"), things = open.size + (waits ? 1 : 0);
  if (raise && (!waits || raise.dataset.of !== JSON.stringify(task.budget))) raise.remove();
  if (waits && !raise?.isConnected) part("asks").prepend(raiseForm());
  part("pinned").hidden = !things;
  part("pinned-title").textContent = things > 1 ? `${things} things wait for you` : "Waits for you";

  const unread = budgetLines().length ? [el("p", "note", `Budget: ${budgetLines().map((b) => b.text).join(", ")}`)] : [];
  for (const m of task.messages ?? []) {
    const box = el("div", "from", `${m.from ? `From ${sender(m.from)}` : "Not read yet"}: ${m.text}`);
    if (!m.from) box.append(" ", button("Edit", () => editItem("Edit the message", [{ key: "text", label: "Message", type: "textarea", rows: 8 }], { text: m.text }, (out) => api(`/chats/${id}/edit-message`, { id: m.id, text: out.text }))), " ", sure(button("Take back"), doing("unsend", { id: m.id })));
    unread.push(box);
  }
  if (designed && design && (!design.found || design.old)) {
    const box = el("div", "ask");
    box.append(el("p", "", "Its last answer has no proposal that can be read."), act("Ask it to write it again", "messages", { text: "Your last answer has no proposal that can be read. Write the whole proposal again, as the last ```json block of your answer, in the form your instructions give." }));
    unread.push(box);
  }
  const mine = (task.messages ?? []).filter((m) => !m.from);
  if (mine.length > 1) unread.push(sure(button("Take all of them back"), () => attempt(async () => {
    // One that it has read meanwhile doesn't keep the others.
    let failed = null;
    for (const m of mine) try { await api(`/chats/${id}/unsend`, { id: m.id }); } catch (e) { failed = e; }
    if (failed) throw failed;
  })));
  redraw(part("unread"), ...unread);

  part("judged").hidden = !judged.length;
  const n = (word) => judged.filter((j) => j.word === word).length, counts = [n("denied") && `${n("denied")} refused`, n("Left to you") && `${n("Left to you")} left to you`].filter(Boolean).join(", ");
  if (part("judged").dataset.n !== String(judged.length)) {
    part("judged").dataset.n = judged.length;
    part("judged").replaceChildren(el("summary", "", `${judged.length} call${judged.length === 1 ? "" : "s"} judged${counts && `: ${counts}`}`), ...judged.map((j) => { const p = el("p", j.word === "denied" ? "bad" : ""); p.append(el("strong", "", { approved: "Approved", denied: "Refused" }[j.word] ?? j.word), ` ${j.name}`, el("span", "note", j.why && ` · ${j.why}`)); return p; }));
  }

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
  redraw(part("subtasks"), el("h2", "", "Subtasks"), ...treeRows(below));
}

function budgetLines() {
  const b = task.budget, minutes = task.started ? Math.floor((Date.now() - task.started) / 60000) : 0;
  return b ? [b.tokens && { text: `${used} of ${b.tokens} tokens`, over: used >= b.tokens }, b.cost && { text: `$${cost.toFixed(2)} of $${b.cost}`, over: cost >= b.cost }, b.minutes && { text: `${minutes} of ${b.minutes} minutes`, over: minutes >= b.minutes }].filter(Boolean) : [];
}

const LIMITS = { tokens: "More tokens", cost: "More $", minutes: "More minutes" };
/** What a task over its budget waits for: how much more it may use. It then goes on. */
function raiseForm() {
  const box = el("div", "ask raise"), form = el("form", "row-inline"), own = Object.keys(LIMITS).filter((k) => task.budget[k]), inputs = {};
  box.dataset.of = JSON.stringify(task.budget);
  box.append(el("p", "", `Its budget is used up: ${budgetLines().map((b) => b.text).join(", ")}.`));
  for (const k of own) {
    const label = el("label", "", LIMITS[k]), input = Object.assign(el("input"), { type: "number", min: 0, step: k === "cost" ? "any" : 1, required: true, name: `more-${k}`, value: task.budget[k] });
    label.append(input); form.append(label); inputs[k] = input;
  }
  form.append(el("button", "main", "Raise it and go on"));
  form.onsubmit = (ev) => {
    ev.preventDefault();
    attempt(async () => {
      const minutes = task.started ? Math.floor((Date.now() - task.started) / 60000) : 0, spent = { tokens: used, cost, minutes }, budget = { ...task.budget };
      // On top of what it has used, or a small raise would change nothing.
      for (const k of own) budget[k] = Math.max(budget[k], spent[k]) + Number(inputs[k].value);
      await api(`/chats/${id}/budget`, budget);
      await api(`/chats/${id}/retry`, {});
    });
  };
  box.append(form);
  return box;
}

let stopCommand = () => {};
/** The command that the task waits for, with its last lines, if it takes longer than a moment. */
function drawCommand(job) {
  const box = part("command"), now = job && Date.now() - job.created > 2000 ? job : null;
  if (now && box.dataset.id === now.id) {
    const time = box.querySelector(".time"), text = `running for ${ago(now.created)}`;
    if (time.textContent !== text) time.textContent = text;
    return;
  }
  if (box.dataset.id === (now?.id ?? "")) return;
  stopCommand();
  stopCommand = () => {};
  box.dataset.id = now?.id ?? "";
  box.hidden = !now;
  box.replaceChildren();
  if (!now) return;
  const row = el("div", "row-inline"), out = el("div"), act = (path) => () => attempt(() => api(`/jobs/${now.id}/${path}`, {}));
  row.append(el("strong", "", "The task waits for a command"), el("span", "note time", `running for ${ago(now.created)}`), button("Move to background", act("background")), sure(button("End"), act("kill")));
  box.append(row, el("pre", "", now.script), out);
  stopCommand = showLog(out, now.id, { attempt, title: () => {}, ended: () => {} });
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

const TABS = [["transcript", "Transcript"], ["jobs", "Jobs"], ["terminals", "Terminals"], ["changes", "Changes"], ["critics", "Critics"], ["memory", "Working memory"]];
// A planner's plan comes first of the parts under its conversation.
/** The tabs of the task that is shown. */
export const tabsOf = () => (isPlanner(current()?.kind) ? [TABS[0], ["goals", "Goals"], ...TABS.slice(1)] : TABS);

async function drawTab(tab) {
  const other = part("other"), box = el("div");
  part("task-tabs").replaceChildren(...tabs("", tabsOf().map(([path, label]) => [`task/${id}/${path}`, label]), `task/${id}/${tab}`).childNodes);
  part("log").hidden = tab !== "transcript";
  drawContexts();
  other.replaceChildren(box);
  if (tab === "jobs" || tab === "terminals") return showJobs(box, id, tab === "terminals");
  if (tab === "critics") { const draw = findings(box); await draw(); return keep(box, 3000, draw); }
  if (tab === "goals") return drawGoals(box, id, attempt);
  if (tab === "changes") return drawChanges(box);
  if (tab === "memory") { await drawNotes(box); keep(box, 2000, () => drawNotes(box)); }
}

/** What critics found, what became of it, and asking for one. */
function findings(box) {
  const row = el("div", "row-inline"), who = el("select"), list = el("div");
  let drawn = "";
  who.setAttribute("aria-label", "Who looks");
  fill(who, profileOptions("The usual critic"), "");
  row.append(who, button("Ask a critic", () => attempt(async () => { await api(`/chats/${id}/critics`, { profiles: who.value ? [who.value] : [] }); await loadTasks(); }), "main"));
  box.append(el("p", "note", "Another model looks for what is wrong with the work. The task asks it and has to answer each finding."), row, list);
  return async () => {
    const all = await api(`/chats/${id}/critics`), now = JSON.stringify(all);
    if (now === drawn) return;
    drawn = now;
    redraw(list, ...(all.length ? all.map((f) => {
      const d = el("section", `goal ${f.how === "fixed" ? "proven" : f.how ? "dropped" : f.severity === "serious" ? "blocked" : ""}`);
      d.append(el("h3", "", f.title), el("p", f.severity === "serious" ? "bad" : "note", [f.severity, f.place, `by ${f.profile}`].filter(Boolean).join(" · ")));
      if (f.why) d.append(el("p", "", f.why));
      d.append(el("p", "", f.how ? `${f.how === "fixed" ? "Fixed" : "Rejected"}: ${f.answer}` : "Not answered yet"), link("What the critic did", `task/${f.critic}`));
      return d;
    }) : [el("p", "note", "No critic has found anything yet.")]));
  };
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
  const notes = Object.entries(await api(`/chats/${id}/notes`)), now = JSON.stringify(notes);
  // Only what is new, or it would take away what somebody marks, and the place in a long one.
  if (box.dataset.drawn === now) return;
  box.dataset.drawn = now;
  const table = el("table");
  table.append(...notes.map(([name, value]) => { const tr = el("tr"), td = el("td"); td.append(el("pre", "", value)); tr.append(el("th", "", name), td); return tr; }));
  box.replaceChildren(notes.length ? table : el("p", "note", "Nothing in its working memory."));
}

// --- The page ---

function fresh(wanted) {
  id = wanted; next = 0; running = false; live = null; cost = 0; todo = []; used = 0; task = {}; contexts = new Map([["main", {}]]); at = "main"; shown = ""; drawn = ""; reports = []; cut = false; design = null; designAt = ""; judged = []; open.clear();
  view = el("div");
  view.append($("task-view").content.cloneNode(true));
  part("send").onsubmit = async (ev) => {
    ev.preventDefault();
    const text = part("text").value;
    if (!text.trim() || part("go").disabled) return;
    part("go").disabled = true;
    if (await attempt(() => api(`/chats/${id}/messages`, { text }))) { part("text").value = ""; if (viewAs === "chat") followEnd(true); await attempt(loadTasks); }
    part("go").disabled = false;
  };
  part("text").onkeydown = (ev) => { if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); part("send").requestSubmit(); } };
  part("send").append(suggest(part("text"), () => !!task.goal && task.goal.state !== "reached"));
  const { button: speak, status } = dictation(part("text"));
  part("dictate").replaceWith(speak);
  part("dictation").replaceWith(status);
  part("profile").onchange = () => attempt(async () => { await api(`/chats/${id}/profile`, { profile: part("profile").value }); await loadTasks(); });
  part("view-as").onchange = () => {
    viewAs = part("view-as").value;
    try { localStorage.setItem(VIEW, viewAs); } catch { /* only a convenience */ }
    arrange();
  };
  arrange();
  composed.disconnect(); composed.observe(part("compose"));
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
  // Its stream ended when the page was left.
  part("command").dataset.id = "-";
  box.append(view);
  poll(++generation);
  const known = tabsOf().some(([t]) => t === tab) ? tab : "transcript";
  // A chat is read from its end.
  if (viewAs === "chat" && known === "transcript") followEnd(true);
  await drawTab(known);
});
