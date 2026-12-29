// Services and locks, which are tabs of a project, and the sweeper, which is in the settings.
import { api, button, el, go, keep, link, panel, section } from "./core.js";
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
const openTask = (id) => go(`task/${id}`);
const shownPanel = () => [services, locks, sweeper].find((p) => p.box.isConnected) ?? services;
const load = () => { shown = ""; return shownPanel().refresh(); };
const change = (f) => shownPanel().attempt(async () => { await f(); await load(); });

function script(s) {
  const box = el("div");
  box.append(el("pre", "", s.script));
  if (s.health) box.append(el("p", "note", "Its health check:"), el("pre", "", s.health));
  box.append(el("p", "note", `Runs in ${s.worktree ? `the worktree ${s.worktree}` : "the project's folder"}${s.devshell ? "" : ", outside the dev shell"}. ${s.notes ? "Notes:" : ""}`));
  if (s.notes) box.append(el("pre", "", s.notes));
  return box;
}

/** Asks whether a service may run, with all of it to read. `change` does what was decided and draws again. */
export function askService({ service: s, digest }, change) {
  const ask = el("div", "ask"), about = `${s.name} in ${nameOf(s.project)}`;
  const decide = (label, action, cls) => act(label, about, () => change(() => api("/services/action", { project: s.project, name: s.name, action, digest })), cls);
  ask.append(el("p", "", `Let ${s.name} run? This is all of it:`), script(s), decide("Allow this script", "approve", "main"), " ", decide("Don't run it", "stop"));
  return ask;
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
    box.append(askService({ service: s, digest }, change));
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

function edit(s, project) {
  const item = s ? { ...s, devshell: s.devshell ? "yes" : "no" } : { project, name: "", description: "", script: "", health: "", interval: 30, ready_timeout: 60, stop_timeout: 10, worktree: "", devshell: "yes", notes: "" };
  editItem(s ? `Edit service ${s.name}` : "New service", [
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

/** A panel that follows what happens. It draws again only what is new, and not while somebody writes in it. */
function following(load, draw) {
  let running = null;
  const p = panel(async (body, project) => {
    if (running !== body) {
      running = body; shown = "";
      keep(body, 1000, async () => { if (!document.querySelector("dialog[open]")) await update(body, project, false); });
    }
    await update(body, project, true);
  });
  async function update(body, project, force) {
    const data = await load(project);
    // The clock moves on too, but not more often than every 5 seconds.
    const now = JSON.stringify([data, Math.floor(Date.now() / 5000)]), focus = document.activeElement;
    if (!force && (now === shown || (body.contains(focus) && focus.tagName === "TEXTAREA"))) return;
    shown = now;
    const label = body.contains(focus) && focus.getAttribute("aria-label");
    body.replaceChildren(draw(data, project));
    if (label) [...body.querySelectorAll("[aria-label]")].find((e) => e.getAttribute("aria-label") === label)?.focus();
  }
  return p;
}

export const services = following(async (project) => {
  const { services, problems } = await api("/services");
  if (watched) Object.assign(watched, await api("/services/logs", watched).catch(() => ({ text: "It is gone.", runs: [] })));
  return { services: services.filter((s) => s.service.project === project.id), problems: problems.filter((p) => p.startsWith(`${project.name}: `)), watched: structuredClone(watched) };
}, ({ services, problems }, project) => {
  const s = section("Services", button("New service", () => edit(null, project.id)));
  s.append(...services.map(serviceRow), ...problems.map((p) => el("p", "bad", p)));
  if (!services.length) s.append(el("p", "note", "None yet. A service is a command of a project that always runs: a dev server, a database, a worker. It is restarted when it fails, and repaired by a task when that doesn't help."));
  return s;
});

export const locks = following(async (project) => (await api("/locks")).filter((u) => !u.project || u.project === project.id), (uses) => {
  const s = section("Locks");
  s.append(...(uses.length ? lockRows(uses) : [el("p", "note", "Nobody holds one. Tasks take named locks for what may not happen twice at a time, such as a deploy.")]));
  return s;
});

export const sweeper = following(() => api("/sweeper"), (sweeper) => {
  const s = section("The sweeper", button("Settings of the sweeper", () => editSweeper(sweeper.settings)), button("Sweep now", () => change(() => api("/sweeper/run", {})))), { last } = sweeper;
  s.append(el("p", "note", `Looks through old tasks that never finished and proposes what to do with them. ${sweeper.next ? `Next: ${when(sweeper.next)}.` : "It is off."}`));
  if (last.at) { const p = el("p", "note", `Last: ${when(last.at)}${last.problem ? `, ${last.problem}` : ""} `); if (last.sweep) p.append(link("Its task", `task/${last.sweep}`)); s.append(p); }
  s.append(...sweeper.items.map(proposal));
  return s;
});
