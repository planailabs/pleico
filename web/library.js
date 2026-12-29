// Prompt templates, plugins, the designer, and pleico's own documentation.
import { addPage, api, button, el, fill, go, link, panel, section, tabs } from "./core.js";
import { markdown } from "./markdown.js";
import { config, editItem } from "./settings.js";
import { projects } from "./projects.js";
import { editCron, editTrigger } from "./automation.js";

const named = (b, label) => { b.setAttribute("aria-label", label); return b; };

function row(title, ...about) {
  const d = el("div", "item"), text = el("div");
  text.append(el("strong", "", title), ...about.filter(Boolean).map((a) => (typeof a === "string" ? el("div", "note", a) : a)));
  d.append(text);
  return d;
}

// --- Templates ---

/** Those that can be used in a project, or without one those for every project. */
export const templatePanel = panel(async (body, project = "") => {
  const templates = await api("/templates", { id: project });
  const s = section("Prompt templates", button("Design a prompt", () => designForm({ project })), button("New template", () => editTemplate({ id: 0, project, name: "", text: SAMPLE })));
  s.append(...templates.map((t) => {
    const r = row(t.name, t.description, [t.source, t.project && `only for ${t.project}`, t.fields.length && `fields: ${t.fields.map((f) => f.name).join(", ")}`].filter(Boolean).join(" · "), t.problem && el("div", "bad", `Can't be used: ${t.problem}`));
    if (!t.problem) r.append(named(button("Start", () => go(`quick/${t.project || project || "-"}/${encodeURIComponent(t.name)}`)), `Start template ${t.name}`));
    if (t.id) r.append(named(button("Edit", () => editTemplate(t)), `Edit template ${t.name}`), named(button("Remove", () => templatePanel.attempt(async () => { await api("/templates/remove", { id: t.id }); await templatePanel.refresh(); })), `Remove template ${t.name}`));
    return r;
  }));
  if (!templates.length) s.append(el("p", "note", "None yet. Keep one here, or put markdown files into .agents/templates of a project or your home folder."));
  body.replaceChildren(s);
});

const SAMPLE = `---
description: What it is for
title: "Fix {{job}}"
fields:
  - name: job
    label: Job name
    required: true
---
The CI job {{job}} fails. Find out why and fix it.
`;

function editTemplate(t) {
  editItem(t.id ? `Edit template ${t.name}` : "New template", [
    { key: "name", label: "Name", required: true, hint: "Letters, digits, - and _" },
    { key: "project", label: "Project", type: "select", options: [["", "Every project"], ...projects.map((p) => [p.id, p.name])] },
    { key: "text", label: "Template", type: "textarea", rows: 16, hint: "The front matter may have description, title, skills, locks, budget, profile, kind, project, worktree and fields. A field has name, label, type (text, multiline, select, checkbox), options, default and required" },
  ], { id: t.id, name: t.name, project: t.project, text: t.text }, async (out) => { await api("/templates/save", out); await templatePanel.refresh(); });
}

/** Shows the form of a template; the returned function reads what was filled in. */
export function templateForm(box, t) {
  box.replaceChildren();
  if (!t) return () => ({});
  if (t.problem) { box.append(el("p", "bad", `This template can't be used: ${t.problem}`)); return () => { throw new Error(`The template ${t.name} is broken: ${t.problem}`); }; }
  if (!t.fields.length) {
    const label = el("label", "", "Prompt"), text = el("textarea");
    text.dataset.field = "prompt"; text.rows = 8; text.value = t.prompt; text.required = true;
    label.append(text); box.append(label);
    return () => ({ template: t.name, prompt: text.value });
  }
  const inputs = t.fields.map((f) => {
    const label = el("label", "", (f.label || f.name) + (f.required ? " (needed)" : "")), input = el(f.kind === "select" ? "select" : f.kind === "multiline" ? "textarea" : "input");
    if (f.kind === "select") fill(input, f.required || f.preset ? f.options : [["", "(none)"], ...f.options], f.preset || (f.required ? f.options[0] : ""));
    else if (f.kind === "checkbox") { input.type = "checkbox"; input.checked = ["true", "yes"].includes(f.preset.toLowerCase()); }
    else input.value = f.preset;
    input.dataset.field = f.name;
    if (f.required && f.kind !== "checkbox") input.required = true;
    label.append(" ", input); box.append(label);
    return [f.name, input];
  });
  return () => ({ template: t.name, values: Object.fromEntries(inputs.map(([name, i]) => [name, i.type === "checkbox" ? i.checked : i.value])) });
}

