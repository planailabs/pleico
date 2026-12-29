// Starting a task: the quick prompt, and the New task tab of a project.
import { addPage, api, button, el, fill, go, readObject } from "./core.js";
import { config } from "./settings.js";
import { projects } from "./projects.js";
import { listWorktrees } from "./worktrees.js";
import { BUSY } from "./services.js";
import { designForm, templateForm } from "./library.js";
import { isPlanner } from "./goals.js";
import { machineOf } from "./states.js";
import { dictation } from "./dictate.js";
import { loadMachines, placesOf } from "./machines.js";

const LIMITS = [
  ["tokens", "Tokens", [["200k", 200e3], ["1M", 1e6], ["5M", 5e6], ["20M", 20e6]]],
  ["cost", "Cost in $", [["0.50", 0.5], ["2", 2], ["10", 10], ["50", 50]]],
  ["minutes", "Minutes", [["15 min", 15], ["1 h", 60], ["4 h", 240], ["1 d", 1440]]],
];
const KEPT = "pleico-quick";
const labeled = (text, input) => { const l = el("label", "", text); l.append(input); return l; };
const input = (name, more = {}) => Object.assign(el("input"), { name, ...more });
const select = (name) => Object.assign(el("select"), { name });

/** Rows of buttons for the limits, and what is chosen; 0 is the project's own, and -1 none at all. */
function limits(chosen, ownOf) {
  const box = el("div"), out = { tokens: 0, cost: 0, minutes: 0, ...chosen };
  const draw = () => box.replaceChildren(...LIMITS.map(([key, label, presets]) => {
    const row = el("div", "limit"), other = input(key, { type: "number", min: 0, step: key === "cost" ? "any" : 1, placeholder: "Other" });
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", `Limit: ${label}`);
    const pick = (name, value) => { const b = button(name, () => { out[key] = value; draw(); }); b.setAttribute("aria-pressed", out[key] === value); return b; };
    // What was kept from another project may mean nothing here.
    if (out[key] < 0 && !ownOf(key)) out[key] = 0;
    if (out[key] > 0 && !presets.some(([, v]) => v === out[key])) other.value = out[key];
    other.setAttribute("aria-label", `${label}, another limit`);
    other.oninput = () => { out[key] = Number(other.value); for (const b of row.querySelectorAll("button")) b.setAttribute("aria-pressed", false); };
    row.append(el("span", "", label), pick(ownOf(key) ? `The project's (${ownOf(key)})` : "No limit", 0), ...(ownOf(key) ? [pick("No limit", -1)] : []), ...presets.map(([name, v]) => pick(name, v)), other);
    return row;
  }));
  draw();
  return { box, out, draw };
}

/** Finds skills by name and description, and keeps the chosen ones as chips. */
function skillPicker() {
  const box = el("div"), find = input("find-skill", { type: "search", placeholder: "Look for skills to load" }), chips = el("div", "chips"), list = el("ul", "picks");
  let all = [], chosen = [];
  const draw = () => {
    chips.replaceChildren(...chosen.map((name) => { const b = button(`${name} ×`, () => { chosen = chosen.filter((c) => c !== name); draw(); }); b.setAttribute("aria-label", `Don't load ${name}`); return b; }));
    const wanted = find.value.trim().toLowerCase();
    const found = wanted ? all.filter((s) => !chosen.includes(s.name) && `${s.name} ${s.description}`.toLowerCase().includes(wanted)).slice(0, 20) : [];
    list.hidden = !found.length;
    list.replaceChildren(...found.map((s) => { const li = el("li"); li.append(button(`${s.name}: ${s.description.slice(0, 140)}`, () => { chosen.push(s.name); find.value = ""; draw(); find.focus(); })); return li; }));
  };
  find.oninput = draw;
  find.onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); list.querySelector("button")?.click(); } };
  box.append(labeled("Skills", find), chips, list);
  return { box, get: () => chosen, set: (skills) => { all = skills; chosen = chosen.filter((c) => all.some((s) => s.name === c)); box.hidden = !all.length; draw(); } };
}

