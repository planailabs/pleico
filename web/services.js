// Services, locks and the sweeper.
import { $, api, button, el, place } from "./core.js";
import { config, editItem } from "./settings.js";
import { projects } from "./projects.js";

const STATES = { "": "about to start", approval: "waits for you to approve its script", starting: "starting", up: "up", stopping: "stopping", backoff: "failed", stopped: "stopped" };
const ago = (at) => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`; };
const nameOf = (project) => projects.find((p) => p.id === project)?.name ?? project;
const when = (at) => new Date(at).toLocaleString();

let shown = "", watched = null; // the last data drawn, and the service whose output is open
// What a redraw must not lose: which scripts are unfolded, and messages being written.
const unfolded = new Set(), drafts = new Map();

/** A button named for what it acts on, so that it can be told from its neighbours, also after a redraw. */
function act(label, about, f, cls) {
  const b = button(label, f, cls);
  b.setAttribute("aria-label", `${label} ${about}`);
  return b;
}
const openTask = (id) => { location.hash = id; location.reload(); };
const change = (f) => here.attempt(async () => { await f(); await load(); });
const section = (title, ...rest) => { const s = el("section"), h = el("header"); h.append(el("h3", "", title), ...rest); h.firstChild.style.flex = "1"; s.append(h); return s; };

function script(s) {
  const box = el("div");
  box.append(el("pre", "", s.script));
  if (s.health) box.append(el("p", "note", "Its health check:"), el("pre", "", s.health));
  box.append(el("p", "note", `Runs in ${s.worktree ? `the worktree ${s.worktree}` : "the project's folder"}${s.devshell ? "" : ", outside the dev shell"}. ${s.notes ? "Notes:" : ""}`));
  if (s.notes) box.append(el("pre", "", s.notes));
  return box;
}

function serviceRow({ service: s, digest }) {
  const box = el("div"), row = el("div", "item"), text = el("div"), about = `${s.name} in ${nameOf(s.project)}`;
  const act1 = (label, action, cls) => act(label, about, () => change(() => api("/services/action", { project: s.project, name: s.name, action, digest })), cls);
  const by = s.source === "repo" ? "from the repository" : s.made_by && "made by a task";
  text.append(el("strong", "", s.name), el("div", "note", [nameOf(s.project), STATES[s.status] ?? s.status, s.since && `since ${ago(s.since)}`, s.failures && `${s.failures} failures in a row`, s.enabled && s.next_start > Date.now() && `starts again in ${Math.ceil((s.next_start - Date.now()) / 1000)} s`, by, s.description].filter(Boolean).join(" · ")));
  if (s.last_error) text.append(el("div", "bad", s.last_error));
  row.append(text);
  if (s.enabled) row.append(act1("Restart", "restart"), act1("Stop", "stop")); else row.append(act1("Start", "start"));
  row.append(act("Output", about, () => { watched = watched?.project === s.project && watched.name === s.name ? null : { project: s.project, name: s.name }; return change(() => {}); }));
  if (s.repair) row.append(act("Repair task", about, () => openTask(s.repair)));
  if (s.source !== "repo") row.append(act("Edit", about, () => edit(s)));
  box.append(row);
  if (s.status === "approval") {
    const ask = el("div", "ask");
    ask.append(el("p", "", `Let ${s.name} run? This is all of it:`), script(s), act1("Allow this script", "approve", "main"), " ", act1("Don't run it", "stop"));
    box.append(ask);
  } else {
    const more = el("details");
    more.open = unfolded.has(about);
    more.ontoggle = () => (more.open ? unfolded.add(about) : unfolded.delete(about));
    more.append(el("summary", "", "Script"), script(s));
    box.append(more);
  }
  if (watched?.project === s.project && watched.name === s.name) {
    const out = el("pre", "", watched.text || "(no output yet)");
    out.tabIndex = 0;
    out.setAttribute("aria-label", `Output of ${s.name}`);
    box.append(el("p", "note", (watched.runs ?? []).slice(0, 5).map((r) => `${when(r.started)}: ${r.ended ? r.how : "running"}`).join(" · ")), out);
  }
  return box;
}

function edit(s) {
  const item = s ? { ...s, devshell: s.devshell ? "yes" : "no" } : { project: projects[0]?.id ?? "", name: "", description: "", script: "", health: "", interval: 30, ready_timeout: 60, stop_timeout: 10, worktree: "", devshell: "yes", notes: "" };
  editItem(s ? `Edit service ${s.name}` : "New service", [
    { key: "project", label: "Project", type: "select", options: s ? [[s.project, nameOf(s.project)]] : projects.map((p) => [p.id, p.name]) },
    { key: "name", label: "Name", required: true, fixed: !!s, hint: "Lowercase letters, digits and dashes" },
    { key: "script", label: "Script", type: "textarea", rows: 6, hint: "Runs in the foreground and doesn't end. Saving it here approves it" },
    { key: "health", label: "Health check", hint: "A command that succeeds while all is well. Empty: it is up while it runs" },
    { key: "description", label: "Description" },
    { key: "interval", label: "Seconds between checks", type: "number" },
    { key: "ready_timeout", label: "Seconds it may take to come up", type: "number" },
    { key: "stop_timeout", label: "Seconds it may take to stop", type: "number" },
    { key: "worktree", label: "Persistent worktree", hint: "Empty: the project's folder" },
    { key: "devshell", label: "In the project's dev shell", type: "select", options: [["yes", "Yes, if it has one"], ["no", "No"]] },
    { key: "notes", label: "Notes for whoever repairs it", type: "textarea" },
  ], item, async ({ project, name, description, script, health, interval, ready_timeout, stop_timeout, worktree, devshell, notes }) => {
    await api("/services", { project, service: { name, description, script, health, interval, ready_timeout, stop_timeout, worktree, devshell: devshell === "yes", notes } });
    await load();
  }, s && { label: "Remove", run: async () => { await api("/services/action", { project: s.project, name: s.name, action: "remove" }); await load(); } });
}

function lockRows(uses) {
  const locks = Map.groupBy(uses, (u) => JSON.stringify([u.project, u.name]));
  return [...locks.values()].map((all) => {
    const { project, name } = all[0], label = project ? `${name} in ${nameOf(project)}` : `${name}, for all projects`;
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", label), ...all.map((u) => el("div", "note", `${u.waits ? "Waiting:" : u.shared ? "Shared by" : "Held by"} ${u.title}, since ${ago(u.since)}`)));
    row.append(text);
    if (all.some((u) => !u.waits)) row.append(act("Release", `the lock ${label}`, () => change(() => api("/locks/release", { project, name }))));
    return row;
  });
}

const ACTIONS = { close: "Close", resume: "Resume", drop_worktree: "Throw away the worktree of" };

function proposal(i) {
  const box = el("div", "ask"), what = `${ACTIONS[i.action]} "${i.title}"`;
  box.append(el("p", "", `${what}?`), el("p", "note", [i.project && nameOf(i.project), i.state, i.why].filter(Boolean).join(" · ")));
  let message = null;
  if (i.action === "resume") {
    const label = el("label", "", "What to tell it");
    message = el("textarea");
    message.value = drafts.get(i.id) ?? i.message;
    message.oninput = () => drafts.set(i.id, message.value);
    label.append(message);
    box.append(label);
  }
  const decide = (accept) => change(() => api("/sweeper/decide", { id: i.id, accept, message: message?.value ?? "" }));
  box.append(act("Do it", what, () => decide(true), "main"), " ", act("Reject", what, () => decide(false)), " ", act("Open the task", what, () => openTask(i.task)));
  return box;
}

function editSweeper(s) {
  editItem("The sweeper", [
    { key: "enabled", label: "Sweep by itself", type: "select", options: [["yes", "Yes"], ["no", "No"]] },
    { key: "expr", label: "When", required: true, hint: "Minute, hour, day, month, weekday, in this machine's time zone. 0 9 * * 1 is Monday at 9" },
    { key: "older_than_days", label: "Tasks untouched for this many days", type: "number" },
    { key: "profile", label: "Model profile", type: "select", options: [["", "The default"], ...config.profiles.map((p) => p.name)] },
    { key: "prompt", label: "More instructions", type: "textarea" },
  ], { ...s, enabled: s.enabled ? "yes" : "no" }, async (out) => { await api("/sweeper", { ...out, enabled: out.enabled === "yes" }); await load(); });
}

/** Draws again only what is new, and not while somebody is writing in it. */
async function draw(body, force = true) {
  const [{ services, problems }, uses, sweeper] = await Promise.all([api("/services"), api("/locks"), api("/sweeper")]);
  if (watched) Object.assign(watched, await api("/services/logs", watched).catch(() => ({ text: "It is gone.", runs: [] })));
  // The clock moves on too, but not more often than every 5 seconds.
  const now = JSON.stringify([services, problems, uses, sweeper, watched, Math.floor(Date.now() / 5000)]);
  const focus = document.activeElement;
  if (!force && (now === shown || (body.contains(focus) && focus.tagName === "TEXTAREA"))) return;
  shown = now;
  const label = body.contains(focus) && focus.getAttribute("aria-label");

  const first = section("Services", button("New service", () => edit(null)));
  first.append(...services.map(serviceRow), ...problems.map((p) => el("p", "bad", p)));
  if (!services.length) first.append(el("p", "note", "None yet. A service is a command of a project that always runs: a dev server, a database, a worker. It is restarted when it fails, and repaired by a task when that doesn't help."));
  const second = section("Locks");
  second.append(...(uses.length ? lockRows(uses) : [el("p", "note", "Nobody holds one. Tasks take named locks for what may not happen twice at a time, such as a deploy.")]));
  const third = section("The sweeper", button("Settings of the sweeper", () => editSweeper(sweeper.settings)), button("Sweep now", () => change(() => api("/sweeper/run", {}))));
  const { last } = sweeper;
  third.append(el("p", "note", `Looks through old tasks that never finished and proposes what to do with them. ${sweeper.next ? `Next: ${when(sweeper.next)}.` : "It is off."}`));
  if (last.at) third.append(el("p", "note", `Last: ${when(last.at)}${last.problem ? `, ${last.problem}` : ""}`));
  third.append(...sweeper.items.map(proposal));
  body.replaceChildren(first, second, third);
  if (label) [...body.querySelectorAll("[aria-label]")].find((e) => e.getAttribute("aria-label") === label)?.focus();
}

const here = place("Services", (body) => draw(body));
const load = async () => { await draw(here.body); await count(); };

// Something that waits for the user shows on the button.
const opener = $("places").lastChild;
async function count() {
  const { count } = await api("/services/attention");
  opener.textContent = count ? `Services (${count})` : "Services";
}
let round = 0;
setInterval(async () => {
  try {
    if (here.dialog.open && !document.getElementById("edit-dialog").open) await draw(here.body, false);
    if (round++ % 5 === 0) await count();
  } catch {} // The server restarts during a deploy.
}, 1000);
