// Cron entries, triggers with webhooks, and git sync: one dialog with what each project does by itself.
import { $, api, button, el, place } from "./core.js";
import { config, editItem } from "./settings.js";
import { select } from "./chat.js";

const YES_NO = [["yes", "Yes"], ["no", "No"]];
const OVERLAP = [["skip", "Skip the new one"], ["queue", "Let the new one wait"], ["parallel", "Run both"]];

/** Fields that say what a task does. A project's cron entries and triggers have them in common. */
const work = () => [
  { key: "title", label: "Title of the task", required: true },
  { key: "profile", label: "Model profile", type: "select", options: [["", "The usual one"], ...config.profiles.map((p) => p.name)] },
  { key: "kind", label: "Kind of work", type: "select", options: [["", "Any"], ...config.kinds.map((k) => k.name)] },
  { key: "overlap", label: "While the last task is still going", type: "select", options: OVERLAP, hint: "A paused task counts as going" },
  { key: "budget.tokens", label: "Budget: tokens", type: "number", hint: "0: the project's" },
  { key: "budget.cost", label: "Budget: $", type: "price", hint: "0: the project's" },
  { key: "budget.minutes", label: "Budget: minutes", type: "number", hint: "0: the project's" },
  { key: "skills", label: "Skills, one per line", type: "lines" },
];
const blankWork = () => ({ title: "", prompt: "", profile: "", kind: "", overlap: "skip", budget: { tokens: 0, cost: 0, minutes: 0 }, skills: [] });
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// The form knows no checkboxes, so yes and no are a choice.
const withWords = (def, key) => ({ ...def, [key]: def[key] ? "yes" : "no" });
const withoutWords = (def, key) => ({ ...def, [key]: def[key] === "yes" });

function editCron(project, c) {
  const def = c?.def ?? { ...blankWork(), expr: "0 7 * * 1-5", tz: zone(), catch_up: true };
  editItem(c ? `Edit ${def.title}` : `New cron entry in ${project.name}`, [
    { key: "expr", label: "When", required: true, hint: "Minute, hour, day, month, weekday: 0 7 * * 1-5 is 7:00 from Monday to Friday" },
    { key: "tz", label: "Time zone", required: true },
    ...work(),
    { key: "catch_up", label: "Make up for a run missed while pleico was down", type: "select", options: YES_NO },
    { key: "prompt", label: "Prompt", type: "textarea", rows: 8, hint: "It counts as your own words when calls of the task are judged" },
  ], withWords(def, "catch_up"), async (out) => { await api("/crons", { project: project.id, id: c?.id ?? "", def: withoutWords(out, "catch_up") }); await page.refresh(); });
}

function editTrigger(project, t) {
  const def = t?.def ?? { ...blankWork(), description: "", mode: "poll", every: "5m", cron: "", tz: zone(), script: "", timeout: 60, devshell: true };
  editItem(t ? `Edit trigger ${t.name}` : `New trigger in ${project.name}`, [
    { key: "name", label: "Name", required: true, fixed: !!t, hint: "Lowercase letters, digits and dashes. It stays" },
    { key: "description", label: "What it is for" },
    { key: "mode", label: "Runs", type: "select", options: [["poll", "By itself"], ["webhook", "When its webhook is called"]] },
    { key: "every", label: "Every", hint: "By itself: 90s, 5m, 2h or 1d" },
    { key: "cron", label: "Or at these times", hint: "Five cron fields; leave Every empty then" },
    { key: "tz", label: "Time zone", required: true },
    { key: "timeout", label: "Longest run, seconds", type: "number" },
    { key: "devshell", label: "In the project's dev shell", type: "select", options: YES_NO },
    ...work(),
    { key: "script", label: "Script", type: "textarea", rows: 10, hint: 'Bash, or anything with a #! line. For each event it prints a line such as {"key":"812","vars":{"url":"…"}}; a key is taken once. A webhook\'s script gets {headers, body} on its standard input; without a script the body is the event' },
    { key: "prompt", label: "Prompt", type: "textarea", rows: 6, hint: "{{key}}, {{message}} and {{vars.url}} stand for what the event says. The prompt counts as your own words when calls of the task are judged, what the event says doesn't" },
  ], { ...withWords(def, "devshell"), name: t?.name ?? "" }, async (out) => {
    const { name, ...rest } = withoutWords(out, "devshell");
    await api("/triggers", { project: project.id, name, new: !t, def: rest });
    await page.refresh();
  });
}