/** The form for a new task. `fixed` is the project it is for; without one it can be chosen, starting from `project`. */
export async function newTask(box, { fixed, project: first, template }) {
  let kept = {};
  try { kept = JSON.parse(localStorage.getItem(KEPT) ?? "{}"); } catch { /* as if there was nothing */ }
  const form = el("form"), grid = el("div", "grid"), alert = el("p", "bad"), fields = el("div");
  const project = select("project"), folder = input("workspace", { placeholder: "Leave empty for pleico's own source" }), worktree = select("worktree"), computer = select("machine"), title = input("title", { placeholder: "Empty: named after the prompt" }), from = select("template");
  const prompt = Object.assign(el("textarea"), { name: "prompt", rows: 7, required: true, placeholder: "What should be done?" });
  const kind = select("kind"), profile = select("profile"), review = select("review_profile"), locks = input("locks", { placeholder: "None, or such as deploy, db:shared" }), busy = select("on_busy"), known = el("div", "chips");
  const json = Object.assign(el("textarea"), { name: "state_json", className: "code", rows: 3, spellcheck: false, placeholder: '{"repo": "owner/name"}' }), jsonHint = el("span", "hint"), jsonLabel = labeled("state.json it begins with, if you like", json);
  jsonLabel.append(jsonHint);
  const ok = Object.assign(el("input"), { type: "checkbox", name: "goals_ok" }), okLabel = el("label", "check");
  okLabel.append(ok, " Start right away: the planner doesn't ask you before its goals are worked on");
  alert.setAttribute("role", "alert");
  fill(project, [["", "None, just a folder"], ...projects.map((p) => [p.id, p.name])], fixed ?? first ?? (projects.some((p) => p.id === kept.project) ? kept.project : projects[0]?.id ?? ""));
  fill(kind, [["", ""], ["-", "Any work"], ...config.kinds.map((k) => [k.name, k.description ? `${k.name}: ${k.description}` : k.name])]);
  fill(busy, BUSY);
  const named = () => locks.value.split(",").map((l) => l.trim()).filter(Boolean);
  fill(profile, [["", ""], ...config.profiles.map((p) => p.name)]);
  fill(review, [["", "The usual ones"], ...config.profiles.map((p) => p.name)]);

  const own = () => projects.find((p) => p.id === project.value), budget = limits(fixed ? {} : kept.budget, (key) => own()?.budget[key]), skills = skillPicker();
  const rows = { project: labeled("Project", project), folder: labeled("Folder to work in", folder), worktree: labeled("Works in", worktree), computer: labeled("Works on", computer), prompt: labeled("What to do", prompt), busy: labeled("When one of them is busy", busy) };
  const speak = dictation(prompt), said = el("div"), spoken = el("div", "row-inline dictate");
  spoken.append(speak.button, speak.status);
  said.append(rows.prompt, spoken);
  rows.prompt = said;
  let templates = [], filled = () => ({});
  const usual = () => own()?.kind || config.default_kind;
  const name = () => { kind.options[0].textContent = `The usual one (${usual() || "any work"})`; profile.options[0].textContent = `The default (${config.kinds.find((k) => k.name === (kind.value || usual()))?.profile || own()?.profile || config.default_profile})`;
    okLabel.hidden = !isPlanner(kind.value || templates[from.value]?.kind || usual());
    // Only a state machine has a use for it.
    const machine = machineOf(kind.value || templates[from.value]?.kind || usual());
    jsonLabel.hidden = !machine;
    jsonHint.textContent = `A JSON object for the state machine ${machine}`;
  };
  // Persistent worktrees are only where pleico runs.
  // A worktree is on its machine already.
  const place = () => { rows.worktree.hidden = worktree.options.length < 2 || !!computer.value; rows.computer.hidden = computer.options.length < 2 || (!rows.worktree.hidden && !!worktree.value); };
  worktree.onchange = place;
  const choose = async () => {
    const t = templates[from.value];
    // One that is for another project means that project.
    if (t?.project && t.project !== project.value && !fixed) { project.value = t.project; await load(t.name); return; }
    filled = templateForm(fields, t);
    if (t?.machine && [...computer.options].some((o) => o.value === t.machine)) computer.value = t.machine;
    place();
    rows.prompt.hidden = !!t; prompt.required = !t; name();
  };
  async function load(wanted) {
    const id = project.value;
    alert.textContent = "";
    rows.folder.hidden = !!id;
    worktree.replaceChildren();
    fill(computer, [["", "The machine where pleico runs"], ...placesOf(id)]);
    rows.computer.hidden = computer.options.length < 2;
    place();
    // The locks the project knows are a click away.
    known.replaceChildren(...(own()?.locking.known ?? []).map((k) => {
      const b = button(k.name, () => { const all = named(); locks.value = (all.includes(k.name) ? all.filter((l) => l !== k.name) : [...all, k.name]).join(", "); locks.oninput(); });
      b.title = k.about;
      return b;
    }));
    locks.oninput();
    name(); budget.draw();
    try {
      const [found, places, know] = await Promise.all([api("/templates", { id }), id ? listWorktrees(id).catch(() => []) : [], api("/knowledge", { id })]);
      if (id !== project.value) return;
      templates = found;
      fill(from, [["", "Nothing"], ...templates.map((t, i) => [String(i), `${t.name}${t.project && t.project !== id ? ` (${t.project})` : ""}: ${t.problem ? "broken" : t.description}`])]);
      const at = templates.findIndex((t) => t.name === wanted);
      if (at >= 0) from.value = String(at);
      if (places.length) { fill(worktree, [["", "The project's folder"], ...places.map((w) => [w.name, `${w.name} (${w.branch}${w.machine && `, on ${w.machine}`})${w.exclusive ? ", one task at a time" : ""}`])]); place(); }
      skills.set(know.skills);
      await choose();
    } catch (e) { alert.textContent = e.message; }
  }
  locks.oninput = () => { for (const b of known.children) b.setAttribute("aria-pressed", named().includes(b.textContent)); rows.busy.hidden = !locks.value.trim(); };
  from.onchange = choose; kind.onchange = name; project.onchange = () => load(); computer.onchange = place;

  grid.append(...(fixed ? [] : [rows.project]), rows.folder, rows.computer, rows.worktree, labeled("Start from a template", from), labeled("Title", title));
  const more = el("div", "grid"), row = el("div", "row-inline");
  more.append(labeled("Kind of work", kind), labeled("Model profile", profile), labeled("Another model for its critics and its merge review", review), labeled("Locks it needs before it starts", locks), rows.busy);
  row.append(el("button", "main", "Start"), button("Design a prompt", () => designForm({ project: project.value, workspace: folder.value })));
  form.append(grid, fields, rows.prompt, more, jsonLabel, okLabel, known, budget.box, skills.box, alert, row);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    alert.textContent = "";
    try {
      const state_json = jsonLabel.hidden ? null : readObject(json.value, "state.json");
      const { id } = await api("/chats", {
        prompt: prompt.value, ...filled(), title: title.value, project: project.value, workspace: folder.value, worktree: rows.worktree.hidden ? "" : worktree.value, machine: rows.computer.hidden ? "" : computer.value, kind: kind.value, profile: profile.value, review_profile: review.value,
        locks: named(), on_busy: busy.value, skills: skills.get(), state_json, goals_ok: !okLabel.hidden && ok.checked, budget: Object.fromEntries(Object.entries(budget.out).map(([k, v]) => [k, Math.max(v, 0)])), unlimited: Object.keys(budget.out).filter((k) => budget.out[k] < 0),
      });
      if (!fixed) try { localStorage.setItem(KEPT, JSON.stringify({ project: project.value, budget: budget.out })); } catch { /* only a convenience */ }
      go(`task/${id}`);
    } catch (e) { alert.textContent = e.message; }
  };
  await loadMachines().catch((e) => { alert.textContent = e.message; });
  box.append(form);
  await load(template);
}

addPage("quick", async (box, project, template) => {
  box.append(el("h1", "", "Quick prompt"));
  await newTask(box, { project: project === "-" ? "" : project, template });
});
