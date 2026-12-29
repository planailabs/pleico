// Cron entries, triggers with webhooks, and git sync: a tab of the project for each.
import { api, button, el, following, link, section, sure } from "./core.js";
import { config, editItem, profileOptions } from "./settings.js";
import { BUSY, knownLocks } from "./services.js";
import { loadMachines, placesOf } from "./machines.js";

const YES_NO = [["yes", "Yes"], ["no", "No"]];
const OVERLAP = [["skip", "Skip the new one"], ["queue", "Let the new one wait"], ["parallel", "Run both"]];

/** Fields that say what a task does. A project's cron entries and triggers have them in common. */
const work = (project, def) => [
  { key: "title", label: "Title of the task", required: true },
  { key: "profile", label: "Model profile", type: "select", options: profileOptions("The usual one") },
  { key: "kind", label: "Kind of work", type: "select", options: [["", "The usual one"], ["-", "Any"], ...config.kinds.map((k) => k.name)] },
  { key: "state_json", label: "state.json its state machine begins with", type: "json", rows: 3, hint: 'Only for a kind of work with a state machine: a JSON object, such as {"repo": "owner/name"}' },
  { key: "overlap", label: "While the last task is still going", type: "select", options: OVERLAP, hint: "A paused task counts as going" },
  { key: "budget.tokens", label: "Budget: tokens", type: "number", hint: "0: the project's" },
  { key: "budget.cost", label: "Budget: $", type: "price", hint: "0: the project's" },
  { key: "budget.minutes", label: "Budget: minutes", type: "number", hint: "0: the project's" },
  { key: "skills", label: "Skills, one per line", type: "lines" },
  { key: "locks", label: "Locks its tasks need, one per line", type: "lines", hint: knownLocks(project.id) },
  { key: "on_busy", label: "When one of them is busy", type: "select", options: BUSY },
  ...(placesOf(project.id).length || def.machine ? [{ key: "machine", label: "Its tasks work on", type: "select", options: [["", "The machine where pleico runs"], ...placesOf(project.id)] }] : []),
];
const blankWork = () => ({ title: "", prompt: "", profile: "", kind: "", state_json: null, overlap: "skip", budget: { tokens: 0, cost: 0, minutes: 0 }, skills: [], locks: [], on_busy: "", machine: "" });
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// The form knows no checkboxes, so yes and no are a choice.
const withWords = (def, key) => ({ ...def, [key]: def[key] ? "yes" : "no" });
const withoutWords = (def, key) => ({ ...def, [key]: def[key] === "yes" });

/** `draft` is what a design proposes: `keep` gets what the user made of it, and nothing is saved. */
export function editCron(project, c, draft, keep) {
  const def = c || draft ? { ...blankWork(), ...(c?.def ?? draft) } : { ...blankWork(), expr: "0 7 * * 1-5", tz: zone(), catch_up: true };
  editItem(c ? `Edit ${def.title}` : `New cron entry in ${project.name}`, [
    { key: "expr", label: "When", required: true, hint: "Minute, hour, day, month, weekday: 0 7 * * 1-5 is 7:00 from Monday to Friday" },
    { key: "tz", label: "Time zone", required: true },
    ...work(project, def),
    { key: "catch_up", label: "Make up for a run missed while pleico was down", type: "select", options: YES_NO },
    { key: "prompt", label: "Prompt", type: "textarea", rows: 8, hint: "It counts as your own words when calls of the task are judged" },
  ], withWords(def, "catch_up"), async (out) => {
    const def = withoutWords(out, "catch_up");
    if (keep) return keep(def);
    await api("/crons", { project: project.id, id: c?.id ?? "", def });
    await redraw();
  }, keep && { save: "Keep the changes" });
}