// --- The designer ---

export function designForm({ project = "", workspace = "" }) {
  editItem("Design a prompt", [
    { key: "goal", label: "What do you want done, roughly?", type: "textarea", rows: 6, hint: "A task reads the project, asks you what isn't clear, and proposes a prompt, or what starts tasks by itself" },
    { key: "project", label: "Project", type: "select", options: [["", "None, just a folder"], ...projects.map((p) => [p.id, p.name])] },
    { key: "workspace", label: "Folder, without a project", hint: "Empty: pleico's own source" },
    { key: "profile", label: "Model profile", type: "select", options: [["", "The default"], ...config.profiles.map((p) => p.name)] },
  ], { goal: "", project, workspace, profile: "" }, async (out) => {
    const { id } = await api("/design", out);
    go(`task/${id}`);
  }, { save: "Start" });
}

const TYPES = { task: "Task", cron: "Task by the clock", trigger: "Trigger", skill: "Skill" };
// ponytail: what was made is only known until the page is loaded again; the server refuses a trigger or a skill twice.
const made = new Set();

/** The proposal of a design task: to change and create each part of it. */
export async function openProposal(chat) {
  const { items } = await api(`/design/${chat}`);
  if (items.length === 1 && items[0].type === "task" && !items[0].problem) editTask(items[0].def); else go(`proposal/${chat}`);
}

addPage("proposal", async (box, chat) => {
  const { project, items } = await api(`/design/${chat}`), where = { id: project, name: projects.find((p) => p.id === project)?.name ?? project };
  box.append(el("h1", "", "The proposal"), el("p", "note", "Nothing of it exists yet. Look at each part, change what you like, and create it."), link("Back to the task", `task/${chat}`));
  items.forEach((item, n) => {
    const key = `${chat} ${n}`, r = row(item.name || TYPES[item.type] || item.type, [TYPES[item.type], item.def.expr, item.def.every && `every ${item.def.every}`, item.def.description].filter(Boolean).join(" · "), item.problem && el("div", "bad", item.problem));
    const done = () => { made.add(key); go(`proposal/${chat}`); };
    if (made.has(key)) r.append(el("span", "note", "Created"));
    else if (!item.problem) r.append(named(button("Look at it", () => ({
      task: () => editTask(item.def, () => made.add(key)), cron: () => editCron(where, null, item.def, done),
      trigger: () => editTrigger(where, null, item, done), skill: () => editSkill(item.def, done),
    })[item.type](), "main"), `Look at ${item.name}`));
    box.append(r);
  });
});

