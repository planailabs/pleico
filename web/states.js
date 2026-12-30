// State machines: the functions that decide how the tasks of a kind of work go on. Listed, written, tried
// on a conversation, and allowed.
import { addPage, api, button, el, fill, go, link, pretty, section, sure } from "./core.js";
import { diffView, unified } from "./diff.js";
import { config, editForm } from "./settings.js";
import { ago, loadTasks, nameOf, tasks } from "./tasks.js";

const EXAMPLE = `export default function next({ state, context }) {
  switch (state.name) {
    case "start":
      return { name: "fix", system: "You fix the problem completely, with a test." };
    case "fix":
      if (!context.last.finished) return state; // still working
      return { name: "review", context: "critic", system: "You look for what is wrong. Say LGTM if nothing is.", tools: ["read_*", "search", "shell"], input: context.last.text };
    case "review":
      if (!context.last.finished) return state;
      if (context.last.text.includes("LGTM")) return { done: true };
      state.json.rounds = (state.json.rounds ?? 0) + 1;
      if (state.json.rounds > 5) return { failed: "The reviewer still isn't content after five rounds." };
      return { name: "fix", context: "main", input: context.last.text };
  }
}
`;

const named = (b, label) => { b.setAttribute("aria-label", label); return b; };
const usedBy = (m) => (m.kinds.length ? `The kind${m.kinds.length === 1 ? "" : "s"} ${m.kinds.join(", ")} go${m.kinds.length === 1 ? "es" : ""} by it` : "No kind of work goes by it yet");

/** Asks whether a task's script may run, with all of it to read. `change` does what was decided and draws again. */
export function askMachine(m, change) {
  const ask = el("div", "ask"), by = /^task:(.+)/.exec(m.made_by)?.[1], about = el("p", "note", m.description);
  if (by) about.append(m.description ? " · " : "", link("The task that wrote it", `task/${by}`));
  ask.append(el("p", "", `Allow the script of ${m.name}? It decides how tasks go on, and what it tells the model steers them. The calls that it makes are approved like the model's.`), about, el("p", "note", `${usedBy(m)}. ${m.allowed ? "Until you decide, new tasks go by the script you allowed before." : "It doesn't run before you allow it."}`));
  if (m.allowed) {
    const whole = el("details");
    whole.append(el("summary", "", "The whole new script"), el("pre", "", m.script));
    ask.append(el("p", "", "What changed since the script you allowed:"), diffView(unified("script", m.allowed, m.script)), whole);
  } else ask.append(el("pre", "", m.script));
  const row = el("div", "row-inline");
  row.append(button("Allow exactly this", () => change(() => api("/state-machines/action", { name: m.name, action: "allow", hash: m.hash })), "main"));
  if (m.allowed) row.append(sure(button("Keep the one before"), () => change(() => api("/state-machines", { name: m.name, description: m.description, script: m.allowed })), "Throw the new one away?"));
  else if (!m.kinds.length) row.append(sure(button("Remove it"), () => change(() => api("/state-machines/action", { name: m.name, action: "remove" })), "Remove it for good?"));
  ask.append(row);
  return ask;
}

async function drawList(box) {
  const alert = el("p", "bad"), body = el("div");
  alert.setAttribute("role", "alert");
  box.append(el("h1", "", "State machines"), el("p", "note", "A function of yours that decides before every request to the model how a task goes on: with which instructions, context, tools and model. Tasks go by it if their kind of work does."), alert, body);
  const draw = async () => {
    const machines = await api("/state-machines"), s = section("What there is", button("New state machine", () => go("state-machines/new"), "main"));
    s.append(...machines.flatMap((m) => {
      const row = el("div", "item"), text = el("div");
      text.append(el("strong", "", m.name), el("div", "", m.description), el("div", "note", usedBy(m)));
      row.append(text, named(button("Edit", () => go(`state-machines/edit/${m.name}`)), `Edit ${m.name}`), sure(named(button("Remove"), `Remove ${m.name}`), () => change(() => api("/state-machines/action", { name: m.name, action: "remove" }))));
      return m.waits ? [row, askMachine(m, change)] : [row];
    }));
    if (!machines.length) s.append(el("p", "note", "None yet. A new one begins with an example that fixes and reviews in turns."));
    const how = el("p", "note", "Which kind of work goes by which is chosen in the ");
    how.append(link("settings, under Kinds of work", "settings/models"), ".");
    body.replaceChildren(s, how);
  };
  const change = async (f) => {
    alert.textContent = "";
    try { await f(); } catch (e) { alert.textContent = e.message; }
    try { await draw(); } catch (e) { alert.textContent ||= e.message; }
  };
  await draw();
}