export function editTrigger(project, t, draft, keep) {
  const def = t || draft ? { ...blankWork(), ...(t?.def ?? draft.def) } : { ...blankWork(), description: "", mode: "poll", every: "5m", cron: "", tz: zone(), script: "", timeout: 60, devshell: true };
  editItem(t ? `Edit trigger ${t.name}` : `New trigger in ${project.name}`, [
    { key: "name", label: "Name", required: true, fixed: !!t, hint: t?.source === "repo" ? `It is in the repository: saving writes .agents/triggers/${t.name}, for you to commit. Comments in TRIGGER.md are lost` : "Lowercase letters, digits and dashes. It stays" },
    { key: "description", label: "What it is for" },
    { key: "mode", label: "Runs", type: "select", options: [["poll", "By itself, now and then"], ["watch", "All the time"], ["webhook", "When its webhook is called"]], hint: "All the time: an event counts as soon as its line is printed, and a script that ends is started again. It doesn't hold the locks, only its tasks do" },
    { key: "every", label: "Every", hint: "Now and then: 90s, 5m, 2h or 1d. All the time: the first pause before it is started again; empty is 5s" },
    { key: "cron", label: "Or at these times", hint: "Five cron fields; leave Every empty then" },
    { key: "tz", label: "Time zone", required: true },
    { key: "timeout", label: "Longest run, seconds", type: "number" },
    { key: "devshell", label: "In the project's dev shell", type: "select", options: YES_NO },
    ...work(project, def),
    { key: "script", label: "Script", type: "textarea", rows: 10, hint: 'Bash, or anything with a #! line. For each event it prints a line such as {"key":"812","vars":{"url":"…"}}; a key is taken once. An event may have a state_json of its own. A webhook\'s script gets {headers, body} on its standard input; without a script the body is the event' },
    { key: "prompt", label: "Prompt", type: "textarea", rows: 6, hint: "{{key}}, {{message}} and {{vars.url}} stand for what the event says. The prompt counts as your own words when calls of the task are judged, what the event says doesn't" },
  ], { ...withWords(def, "devshell"), name: t?.name ?? draft?.name ?? "" }, async (out) => {
    const { name, ...rest } = withoutWords(out, "devshell");
    if (keep) return keep(name, rest);
    await api("/triggers", { project: project.id, name, new: !t, was: t?.hash ?? "", def: rest });
    await redraw();
  }, keep && { save: "Keep the changes" });
}

const SETS = { every: "every", strategy: "the strategy", locks: "the locks", on_busy: "what happens when one is busy" };

function editSync(project, { settings: s, from_repo: file }) {
  const from = (key, hint) => (key in file ? `.agents/sync.md goes first and sets this to: ${file[key] || "nothing"}` : hint);
  editItem(`Sync ${s.place || "the folder"} of ${project.name}`, [
    { key: "enabled", label: "Keep it in sync with its remote", type: "select", options: YES_NO, hint: "Commits here are pushed without asking. Conflicts and uncommitted changes go to a task" },
    { key: "every", label: "Every", required: true, hint: from("every", "Such as 15m or 1h") },
    { key: "strategy", label: "When both sides moved on", type: "select", options: [["rebase", "Rebase onto the remote"], ["merge", "Merge the remote"], ["ff-only", "Stop and say so"]], hint: from("strategy") },
    { key: "remote", label: "Remote", hint: "Empty: the one the branch follows, else origin" },
    { key: "branch", label: "Branch there", hint: "Empty: the one the branch follows, else the same name" },
    { key: "locks", label: "Locks a round needs", hint: from("locks", `With commas. ${knownLocks(project.id)}`) },
    { key: "on_busy", label: "When one of them is busy", type: "select", options: [["", "Skip the round"], ["wait", "Wait for it"], ["fail", "Count the round as failed"]], hint: from("on_busy") },
    { key: "notes", label: "Notes for the task that sorts things out", type: "textarea", hint: "These count as your own words" },
  ], withWords(s, "enabled"), async (out) => { await api("/syncs", withoutWords(out, "enabled")); await redraw(); });
}

const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const by = (who) => (who.startsWith("task:") ? "made by a task" : who === "repo" ? "from the repository" : "");

function row(name, about, problem, ...buttons) {
  const box = el("div", "item"), text = el("div");
  text.append(el("strong", "", name), el("div", "note", about.filter(Boolean).join(" · ")));
  if (problem) text.append(el("div", "bad", problem));
  const all = el("span", "row-inline");
  for (const [label, run, final] of buttons.filter(Boolean)) {
    const act = () => shown().attempt(run), b = button(label, act);
    b.setAttribute("aria-label", `${label} ${name}`);
    if (final) sure(b, act, final === true ? undefined : final);
    all.append(b);
  }
  text.append(all);
  box.append(text);
  return box;
}

// What a redraw must not lose: whose runs are shown, with them, which of these are unfolded, and the
// secrets of webhooks that are shown, by the names of the triggers. `fresh`: of these the newest run
// unfolds by itself, once there is one.
let runs = new Map(), secrets = new Map(), unfolded = new Set(), fresh = new Set(), at = "";

