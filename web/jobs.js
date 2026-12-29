// Background jobs and terminals of a task.
import { $, api, button, el, isAsking, keep, panel, redraw, sure } from "./core.js";
import { tasks } from "./tasks.js";
import { showLog, showTerminal } from "./live.js";

let chat = null, terminals = false, drawn = "", stop = () => {};
const unfolded = new Set(); // the jobs whose command is shown
const attempt = (f) => jobs.attempt(f);

function watch(id) {
  stop();
  const box = el("div");
  $("job-screen").replaceChildren(box);
  stop = (terminals ? showTerminal : showLog)(box, id, { attempt, title: (text) => { if ($("job-title")) $("job-title").textContent = text; }, ended: () => { if (!isAsking($("jobs-body"))) list(); } });
}

/** `quiet`: it looks by itself, so what is said on the page stays, also if this fails. */
async function list(quiet) {
  const look = () => api(`/chats/${chat}/jobs`), all = await (quiet === true ? look() : attempt(look));
  if (!all || !$("jobs-body")) return;
  const jobs = all.filter((j) => j.terminal === terminals), now = JSON.stringify(jobs);
  // Drawn anew, it would take the focus away.
  if (now === drawn && $("jobs-body").childNodes.length) return;
  drawn = now;
  redraw($("jobs-body"), ...jobs.reverse().map((j) => {
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", j.name), el("div", "note", `${j.terminal ? "terminal" : j.background ? "background job" : "the task waits for it"} · ${j.state}`));
    // The name of a command is only its beginning.
    if (!j.terminal) {
      const d = el("details"), key = j.id;
      d.dataset.id = key; d.open = unfolded.has(key);
      d.ontoggle = () => { if (d.open) unfolded.add(key); else unfolded.delete(key); };
      d.append(el("summary", "", "Command"), el("pre", "", j.script));
      text.append(d);
    }
    const act = (label, f) => { const b = button(label, f); b.setAttribute("aria-label", `${label} ${j.name}`); return b; };
    row.append(text, act("Show", () => watch(j.id)));
    if (j.state === "running" && !j.background) row.append(act("Move to background", () => attempt(async () => { await api(`/jobs/${j.id}/background`, {}); await list(); })));
    if (j.state === "running") row.append(sure(act("End"), () => attempt(async () => { await api(`/jobs/${j.id}/kill`, {}); await list(); })));
    return row;
  }));
  if (!jobs.length) $("jobs-body").append(el("p", "note", terminals ? "No terminals. The agent opens them for programs that need one, and you can open some of your own." : "Nothing runs or ran in the background."));
}

const jobs = panel(async (body) => {
  stop();
  const row = el("div", "row-inline");
  if (terminals) row.append(button("New terminal", () => attempt(async () => { const { id } = await api(`/chats/${chat}/terminal`, {}); await list(); watch(id); }), "main"));
  row.append(button("Refresh", () => list()));
  body.replaceChildren(row, $("jobs-view").content.cloneNode(true));
  drawn = "";
  await list();
  // Another machine says what it has only when somebody asks, and the answer is there the next time.
  const view = $("jobs-view-body");
  if (tasks.find((t) => t.id === chat)?.machine && view) { setTimeout(() => { if (view.isConnected && !isAsking(view)) list(true).catch(() => {}); }, 400); keep(view, 3000, () => list(true)); }
});

/** A task's commands and background jobs, or its terminals. */
export function showJobs(box, id, wanted) { chat = id; terminals = wanted; return jobs.show(box); }
