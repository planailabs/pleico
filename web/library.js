// Prompt templates, plugins, the designer, and pleico's own documentation.
import { addPage, api, button, el, fill, go, keep, link, panel, section, sure, tabs } from "./core.js";
import { markdown } from "./markdown.js";
import { config, editItem, profileOptions } from "./settings.js";
import { projects } from "./projects.js";
import { editCron, editTrigger } from "./automation.js";

const when = (ms) => new Date(ms).toLocaleString();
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
    if (t.id) r.append(named(button("Edit", () => editTemplate(t)), `Edit template ${t.name}`), sure(named(button("Remove"), `Remove template ${t.name}`), () => templatePanel.attempt(async () => { await api("/templates/remove", { id: t.id }); await templatePanel.refresh(); })));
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
    { key: "text", label: "Template", type: "textarea", rows: 16, hint: "The front matter may have description, title, skills, locks, budget, profile, kind, project, worktree, machine and fields. A field has name, label, type (text, multiline, select, checkbox), options, default and required" },
  ], { id: t.id, name: t.name, project: t.project, text: t.text }, async (out) => { await api("/templates/save", out); await templatePanel.refresh(); });
}

/** A text with the values of its fields, as the server fills it in. */
const filledIn = (text, values) => text.replace(/\{\{([^{}]*)\}\}/g, (all, name) => (Object.hasOwn(values, name.trim()) ? values[name.trim()] : all));

/**
 * Shows the form of a template, with the prompt as it will be; the returned function reads what was
 * filled in. `titled` hears of the title that comes out.
 */
