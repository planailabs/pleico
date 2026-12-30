// Services and locks, which are tabs of a project, and the sweeper, which is in the settings.
import { api, button, el, following, go, link, section, sure } from "./core.js";
import { config, editItem, profileOptions } from "./settings.js";
import { change as changeProject, projects } from "./projects.js";
import { listWorktrees } from "./worktrees.js";

const STATES = { "": "about to start", approval: "waits for you to approve its script", starting: "starting", up: "up", stopping: "stopping", backoff: "failed", stopped: "stopped" };
const ago = (at) => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`; };
const nameOf = (project) => projects.find((p) => p.id === project)?.name ?? project;
const when = (at) => new Date(at).toLocaleString();

/** What can happen when a lock is busy. */
export const BUSY = [["", "As the project says"], ["wait", "Wait for it"], ["skip", "Don't start this time"], ["fail", "Count it as failed"]];
const lockingOf = (project) => projects.find((p) => p.id === project)?.locking ?? { known: [], on_busy: {}, merge_locks: [], merge_on_busy: "" };
/** The locks a project knows, with what each guards, as a hint. */
export const knownLocks = (project) => {
  const { known } = lockingOf(project);
  return known.length ? `Known here: ${known.map((k) => (k.about ? `${k.name} (${k.about})` : k.name)).join(", ")}` : "Such as deploy, db:shared if others may share it, or global:staging for all projects";
};

// The service whose output is open, with the starts whose own output is, by their ids.
let watched = null;
// What a redraw must not lose: which scripts are unfolded, and messages being written.
const unfolded = new Set(), drafts = new Map();
// Which proposals of the sweeper are ticked, if the user has changed that, and why one couldn't be done.
const ticks = new Map(), problems = new Map();

/** A button named for what it acts on, so that it can be told from its neighbours, also after a redraw. */
function act(label, about, f, cls) {
  const b = button(label, f, cls);
  b.setAttribute("aria-label", `${label} ${about}`);
  return b;
}
const openTask = (id) => go(`task/${id}`);
const shownPanel = () => [services, locks, sweeper].find((p) => p.box.isConnected) ?? services;
const load = () => shownPanel().refresh();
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
  ask.append(el("p", "", `Let ${s.name} run? This is all of it:`), script(s), decide("Allow this script", "approve", "main"), " ", decide("Don't run it", "deny"));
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
  row.append(act("Output", about, () => { watched = isWatched(s) ? null : { project: s.project, name: s.name, past: {} }; return change(() => {}); }));
  if (s.repair) row.append(act("Repair task", about, () => openTask(s.repair)));
  row.append(act("Edit", about, () => edit({ ...s, digest })));
  row.append(s.source === "repo" ? act1("Move to pleico", "db") : act1("Move to the repository", "repo"), sure(act("Remove", about), () => change(() => api("/services/action", { project: s.project, name: s.name, action: "remove" })), s.source === "repo" ? "Delete its files for good?" : undefined));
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
  if (isWatched(s)) {
    const out = el("pre", "", watched.text || "(no output yet)");
    out.tabIndex = 0;
    out.setAttribute("aria-label", `Output of ${s.name}`);
    box.append(out, ...(watched.runs ?? []).map((r) => pastRun(r, about)));
  }
  return box;
}

const isWatched = (s) => watched?.project === s.project && watched.name === s.name;

/** One start of a service, with its output once it is unfolded. */
function pastRun(r, about) {
  const d = el("details", "past"), { past, project, name } = watched;
  d.dataset.id = r.id;
  d.open = r.id in past;
  d.append(el("summary", "", `Started ${when(r.started)}: ${r.ended ? r.how : "running"}`));
  if (d.open) { const out = el("pre", "", past[r.id]); out.tabIndex = 0; out.setAttribute("aria-label", `Output of ${about} from ${when(r.started)}`); d.append(out); }
  d.ontoggle = () => { if (d.open === r.id in past) return; if (d.open) change(async () => { past[r.id] = (await api("/services/logs", { project, name, run: r.id })).text; }); else { delete past[r.id]; change(() => {}); } };
  return d;
}

const edit = (s, project) => shownPanel().attempt(async () => {
  // Those on other machines aren't here for a service.
  const places = (await listWorktrees(s?.project ?? project)).filter((w) => !w.machine);
  const item = s ? { ...s, devshell: s.devshell ? "yes" : "no" } : { project, name: "", description: "", script: "", health: "", interval: 30, ready_timeout: 60, stop_timeout: 10, worktree: "", devshell: "yes", notes: "" };
  const repo = s?.source === "repo";
  editItem(s ? `Edit service ${s.name}` : "New service", [
    { key: "name", label: "Name", required: true, fixed: !!s, hint: repo ? `It is in the repository: saving writes .agents/services/${s.name}, for you to commit. Comments in SERVICE.md are lost` : "Lowercase letters, digits and dashes" },
    { key: "script", label: "Script", type: "textarea", rows: 6, hint: "Runs in the foreground and doesn't end. Saving it here approves it" },
    { key: "health", label: "Health check", hint: "A command that succeeds while all is well. Empty: it is up while it runs" },
    { key: "description", label: "Description" },
    { key: "interval", label: "Seconds between checks", type: "number" },
    { key: "ready_timeout", label: "Seconds it may take to come up", type: "number" },
    { key: "stop_timeout", label: "Seconds it may take to stop", type: "number" },
    { key: "worktree", label: "Runs in", type: "select", options: [["", "The project's folder"], ...places.map((w) => [w.name, `The worktree ${w.name}`])] },
    { key: "devshell", label: "In the project's dev shell", type: "select", options: [["yes", "Yes, if it has one"], ["no", "No"]] },
    { key: "notes", label: "Notes for whoever repairs it", type: "textarea" },
  ], item, async ({ project, name, description, script, health, interval, ready_timeout, stop_timeout, worktree, devshell, notes }) => {
    await api("/services", { project, new: !s, was: s?.digest ?? "", service: { name, description, script, health, interval, ready_timeout, stop_timeout, worktree, devshell: devshell === "yes", notes } });
    await load();
  });
});

const FROM = [["person", "you"], ["agent", "an agent with an API token"], ["task", "another task"], ["cron", "a cron entry"], ["trigger", "a trigger, or its script"]];

function editLocking(project) {
  const l = lockingOf(project.id);
  editItem(`Locks of ${project.name}`, [
    { key: "known", label: "Known locks, one per line, with what each guards", type: "textarea", rows: 5, hint: "Such as deploy: the live site. Every task is told of them" },
    ...FROM.map(([key, who]) => ({ key: `on_busy.${key}`, label: `A lock is busy for a task started by ${who}`, type: "select", options: [["", key === "cron" || key === "trigger" ? "Don't start this time (usual)" : "Wait for it (usual)"], ...BUSY.slice(1)] })),
    { key: "merge_locks", label: "Held while a branch is merged into its base, one per line", type: "lines" },
    { key: "merge_on_busy", label: "When one of those is busy", type: "select", options: [["", "Wait for it, up to an hour (usual)"], ["fail", "Don't merge"]] },
  ], { on_busy: { person: "", agent: "", task: "", cron: "", trigger: "", ...l.on_busy }, merge_locks: l.merge_locks, merge_on_busy: l.merge_on_busy === "wait" ? "" : l.merge_on_busy, known: l.known.map((k) => (k.about ? `${k.name}: ${k.about}` : k.name)).join("\n") }, async (out) => {
    // A colon with a space after it, because names may have colons: global:staging
    const known = out.known.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => { const [name, ...about] = line.split(/:\s+/); return { name: name.trim(), about: about.join(": ") }; });
    await changeProject(project.id, { locking: { ...out, known } }, ["locking"]);
    await load();
  });
}

/** Everybody who holds or waits for a lock, and the known ones that are free. */
function lockRows(uses, project) {
  const locks = Map.groupBy(uses, (u) => JSON.stringify([u.project, u.name])), about = new Map();
  for (const k of lockingOf(project.id).known) {
    const key = JSON.stringify(k.name.startsWith("global:") ? ["", k.name.slice(7)] : [project.id, k.name]);
    about.set(key, k.about);
    if (!locks.has(key)) locks.set(key, []);
  }
  return [...locks].map(([key, all]) => {
    const [project, name] = JSON.parse(key), label = project ? `${name} in ${nameOf(project)}` : `${name}, for all projects`;
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", label), ...(about.get(key) ? [el("div", "note", about.get(key))] : []), ...(all.length ? [] : [el("div", "note", "Free")]), ...all.map((u) => {
      const line = el("div", "note", u.waits ? "Waiting: " : u.shared ? "Shared by " : "Held by ");
      line.append(u.task ? link(u.title, `task/${u.task}`) : u.title, `, for ${ago(u.since)}`);
      return line;
    }));
    row.append(text);
    if (all.some((u) => !u.waits)) row.append(sure(act("Release", `the lock ${label}`), () => change(() => api("/locks/release", { project, name })), "Release it anyway?"));
    return row;
  });
}

/** To go on with a task can be stopped again; what closes one or loses work has to be ticked. */
const ticked = (i) => ticks.get(i.id) ?? i.action === "resume";
const decideSwept = (i, accept) => api("/sweeper/decide", { id: i.id, accept, message: drafts.get(i.id) ?? i.message });

/** One that fails doesn't keep the others from being done. */
async function doTicked(items) {
  for (const i of items) try { problems.delete(i.id); await decideSwept(i, true); } catch (e) { problems.set(i.id, e.message); }
}

const ACTIONS = { close: "Close", resume: "Resume", drop_worktree: "Throw away the worktree of" };

function proposal(i) {
  const box = el("div", "ask"), what = `${ACTIONS[i.action]} "${i.title}"`, head = el("label", "check"), tick = el("input");
  tick.type = "checkbox"; tick.checked = ticked(i);
  tick.setAttribute("aria-label", `Tick ${what}`);
  tick.onchange = () => ticks.set(i.id, tick.checked);
  head.append(tick, ` ${what}?`);
  box.append(head, el("p", "note", [i.project && nameOf(i.project), i.state, i.action === "close" && "closed for good, with its subtasks", i.why].filter(Boolean).join(" · ")));
  if (problems.has(i.id)) box.append(el("p", "bad", problems.get(i.id)));
  if (i.action === "resume") {
    const label = el("label", "", "What to tell it"), message = el("textarea");
    message.value = drafts.get(i.id) ?? i.message;
    message.oninput = () => drafts.set(i.id, message.value);
    label.append(message);
    box.append(label);
  }
  const decide = (accept) => change(() => decideSwept(i, accept));
  box.append(...(i.action === "resume" ? [act("Do it", what, () => decide(true), "main")] : [sure(act("Do it", what, null, "main"), () => decide(true), `${ACTIONS[i.action].split(" ")[0]} for good?`)]), " ", act("Reject", what, () => decide(false)), " ", act("Open the task", what, () => openTask(i.task)));
  return box;
}

/** What a sweep closed by itself, and the way back. */
function closedRow(c) {
  const row = el("div", "item"), text = el("div");
  text.append(link(c.title, `task/${c.task}`), el("div", "note", [c.project && nameOf(c.project), c.state !== "stopped" && `now ${c.state}`, c.why].filter(Boolean).join(" · ")));
  if (c.superseded_by) { const p = el("div", "note", "Superseded by "); p.append(link(c.superseded_title || c.superseded_by, `task/${c.superseded_by}`)); text.append(p); }
  row.append(text, act("Bring back", `"${c.title}"`, () => change(() => api("/sweeper/reopen", { ids: [c.id] }))));
  return row;
}

function editSweeper(s) {
  editItem("The sweeper", [
    { key: "enabled", label: "Sweep by itself", type: "select", options: [["yes", "Yes"], ["no", "No"]] },
    { key: "expr", label: "When", required: true, hint: "Minute, hour, day, month, weekday. 0 9 * * 1 is Monday at 9" },
    { key: "tz", label: "In the time zone", hint: "Such as Europe/Vienna. Empty: this machine's" },
    { key: "close", label: "What it does with tasks that are superseded or no longer useful", type: "select", options: [["yes", "Close them, up to 10 a sweep"], ["no", "Only propose to close them"]], hint: "Closed ones are listed here and can be brought back; their worktrees stay" },
    { key: "older_than_days", label: "Tasks untouched for this many days", type: "number" },
    { key: "profile", label: "Model profile", type: "select", options: profileOptions("The default") },
    { key: "prompt", label: "More instructions", type: "textarea" },
  ], { tz: "", ...s, enabled: s.enabled ? "yes" : "no", close: s.close ? "yes" : "no" }, async (out) => { await api("/sweeper", { ...out, enabled: out.enabled === "yes", close: out.close === "yes" }); await load(); });
}

export const services = following(async (project) => {
  const { services, problems } = await api("/services");
  const w = watched, look = (run) => api("/services/logs", { project: w.project, name: w.name, run });
  if (w) {
    Object.assign(w, await look("").catch(() => ({ text: "It is gone.", runs: [] })));
    // That of a start that is over stays as it is.
    for (const r of w.runs) if (!r.ended && r.id in w.past) w.past[r.id] = (await look(r.id)).text;
  }
  return { services: services.filter((s) => s.service.project === project.id), problems: problems.filter((p) => p.startsWith(`${project.name}: `)), watched: structuredClone(watched) };
}, ({ services, problems }, project) => {
  const s = section("Services", button("New service", () => edit(null, project.id)));
  s.append(...services.map(serviceRow), ...problems.map((p) => el("p", "bad", p)));
  if (!services.length) s.append(el("p", "note", "None yet. A service is a command of a project that always runs: a dev server, a database, a worker. It is restarted when it fails, and repaired by a task when that doesn't help."));
  return s;
});

export const locks = following(async (project) => (await api("/locks")).filter((u) => !u.project || u.project === project.id), (uses, project) => {
  const s = section("Locks", button("Settings of the locks", () => editLocking(project))), rows = lockRows(uses, project);
  s.append(...(rows.length ? rows : [el("p", "note", "Nobody holds one. Tasks take named locks for what may not happen twice at a time, such as a deploy.")]));
  return s;
});

export const sweeper = following(() => api("/sweeper"), (sweeper) => {
  const s = section("The sweeper", button("Settings of the sweeper", () => editSweeper(sweeper.settings)), button("Sweep now", () => change(() => api("/sweeper/run", {})))), { last } = sweeper;
  s.append(el("p", "note", `Looks through old tasks that never finished. ${sweeper.settings.close ? "It closes what is superseded or no longer useful, and proposes what to do with the rest." : "It proposes what to do with them."} ${sweeper.next ? `Next: ${when(sweeper.next)}.` : "It is off."}`));
  if (last.at) { const p = el("p", "note", `Last: ${when(last.at)}${last.problem ? `, ${last.problem}` : ""} `); if (last.sweep) p.append(link("Its task", `task/${last.sweep}`)); s.append(p); }
  if (sweeper.closed.length) {
    s.append(el("h3", "", "Closed by the last sweep"), ...sweeper.closed.map(closedRow));
    if (sweeper.closed.length > 1) s.append(button("Bring all of them back", () => change(() => api("/sweeper/reopen", { ids: sweeper.closed.map((c) => c.id) }))));
  }
  if (sweeper.items.length) s.append(el("h3", "", "Proposed"), ...sweeper.items.map(proposal), sure(button("Do the ticked ones", null, "main"), () => change(() => doTicked(sweeper.items.filter(ticked))), () => (sweeper.items.some((i) => ticked(i) && i.action !== "resume") ? "Do them for good?" : "")));
  return s;
});