/** The button for the last runs of something, which are shown under it until it is pressed again. */
const runsOf = (kind, name) => ["Runs", async () => {
  const key = `${kind} ${name}`;
  if (!runs.delete(key)) { runs.set(key, []); fresh.add(key); }
  await redraw();
}];

function showRuns(box, kind, name) {
  const all = runs.get(`${kind} ${name}`);
  if (!all) return;
  const list = el("div", "runs");
  for (const r of all) {
    const d = el("details");
    d.dataset.id = r.id;
    d.open = unfolded.has(r.id);
    d.ontoggle = () => { if (d.open) unfolded.add(r.id); else unfolded.delete(r.id); };
    d.append(el("summary", r.error ? "bad" : "", `${r.started ? when(r.started) : "Waiting"}: ${r.error || (r.ended ? "ok" : r.started ? "running" : r.waits ? `for the lock ${r.waits}` : "for a place")}`), el("pre", "", r.output || "(nothing printed)"));
    list.append(d);
  }
  if (!all.length) list.append(el("p", "note", "It hasn't run yet."));
  box.querySelector("div").append(list);
}

function drawCron(project, c) {
  const act = (action) => async () => { await api("/crons/action", { project: project.id, id: c.id, action }); await redraw(); };
  const box = row(c.def.title, [`${c.def.expr} (${c.def.tz})`, c.enabled ? `next ${when(c.next)}` : "switched off", c.last && `last ${when(c.last)}`, c.queued && "one waits", by(c.by)], c.problem,
    ["Edit", () => editCron(project, c)], ["Run now", act("run")], c.enabled ? ["Switch off", act("off")] : ["Switch on", act("on")], ["Remove", act("remove"), true]);
  if (c.task) box.querySelector(".note").append(" · ", taskLink(c.task, "last task"));
  return box;
}

const taskLink = (id, label) => link(label, `task/${id}`);