function editSync(project, s) {
  editItem(`Sync ${s.place || "the folder"} of ${project.name}`, [
    { key: "enabled", label: "Keep it in sync with its remote", type: "select", options: YES_NO, hint: "Commits here are pushed without asking. Conflicts and uncommitted changes go to a task" },
    { key: "every", label: "Every", required: true, hint: "Such as 15m or 1h" },
    { key: "strategy", label: "When both sides moved on", type: "select", options: [["rebase", "Rebase onto the remote"], ["merge", "Merge the remote"], ["ff-only", "Stop and say so"]] },
    { key: "remote", label: "Remote", hint: "Empty: the one the branch follows, else origin" },
    { key: "branch", label: "Branch there", hint: "Empty: the one the branch follows, else the same name" },
    { key: "notes", label: "Notes for the task that sorts things out", type: "textarea", hint: "These count as your own words" },
  ], withWords(s, "enabled"), async (out) => { await api("/syncs", withoutWords(out, "enabled")); await page.refresh(); });
}

const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const by = (who) => (who.startsWith("task:") ? "made by a task" : who === "repo" ? "from the repository" : "");

function row(name, about, problem, ...buttons) {
  const box = el("div", "item"), text = el("div");
  text.append(el("strong", "", name), el("div", "note", about.filter(Boolean).join(" · ")));
  if (problem) text.append(el("div", "bad", problem));
  const all = el("span", "row-inline");
  for (const [label, run] of buttons.filter(Boolean)) {
    const b = button(label, () => page.attempt(run));
    b.setAttribute("aria-label", `${label} ${name}`);
    all.append(b);
  }
  text.append(all);
  box.append(text);
  return box;
}

/** What happened in the last runs, under the entry whose button was pressed. */
async function showRuns(at, project, kind, name) {
  const runs = await api("/automation/runs", { project, kind, name });
  at.querySelector(".runs")?.remove();
  const box = el("div", "runs");
  for (const r of runs) {
    const d = el("details");
    d.append(el("summary", r.error ? "bad" : "", `${r.started ? when(r.started) : "Waiting"}: ${r.error || (r.ended ? "ok" : "running")}`), el("pre", "", r.output || "(nothing printed)"));
    box.append(d);
  }
  if (!runs.length) box.append(el("p", "note", "It hasn't run yet."));
  box.querySelector("details")?.setAttribute("open", "");
  at.querySelector("div").append(box);
}

function drawCron(project, c) {
  const act = (action) => async () => { await api("/crons/action", { project: project.id, id: c.id, action }); await page.refresh(); };
  const box = row(c.def.title, [`${c.def.expr} (${c.def.tz})`, c.enabled ? `next ${when(c.next)}` : "switched off", c.last && `last ${when(c.last)}`, c.queued && "one waits", by(c.by)], c.problem,
    ["Edit", () => editCron(project, c)], ["Run now", act("run")], c.enabled ? ["Switch off", act("off")] : ["Switch on", act("on")], ["Remove", act("remove")]);
  if (c.task) box.querySelector(".note").append(" · ", taskLink(c.task, "last task"));
  return box;
}

function taskLink(id, label) {
  const a = el("a", "", label);
  a.href = `#${id}`;
  a.onclick = (ev) => { ev.preventDefault(); page.dialog.close(); select(id); };
  return a;
}