/** What a script would have made of a conversation, step by step. */
function drawTrial({ problem, steps, stayed, log }) {
  const box = el("div", "trial"), list = el("ol", "steps");
  if (problem) box.append(el("p", "bad", `The script has a mistake: ${problem}`));
  const requests = (n) => `${n} more request${n === 1 ? "" : "s"}`;
  for (const s of steps) {
    const li = el("li"), end = s.problem ? "a mistake" : s.failed ? "failed" : s.done ? "done" : s.to;
    li.append(el("strong", s.problem || s.failed ? "bad" : "", `${s.from} → ${end}`), el("span", "note", ` ${[s.to && `in the context ${s.context}`, s.stayed && `after ${requests(s.stayed)} in ${s.from}`].filter(Boolean).join(" · ")}`));
    if (s.problem || s.failed || s.report) li.append(el("div", s.report ? "" : "bad", s.problem || s.failed || `Report: ${s.report}`));
    if (s.input) li.append(el("div", "note", "The model would have been told:"), el("pre", "", s.input));
    for (const c of s.calls) li.append(el("div", "note", `It would have called ${c.name}:`), el("pre", "", pretty(c.input, "_reason")));
    list.append(li);
  }
  if (steps.length) box.append(list);
  const last = steps.at(-1);
  if (!problem && !(last && (last.done || last.failed || last.problem))) box.append(el("p", "note", last ? `${stayed ? `After ${requests(stayed)} in it, it` : "It"} would still be in ${last.to}.` : "It would have stayed in its first state."));
  if (log.length) box.append(el("div", "note", "Its log:"), el("pre", "", log.join("\n")));
  return box;
}

async function drawEditor(box, name) {
  const [machines] = await Promise.all([api("/state-machines"), loadTasks()]), old = machines.find((m) => m.name === name);
  if (name && !old) throw new Error(`There is no state machine called ${name}.`);
  const ways = el("p");
  ways.append(link("All state machines", "state-machines"), " · ", link("What the function gets and returns", "docs/pleico-state-machines"));
  box.append(el("h1", "", name ? `State machine ${name}` : "New state machine"), ways);
  if (old) box.append(el("p", "note", `${usedBy(old)}. A task keeps the script that it began with.`));
  if (old?.waits) box.append(el("p", "warning", "A task wrote this script, and you haven't allowed it yet. Saving allows it as it is in the field."));
  const s = section("The script"), form = editForm([
    { key: "name", label: "Name", required: true, fixed: !!old, hint: "Lowercase letters, digits and dashes. It stays" },
    { key: "description", label: "What it is for" },
    { key: "script", label: "Script", type: "code", rows: 24, required: true, hint: "JavaScript with export default function next({ state, context, contexts, results, task })" },
  ], old ?? { name: "", description: "", script: EXAMPLE }, async (out) => {
    if (!old && machines.some((m) => m.name === out.name)) throw new Error(`There already is a state machine called ${out.name}.`);
    await api("/state-machines", { name: out.name, description: out.description, script: out.script });
    if (!old) { go(`state-machines/edit/${out.name}`); return ""; }
    box.querySelector(".warning")?.remove();
    return "Saved and allowed. New tasks go by it.";
  }, "Save and allow");
  form.querySelector("button.main").before(el("p", "note", "Saving allows the script: tasks whose kind of work goes by it run it from then on."));
  s.append(form);

  const t = section("Try it"), row = el("div", "row-inline"), select = el("select"), alert = el("p", "bad"), out = el("div");
  alert.setAttribute("role", "alert"); out.setAttribute("aria-live", "polite");
  select.setAttribute("aria-label", "The task to try it on");
  const recent = tasks.filter((x) => x.state !== "new").sort((a, b) => b.last - a.last).slice(0, 50);
  t.append(el("p", "note", "Shows the states that the script in the field would have gone through in the conversation of a task, also before you save it. Nothing is done: no model is asked, no call is made. There is no fetch, so a script that needs it ends with a mistake here."));
  if (recent.length) {
    fill(select, recent.map((x) => [x.id, `${x.title}${x.project ? `, ${nameOf(x.project)}` : ""}, ${ago(x.last)} ago`]), recent[0].id);
    const run = button("Try the script", async () => {
      alert.textContent = "";
      const script = form.elements.script.value;
      if (!script.trim()) { alert.textContent = "The script is empty."; return; }
      run.disabled = true;
      try { out.replaceChildren(drawTrial(await api("/state-machines/try", { name: form.elements.name.value.trim(), script, task: select.value }))); } catch (e) { out.replaceChildren(); alert.textContent = e.message; } finally { run.disabled = false; }
    });
    row.append(select, run);
    t.append(row, alert, out);
  } else t.append(el("p", "note", "There is no task to try it on yet."));
  box.append(s, t);
}

addPage("state-machines", (box, what, name) => (what === "new" ? drawEditor(box) : what === "edit" ? drawEditor(box, name) : drawList(box)));

/** The state machine that a kind of work goes by; empty if the model decides. */
export const machineOf = (kind) => config.kinds.find((k) => k.name === kind)?.state_machine ?? "";