function editSkill(skill, done) {
  editItem("New skill", [
    { key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes" },
    { key: "description", label: "When to use it", required: true, hint: "Tasks choose skills by this" },
    { key: "text", label: "Instructions", type: "textarea", rows: 16, hint: skill.project ? "It is written to .agents/skills of the project, for you to commit" : "It is kept in pleico's folder, for every task" },
  ], skill, async (out) => { await api("/skills", out); await done(); }, { save: "Create" });
}

function editTask(task, done = () => {}) {
  editItem("The proposal", [
    { key: "title", label: "Title" },
    { key: "kind", label: "Kind of work", type: "select", options: [["", "Any work"], ...config.kinds.map((k) => k.name)] },
    { key: "profile", label: "Model profile", type: "select", options: [["", "The default"], ...config.profiles.map((x) => x.name)] },
    { key: "skills", label: "Skills, one per line", type: "lines" },
    { key: "budget.tokens", label: "Tokens", type: "number", hint: "0: no limit of its own" },
    { key: "budget.cost", label: "Cost in $", type: "price", hint: "0: no limit of its own" },
    { key: "budget.minutes", label: "Minutes", type: "number", hint: "0: no limit of its own" },
    { key: "prompt", label: "Prompt", type: "textarea", rows: 14 },
  ], task, async (out) => {
    if (!out.prompt.trim()) throw new Error("The prompt is empty.");
    const { id } = await api("/chats", out);
    done();
    go(`task/${id}`);
  }, {
    save: "Start",
    label: "Keep as a template",
    run: async (values) => {
      const out = values(), name = (out.title || "designed").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "designed";
      // JSON is YAML too, and quotes everything that needs it.
      const head = { description: out.title || undefined, title: out.title || undefined, kind: out.kind || undefined, profile: out.profile || undefined, skills: out.skills.length ? out.skills : undefined, budget: Object.values(out.budget).some(Boolean) ? out.budget : undefined };
      const lines = Object.entries(head).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`).join("");
      await api("/templates/save", { id: 0, project: out.project, name, text: `---\n${lines || "{}\n"}---\n${out.prompt}\n` });
    },
  });
}

// --- Plugins ---

export const pluginPanel = panel(async (body) => {
  const plugins = await api("/plugins");
  if (plugins.some((p) => p.busy)) setTimeout(() => { if (body.isConnected) pluginPanel.refresh(); }, 700);
  const s = section("Plugins", ...(plugins.length ? [button("Update all", () => change("/plugins/update", { id: "" }))] : []), button("Add a plugin", () => editItem("Add a plugin", [
    { key: "url", label: "URL of the git repository", required: true, hint: "Every task gets its skills, rules and templates, so add only what you trust" },
    { key: "ref", label: "Branch or tag", hint: "Empty: the default branch" },
    { key: "id", label: "Id", hint: "Empty: from the URL" },
  ], { url: "", ref: "", id: "" }, async (out) => { await api("/plugins/add", out); await pluginPanel.refresh(); }, { save: "Add" })));
  const change = (path, body) => pluginPanel.attempt(async () => { await api(path, body); await pluginPanel.refresh(); });
  s.append(...plugins.map((p) => {
    const parts = p.parts.filter((x) => x.name || x.skills.length || x.rules.length).map((x) => {
      const d = el("div");
      if (x.name) d.append(el("div", "", [x.name, x.version].filter(Boolean).join(" ")), el("div", "note", x.description));
      if (x.problem) d.append(el("div", "note", `Not used: ${x.problem}`));
      if (x.skills.length) d.append(el("div", "note", `Skills: ${x.skills.join(", ")}`));
      for (const r of x.rules) {
        const label = el("label", "check"), box = el("input");
        box.type = "checkbox"; box.checked = !p.rules_off.includes(r); box.disabled = p.busy;
        box.onchange = () => change("/plugins/rules", { id: p.id, rules_off: box.checked ? p.rules_off.filter((o) => o !== r) : [...p.rules_off, r] });
        label.append(box, ` Rule ${r}`);
        d.append(label);
      }
      return d;
    });
    const at = p.commit && `${p.commit} ${p.subject} · ${new Date(p.date * 1000).toLocaleDateString()}`;
    const r = row(p.id, [p.url, p.ref].filter(Boolean).join(" · "), p.busy ? "Fetching…" : at, p.problem && el("div", "bad", p.problem), ...parts);
    const act = (label, path) => { const b = named(button(label, () => change(path, { id: p.id })), `${label} plugin ${p.id}`); b.disabled = p.busy; return b; };
    r.append(act("Update", "/plugins/update"), act("Remove", "/plugins/remove"));
    return r;
  }));
  if (!plugins.length) s.append(el("p", "note", "None yet. A plugin is a git repository whose skills, rules and templates every task gets."));
  body.replaceChildren(s);
});

// --- Docs ---

addPage("docs", async (box, name) => {
  const docs = await api("/docs"), wanted = docs.find((d) => d.name === name) ?? docs[0];
  if (!wanted) return box.append(el("p", "note", "The documentation was not found next to this build."));
  const grid = el("div", "docs"), text = el("article");
  grid.append(tabs("Documentation", docs.map((d) => [`docs/${d.name}`, d.name]), `docs/${wanted.name}`), text);
  box.append(grid);
  text.append(markdown((await api(`/docs/${wanted.name}`)).text));
  // They refer to each other by name.
  for (const c of text.querySelectorAll("code")) if (c.textContent !== wanted.name && docs.some((d) => d.name === c.textContent)) c.replaceWith(link(c.textContent, `docs/${c.textContent}`));
});