export function templateForm(box, t, titled = () => {}) {
  box.replaceChildren();
  if (!t) return () => ({});
  if (t.problem) { box.append(el("p", "bad", `This template can't be used: ${t.problem}`)); return () => { throw new Error(`The template ${t.name} is broken: ${t.problem}`); }; }
  if (!t.fields.length) {
    const label = el("label", "", "Prompt"), text = el("textarea");
    text.dataset.field = "prompt"; text.rows = 8; text.value = t.prompt; text.required = true;
    titled(t.title);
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
  const values = () => Object.fromEntries(inputs.map(([name, i]) => [name, i.type === "checkbox" ? i.checked : i.value]));
  const shown = el("details"), text = el("pre");
  shown.open = true;
  shown.append(el("summary", "", "The prompt, as it will be"), text);
  // An empty field gets its default; a box is yes or no.
  const draw = () => {
    const now = Object.fromEntries(Object.entries(values()).map(([name, v]) => [name, typeof v === "boolean" ? (v ? "yes" : "no") : v.trim() ? v : t.fields.find((f) => f.name === name).preset]));
    text.textContent = filledIn(t.prompt, now);
    titled(filledIn(t.title, now));
  };
  for (const [, i] of inputs) i.addEventListener("input", draw);
  draw();
  box.append(shown);
  return () => ({ template: t.name, values: values() });
}

// --- The designer ---

export function designForm({ project = "", workspace = "" }) {
  editItem("Design a prompt", [
    { key: "goal", label: "What do you want done, roughly?", type: "textarea", rows: 6, hint: "A task reads the project, asks you what isn't clear, and proposes a prompt, or what starts tasks by itself" },
    { key: "project", label: "Project", type: "select", options: [["", "None, just a folder"], ...projects.map((p) => [p.id, p.name])] },
    { key: "workspace", label: "Folder, without a project", hint: "Empty: pleico's own source" },
    { key: "profile", label: "Model profile", type: "select", options: profileOptions("The default") },
  ], { goal: "", project, workspace, profile: "" }, async (out) => {
    const { id } = await api("/design", out);
    go(`task/${id}`);
  }, { save: "Start" });
}

const TYPES = { task: "Task", cron: "Task by the clock", trigger: "Trigger", skill: "Skill" };
const LONG = ["prompt", "script", "text"];
/** What the user changed or ticked off, and what went wrong, by task and item. What was created, the server knows. */
const drafts = new Map();

/** Every setting an item has, because creating it allows all of it. */
function facts(def, before = "") {
  return Object.entries(def).flatMap(([k, v]) => {
    if (before === "" && ["title", "name", "description", "project", "workspace", ...LONG].includes(k)) return [];
    if (k === "state_json") return v ? [`state.json: ${JSON.stringify(v)}`] : [];
    const name = `${before}${k.replaceAll("_", " ")}`;
    if (v && typeof v === "object" && !Array.isArray(v)) return facts(v, `${name} `);
    if (typeof v === "boolean") return [`${name}: ${v ? "yes" : "no"}`];
    return v && v.length !== 0 ? [`${name}: ${Array.isArray(v) ? v.join(", ") : v}`] : [];
  });
}

const some = (def, keys) => Object.fromEntries(keys.filter((k) => def[k] !== undefined).map((k) => [k, def[k]]));
const SHARED = ["title", "prompt", "kind", "profile", "skills", "budget", "state_json", "machine"];

/** The proposal of a design task: to look at, change and create each part of it, or several at once. */
addPage("proposal", async (box, chat) => {
  const body = el("div"), said = el("p", "note"), alert = el("p", "bad");
  said.setAttribute("role", "status"); alert.setAttribute("role", "alert");
  box.append(el("h1", "", "The proposal"), link("Back to the task", `task/${chat}`), body, said, alert);

  const draw = async () => {
    const { project, found, old, note, items } = await api(`/design/${chat}`);
    const where = { id: project, name: projects.find((p) => p.id === project)?.name ?? project };
    if (!found) return body.replaceChildren(el("p", "note", "There is no proposal that can be read."));
    const intro = [el("p", "note", "Nothing is created before you say so. Read what you tick: by creating a trigger here you also allow its script.")];
    if (old) intro.push(el("p", "bad", "The task's last answer has no proposal that can be read; this is the one before."));
    if (note) intro.push(markdown(note));
    if (!items.length) intro.push(el("p", "note", "It proposes to create nothing."));

    const ticks = [], create = button("Create the ticked ones", async () => {
      const picked = ticks.filter(([tick]) => tick.checked).map(([, item]) => item);
      said.textContent = alert.textContent = "";
      if (!picked.length) { alert.textContent = "Nothing is ticked."; return; }
      create.disabled = true;
      try {
        const made = await api("/design/create", { task: chat, items: picked.map(({ key, type, name, def }) => ({ key, type, name, def })) });
        for (const m of made) drafts.set(`${chat} ${m.key}`, { ...drafts.get(`${chat} ${m.key}`), error: m.error });
        const failed = made.filter((m) => m.error).length;
        if (items.length === 1 && !failed && made[0].type === "task") return go(`task/${made[0].made}`);
        await draw();
        said.textContent = `${made.length - failed} created${failed ? `, ${failed} not` : ""}.`;
      } catch (e) { alert.textContent = e.message; } finally { create.disabled = false; }
    }, "main");

    const cards = items.map((proposed) => {
      const id = `${chat} ${proposed.key}`, draft = drafts.get(id) ?? {}, item = { ...proposed, ...draft.item }, { def } = item;
      const card = el("div", "card"), head = el("label", "check"), name = item.name || TYPES[item.type] || item.type;
      const keep = (change) => { drafts.set(id, { ...drafts.get(id), item: { type: item.type, name: item.name, def, problem: "", ...change }, off: false, error: "" }); return draw(); };
      card.append(head);
      if (proposed.made) {
        const type = proposed.made_type, what = `Created: ${TYPES[type].toLowerCase()} `;
        head.append(el("strong", "", name));
        card.append(type === "task" ? link("Created: open the task", `task/${proposed.made}`) : type === "skill" ? el("p", "note", what + proposed.made) : link(what + (type === "cron" ? name : proposed.made), `project/${project}/${type === "cron" ? "cron" : "triggers"}`));
        return card;
      }
      const tick = el("input");
      tick.type = "checkbox"; tick.disabled = !!item.problem; tick.checked = !item.problem && !draft.off;
      tick.setAttribute("aria-label", `Create ${name}`);
      tick.onchange = () => drafts.set(id, { ...drafts.get(id), off: !tick.checked });
      ticks.push([tick, item]);
      head.append(tick, " ", el("strong", "", name));
      card.append(el("div", "note", [TYPES[item.type] ?? item.type, def.title && def.title !== name && `title: ${def.title}`, ...facts(def)].filter(Boolean).join(" · ")));
      if (def.description) card.append(el("div", "", def.description));
      if (item.why) card.append(el("div", "note", `Why: ${item.why}`));
      for (const k of LONG) if (def[k]) card.append(el("div", "note", { prompt: "Prompt", script: "Script", text: "Instructions" }[k]), el("pre", "", def[k]));
      if (item.problem || draft.error) card.append(el("p", "bad", item.problem || draft.error));
      const act = (label, f) => named(button(label, f), `${label} ${name}`), buttons = el("div", "row-inline");
      const change = {
        task: () => editTask(def, (d) => keep({ def: d, name: d.title })),
        cron: () => editCron(where, null, def, (d) => keep({ def: d, name: d.title })),
        trigger: () => editTrigger(where, null, item, (n, d) => keep({ def: d, name: n })),
        skill: () => editSkill(def, (d) => keep({ def: d, name: d.name })),
      }[item.type];
      if (change && Object.keys(def).length) buttons.append(act("Change", change));
      if (item.type === "task" && project && def.prompt) buttons.append(act("Make it a cron entry", () => editCron(where, null, { expr: "0 7 * * 1-5", tz: Intl.DateTimeFormat().resolvedOptions().timeZone, catch_up: true, ...some(def, SHARED) }, (d) => keep({ type: "cron", def: d, name: d.title }))));
      if (item.type === "cron" && def.prompt) buttons.append(act("Make it a single task", () => keep({ type: "task", def: { project, ...some(def, SHARED) } })));
      card.append(buttons);
      return card;
    });
    body.replaceChildren(...intro, ...cards, ...(ticks.length ? [create] : []));
  };
  await draw();
});

function editSkill(skill, keep) {
  editItem("The proposed skill", [
    { key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes" },
    { key: "description", label: "When to use it", required: true, hint: "Tasks choose skills by this" },
    { key: "text", label: "Instructions", type: "textarea", rows: 16, hint: skill.project ? "It is written to .agents/skills of the project, for you to commit" : "It is kept in pleico's folder, for every task" },
  ], skill, keep, { save: "Keep the changes" });
}

function editTask(task, keep) {
  editItem("The proposed task", [
    { key: "title", label: "Title" },
    { key: "kind", label: "Kind of work", type: "select", options: [["", "Any work"], ...config.kinds.map((k) => k.name)] },
    { key: "profile", label: "Model profile", type: "select", options: profileOptions("The default") },
    { key: "skills", label: "Skills, one per line", type: "lines" },
    { key: "budget.tokens", label: "Tokens", type: "number", hint: "0: no limit of its own" },
    { key: "budget.cost", label: "Cost in $", type: "price", hint: "0: no limit of its own" },
    { key: "budget.minutes", label: "Minutes", type: "number", hint: "0: no limit of its own" },
    { key: "prompt", label: "Prompt", type: "textarea", rows: 14 },
  ], task, async (out) => {
    if (!out.prompt.trim()) throw new Error("The prompt is empty.");
    await keep(out);
  }, {
    save: "Keep the changes",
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
    const news = !p.busy && !p.problem && p.updated && (p.before === p.commit ? `Nothing new ${when(p.updated)}` : `Updated ${p.before} → ${p.commit} ${when(p.updated)}`);
    const r = row(p.id, [p.url, p.ref, p.marketplace && `marketplace ${p.marketplace}`].filter(Boolean).join(" · "), p.busy ? "Fetching…" : at, news, p.problem && el("div", "bad", p.problem), ...parts);
    const act = (label, path) => { const b = named(button(label, () => change(path, { id: p.id })), `${label} plugin ${p.id}`); b.disabled = p.busy; return b; };
    r.append(act("Update", "/plugins/update"), sure(act("Remove", ""), () => change("/plugins/remove", { id: p.id })));
    return r;
  }));
  if (!plugins.length) s.append(el("p", "note", "None yet. A plugin is a git repository whose skills, rules and templates every task gets."));
  body.replaceChildren(s);
  if (plugins.some((p) => p.busy)) keep(s, 700, () => pluginPanel.refresh());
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