function drawTrigger(project, t) {
  const d = t.def, send = (action, more) => api("/triggers/action", { project: project.id, name: t.name, action, ...more });
  const act = (action, more) => async () => { await send(action, more); await page.refresh(); };
  const hook = d.mode === "webhook", repo = t.source === "repo";
  const box = row(t.name, [d.description, hook ? "webhook" : d.every ? `every ${d.every}` : `${d.cron} (${d.tz})`, !t.enabled && "switched off", !hook && t.enabled && !t.waits && `next ${when(t.next)}`, t.last && `last ${when(t.last)}`, by(t.by)],
    t.problem && `${t.failures > 1 ? `${t.failures} times in a row: ` : ""}${t.problem}`,
    !repo && ["Edit", () => editTrigger(project, t)], !hook && !t.waits && ["Run now", act("run")], ["Runs", () => showRuns(box, project.id, "trigger", t.name)],
    hook && ["Address and secret", async () => showSecret(box, project, t, await send("secret"), send)], t.enabled ? ["Switch off", act("off")] : ["Switch on", act("on")], !repo && ["Remove", act("remove")]);
  if (/^c\d/.test(t.repair)) box.querySelector(".note").append(" · ", taskLink(t.repair, "a task looks at it"));
  if (t.waits) {
    const ask = el("div", "ask");
    const { script, prompt, ...rest } = d;
    ask.append(el("p", "", `Allow ${t.name} to run? The script runs with your rights, and the prompt counts as your own words. Files that the script calls aren't shown here.`),
      el("pre", "", script || "(no script: each call of the webhook starts a task)"), el("p", "note", "Prompt"), el("pre", "", prompt),
      el("p", "note", "Settings"), el("pre", "", Object.entries(rest).filter(([, v]) => v !== "" && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("\n")));
    const allow = button("Allow exactly this", () => page.attempt(act("allow", { hash: t.hash })), "main");
    ask.append(allow);
    box.querySelector("div").append(ask);
  }
  return box;
}

function showSecret(box, project, t, { secret }, send) {
  box.querySelector(".secret")?.remove();
  const s = el("div", "secret");
  s.append(el("p", "note", "POST to this address. The secret goes into the webhook settings of GitHub or GitLab, or into a header Authorization: Bearer."),
    el("pre", "", `${location.origin}/hook/${project.id}/${t.name}\n${secret}`),
    button("New secret", () => page.attempt(async () => showSecret(box, project, t, await send("new-secret"), send))));
  box.querySelector("div").append(s);
}

const STATUS = { ok: "in sync", skipped: "skipped", fixing: "a task is at it", stuck: "stuck", error: "failed" };

function drawSync(project, { settings: s, branch, problem, running }) {
  const name = s.place ? `Worktree ${s.place}` : "Folder", bad = s.status === "error" || s.status === "stuck";
  const box = row(name, [branch, s.enabled ? `every ${s.every}, ${s.strategy}` : "not synced", running ? "syncing" : s.status && STATUS[s.status], s.last_ok && `last in sync ${when(s.last_ok)}`, !bad && s.message], [bad && s.message, problem].filter(Boolean).join(" "),
    ["Edit", () => editSync(project, s)], ["Sync now", async () => { await api("/syncs/run", { project: project.id, place: s.place }); await page.refresh(); }], ["Runs", () => showRuns(box, project.id, "sync", s.place)]);
  if (s.fixer) box.querySelector(".note").append(" · ", taskLink(s.fixer, "its task"));
  return box;
}

const page = place("Automation", async (body) => {
  const all = await api("/automation");
  count(all);
  body.replaceChildren(...all.map((p) => {
    const s = el("section"), head = el("header"), adds = el("span", "row-inline");
    adds.append(button("New cron entry", () => editCron(p)), button("New trigger", () => editTrigger(p)));
    head.append(el("h3", "", p.name), adds);
    s.append(head, ...p.problems.map((x) => el("p", "bad", x)));
    const part = (title, items) => { if (items.length) s.append(el("p", "note", title), ...items); };
    part("By the clock", p.crons.map((c) => drawCron(p, c)));
    part("Triggers", p.triggers.map((t) => drawTrigger(p, t)));
    part("Git sync", p.syncs.map((x) => drawSync(p, x)));
    return s;
  }));
  if (!all.length) body.append(el("p", "note", "There are no projects yet. A project can start tasks by the clock or from what a script or a webhook reports, and keep its folder in sync with its remote."));
});

// The sidebar says when something waits to be allowed: a trigger can come with a git pull.
const opener = $("places").lastChild;
function count(all) {
  const n = all.flatMap((p) => p.triggers).filter((t) => t.waits && t.enabled).length;
  opener.textContent = n ? `Automation (${n} to allow)` : "Automation";
}
const look = async () => { try { count(await api("/automation")); } catch { /* the server restarts now and then */ } };
look();
setInterval(() => { if (!document.hidden && !page.dialog.open) look(); }, 30000);