/** Asks whether a trigger may run, with all of it to read. `change` does what was decided and draws again. */
export function askTrigger(project, t, change) {
  const ask = el("div", "ask");
  const { script, prompt, ...rest } = t.def;
  ask.append(el("p", "", `Allow ${t.name} to run? The script runs with your rights, and the prompt counts as your own words. Files that the script calls aren't shown here.`),
    el("pre", "", script || "(no script: each call of the webhook starts a task)"), el("p", "note", "Prompt"), el("pre", "", prompt),
    el("p", "note", "Settings"), el("pre", "", Object.entries(rest).filter(([, v]) => v !== "" && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("\n")));
  const act = (action, more) => () => change(() => api("/triggers/action", { project, name: t.name, action, ...more }));
  ask.append(button("Allow exactly this", act("allow", { hash: t.hash }), "main"), " ", button("Don't run it", act("deny", { hash: t.hash })));
  return ask;
}

function drawTrigger(project, t) {
  const d = t.def, send = (action, more) => api("/triggers/action", { project: project.id, name: t.name, action, ...more });
  const act = (action, more) => async () => { await send(action, more); await redraw(); };
  const hook = d.mode === "webhook", watch = d.mode === "watch", repo = t.source === "repo";
  const box = row(t.name, [d.description, hook ? "webhook" : watch ? "watches all the time" : d.every ? `every ${d.every}` : `${d.cron} (${d.tz})`, !t.enabled && "switched off", !hook && t.enabled && !t.waits && (watch && t.next <= Date.now() ? "on" : `${watch ? "starts again" : "next"} ${when(t.next)}`), t.last && `last ${watch ? "ended " : ""}${when(t.last)}`, by(t.by)],
    t.problem && `${t.failures > 1 ? `${t.failures} times in a row: ` : ""}${t.problem}`,
    ["Edit", () => editTrigger(project, t)], !hook && !t.waits && !(watch && t.next <= Date.now()) && ["Run now", act("run")], runsOf("trigger", t.name),
    hook && ["Address and secret", async () => { secrets.set(t.name, (await send("secret")).secret); await redraw(); }], t.enabled ? ["Switch off", act("off")] : ["Switch on", act("on")], repo ? ["Move to pleico", act("db")] : ["Move to the repository", act("repo")], ["Remove", act("remove"), repo ? "Delete its files for good?" : true]);
  if (/^c\d/.test(t.repair)) box.querySelector(".note").append(" · ", taskLink(t.repair, "a task looks at it"));
  if (hook && secrets.has(t.name)) showSecret(box, project, t, send);
  showRuns(box, "trigger", t.name);
  if (t.waits) box.querySelector("div").append(askTrigger(project.id, t, (f) => shown().attempt(async () => { await f(); await redraw(); })));
  return box;
}

function showSecret(box, project, t, send) {
  const s = el("div", "secret"), own = el("form", "row-inline"), text = el("input");
  text.setAttribute("aria-label", "A secret that the sender has already"); text.placeholder = "Or one that the sender has already"; text.required = true; text.minLength = 8;
  own.append(text, el("button", "", "Use this"));
  const renew = async (more) => { secrets.set(t.name, (await send("new-secret", more)).secret); await redraw(); };
  own.onsubmit = (ev) => { ev.preventDefault(); shown().attempt(() => renew({ secret: text.value.trim() })); };
  s.append(el("p", "note", "POST to this address. The secret goes into the webhook settings of GitHub or GitLab, or into a header Authorization: Bearer."),
    el("pre", "", `${location.origin}/hook/${project.id}/${t.name}\n${secrets.get(t.name)}`),
    sure(button("New secret"), () => shown().attempt(() => renew()), "Make the old one useless?"), " ", button("Hide", () => { secrets.delete(t.name); redraw(); }), own);
  box.querySelector("div").append(s);
}

const STATUS = { ok: "in sync", waiting: "waits for a lock", waiting: "waits", skipped: "skipped", fixing: "a task is at it", stuck: "stuck", error: "failed" };

function drawSync(project, x) {
  const { settings: s, branch, problem, running, from_repo: file } = x, now = { ...s, ...file };
  const name = s.place ? `Worktree ${s.place}` : "Folder", bad = s.status === "error" || s.status === "stuck";
  const box = row(name, [branch, s.enabled ? `every ${now.every}, ${now.strategy}` : "not synced", running ? "syncing" : s.status && STATUS[s.status], s.last_ok && `last in sync ${when(s.last_ok)}`, !bad && s.message], [bad && s.message, problem].filter(Boolean).join(" "),
    ["Edit", () => editSync(project, x)], ["Sync now", async () => { await api("/syncs/run", { project: project.id, place: s.place }); await redraw(); }], runsOf("sync", s.place));
  if (Object.keys(file).length) box.querySelector(".note").after(el("div", "note", `.agents/sync.md there goes first. It sets ${Object.entries(file).map(([k, v]) => (k === "notes" ? "more notes for the task" : `${SETS[k]} to ${v || "nothing"}`)).join(", ")}`));
  showRuns(box, "sync", s.place);
  if (s.fixer) box.querySelector(".note").append(" · ", taskLink(s.fixer, "its task"));
  return box;
}

const part = (title, about, add, items) => following(async (project) => {
  if (at !== project.id) { at = project.id; runs = new Map(); secrets = new Map(); }
  const [p] = await Promise.all([api(`/automation/${project.id}`), loadMachines(), ...[...runs.keys()].map(async (key) => { const [, kind, name] = /^(\w+) (.*)$/.exec(key), all = await api("/automation/runs", { project: project.id, kind, name }); if (!runs.has(key)) return; runs.set(key, all); if (all.length && fresh.delete(key)) unfolded.add(all[0].id); })]);
  return { p, runs: [...runs], secrets: [...secrets] };
}, ({ p }, project) => {
  const s = section(title, ...add(project));
  s.append(...p.problems.map((x) => el("p", "bad", x)), ...items(p));
  if (s.childNodes.length === 1) s.append(el("p", "note", about));
  return s;
}, 2000, 0);

export const crons = part("Tasks by the clock", "None yet. An entry starts a task at certain times, such as every morning.", (p) => [button("New cron entry", () => editCron(p))], (p) => p.crons.map((c) => drawCron(p, c)));
export const triggers = part("Triggers", "None yet. A trigger starts tasks from what a script finds, or when a webhook is called.", (p) => [button("New trigger", () => editTrigger(p))], (p) => p.triggers.map((t) => drawTrigger(p, t)));
export const syncs = part("Git sync", "The folder isn't in a git repository, so there is nothing to keep in sync.", () => [], (p) => p.syncs.map((x) => drawSync(p, x)));

/** The one of them that is on the page. */
const shown = () => [crons, triggers, syncs].find((p) => p.box.isConnected) ?? crons;
const redraw = () => shown().refresh();
