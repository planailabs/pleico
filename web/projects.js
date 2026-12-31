// Projects, and what the agent knows in them: skills, rules and memory.
import { addPage, api, button, el, following, go, link, panel, section, tabs } from "./core.js";
import { config, defaultProvider, editForm, editItem, profileOptions } from "./settings.js";
import { isActive, loadTasks, treeRows } from "./tasks.js";
import { newTask } from "./new.js";
import { worktrees } from "./worktrees.js";
import { crons, syncs, triggers } from "./automation.js";
import { locks, services } from "./services.js";
import { templatePanel } from "./library.js";
import { vault } from "./outreach.js";
import { mcp } from "./mcp.js";
import { systemMap } from "./graph.js";
import { folders } from "./machines.js";

export let projects = [];
export async function loadProjects() { projects = await api("/projects"); }

const ACTIONS = [["auto", "Let the approver decide"], ["allow", "Allow"], ["ask", "Ask me"], ["deny", "Deny"]];

const fields = () => [
  { key: "name", label: "Name" },
  { key: "folder", label: "Folder", required: true },
  { key: "profile", label: "Model profile", type: "select", options: profileOptions("The default") },
  { key: "kind", label: "Kind of work of its tasks", type: "select", options: [["", "The usual one"], ...config.kinds.map((k) => k.name)] },
  { key: "devshell", label: "Nix dev shell", type: "select", options: [["auto", "If there is a flake.nix"], ["on", "Always"], ["off", "Never"]] },
  { key: "devshell_attr", label: "Name of the dev shell", hint: "Empty: the default one" },
  { key: "memory", label: "Memory", type: "select", options: [["central", "Kept by pleico"], ["repo", "In .pleico/memory, to commit"]] },
  { key: "merge", label: "Merging a task's branch", type: "select", options: [["review", "A reviewer decides, and asks me if unsure"], ["approve", "Ask me"], ["auto", "Without asking"]] },
  { key: "reviewer_prompt", label: "Your instructions for whoever reviews a merge", type: "textarea", hint: "Such as: Changes to the API need the documentation updated. Added to those in the settings" },
  { key: "worktrees", label: "Worktrees", type: "select", options: [["central", "Kept by pleico"], ["repo", "In .worktrees, hidden from git status"]] },
  { key: "exclusive_worktrees", label: "Tasks at once in a persistent worktree", type: "select", options: [["", "Any number"], ["1", "One; others wait in the queue"]], hint: "Each worktree may say otherwise" },
  { key: "checks", label: "Calls that repeat themselves, or throw away work unseen", type: "select", options: [["refuse", "Refuse"], ["warn", "Run them with a warning to the model"], ["off", "Don't check"]] },
  { key: "daily_cost", label: "Cost per day in $", type: "price", hint: "0: no limit. Once reached, no more turns start until midnight UTC" },
  { key: "max_tasks", label: "Tasks at once", type: "number", hint: "0: no limit" },
  { key: "budget.tokens", label: "Budget of a task: tokens", type: "number", hint: "0: no limit" },
  { key: "budget.cost", label: "Budget of a task: $", type: "price", hint: "0: no limit" },
  { key: "budget.minutes", label: "Budget of a task: minutes", type: "number", hint: "0: no limit" },
  { key: "env", label: "Environment, one NAME=value per line", type: "env", hint: "The agent can read these. They are not for secrets" },
];

const POLICY = [
  { key: "default_action", label: "Calls that no rule covers", type: "select", options: ACTIONS },
  { key: "approver_prompt", label: "Your instructions for the approver", type: "textarea", hint: "Such as: This repository deploys on a push to main, so be strict about git push. Added to those in the settings" },
  { key: "rules", label: "Rules: the first that fits decides", type: "rules", hint: "* stands for anything. A command line is only allowed when it is plain and every command in it is allowed; one fragment is enough to ask or deny" },
];

addPage("projects", async (box) => {
  const table = el("table"), head = el("tr"), tasks = await loadTasks();
  await loadProjects();
  head.append(...["Project", "Folder", "Going on", "Model profile"].map((h) => el("th", "", h)));
  table.append(head, ...projects.map((p) => {
    const tr = el("tr"), name = el("td");
    name.append(link(p.name, `project/${p.id}`));
    tr.append(name, el("td", "note", p.folder), el("td", "", `${tasks.filter((t) => t.project === p.id && isActive(t)).length || ""}`), el("td", "note", p.profile || "the default"));
    return tr;
  }));
  const add = section("Add a project");
  add.append(editForm([
    { key: "id", label: "Id", required: true, hint: "Lowercase letters, digits and dashes. It stays" },
    { key: "name", label: "Name", hint: "Empty: as the id" },
    { key: "folder", label: "Folder", required: true },
  ], { id: "", name: "", folder: "", profile: "", kind: "", default_action: "auto", rules: await api("/starter-rules"), env: [], devshell: "auto", devshell_attr: "", memory: "central", merge: "review", worktrees: "central", checks: "refuse", approver_prompt: "", reviewer_prompt: "", budget: { tokens: 0, cost: 0, minutes: 0 }, daily_cost: 0, max_tasks: 0 }, async (out) => {
    if (projects.some((p) => p.id === out.id)) throw new Error(`There already is a project called ${out.id}.`);
    await api("/projects", out);
    await loadProjects();
    go(`project/${out.id}`);
  }, "Add"));
  box.append(el("h1", "", "Projects"), projects.length ? table : el("p", "note", "None yet. A project is a folder with its own rules, memory, environment and model profile."), add);
  const loose = tasks.filter((t) => !projects.some((p) => p.id === t.project));
  if (loose.length) { const s = section("Tasks without a project"); s.append(...treeRows(loose)); box.append(s); }
});

/** Saves some of a project's settings. The rest may have changed since the page was opened, such as by "Always allow this". */
export async function change(id, out, keys) {
  await loadProjects();
  const now = structuredClone(projects.find((p) => p.id === id));
  for (const k of new Set(keys.map((k) => k.split(".")[0]))) now[k] = out[k];
  await api("/projects", now);
  await loadProjects();
}

let onlyActive = false;
const taskList = following(async (p) => (await loadTasks()).filter((t) => t.project === p.id), (all) => {
  const box = el("div"), label = el("label", "check"), only = Object.assign(el("input"), { type: "checkbox", name: "active", checked: onlyActive }), some = onlyActive ? all.filter(isActive) : all;
  only.setAttribute("aria-label", "Only those going on");
  only.onchange = () => { onlyActive = only.checked; taskList.refresh(); };
  label.append(only, " Only those going on");
  box.append(label, ...(some.length ? treeRows(some) : [el("p", "note", "No tasks.")]));
  return box;
}, 3000, 60000);

export const TABS = {
  tasks: ["Tasks", (box, p) => taskList.show(box, p)],
  new: ["New task", (box, p) => newTask(box, { fixed: p.id })],
  graph: ["Map", (box, p, key) => systemMap(box, p, key)],
  templates: ["Templates", (box, p) => templatePanel.show(box, p.id)],
  worktrees: ["Worktrees", (box, p) => worktrees.show(box, p)],
  machines: ["Machines", (box, p) => folders.show(box, p)],
  sync: ["Sync", (box, p) => syncs.show(box, p)],
  cron: ["Cron", (box, p) => crons.show(box, p)],
  triggers: ["Triggers", (box, p) => triggers.show(box, p)],
  services: ["Services", (box, p) => services.show(box, p)],
  locks: ["Locks", (box, p) => locks.show(box, p)],
  policy: ["Policy", (box, p) => box.append(editForm(POLICY, p, async (out) => { await change(p.id, out, POLICY.map((f) => f.key)); }))],
  memory: ["Memory", (box, p) => memory.show(box, p.id)],
  skills: ["Skills", (box, p) => skills.show(box, p.id)],
  mcp: ["MCP", (box, p) => mcp.show(box, p.id)],
  secrets: ["Secrets", (box, p) => vault.show(box, p.id)],
  settings: ["Settings", (box, p) => {
    const all = fields(), row = el("div", "row-inline"), alert = el("p", "bad");
    alert.setAttribute("role", "alert");
    // `choose` asks for a profile, if need be, and hands it to what is done with it.
    box.append(defaultProvider(p.profile, config.default_profile, async (choose) => {
      alert.textContent = "";
      try { await choose(async (profile) => { await change(p.id, { profile }, ["profile"]); go(`project/${p.id}/settings`); }); } catch (e) { alert.textContent = e.message; }
    }));
    box.append(editForm(all, { ...p, exclusive_worktrees: p.exclusive_worktrees ? "1" : "" }, async (out) => { out.exclusive_worktrees = !!out.exclusive_worktrees; await change(p.id, out, all.map((f) => f.key)); }));
    row.append(button("Remove this project", () => {
      const warning = el("div", "warning");
      warning.append(el("p", "", "pleico forgets its settings, secrets, services, triggers, cron entries and map. The folder, its tasks and its memory stay."),
        button("Remove it", async () => { try { await api("/projects/remove", { id: p.id }); await loadProjects(); go("projects"); } catch (e) { alert.textContent = e.message; } }), " ", button("Keep it", () => warning.remove()));
      row.after(warning);
    }));
    box.append(row, alert);
  }],
};

addPage("project", async (box, id, tab = "tasks", ...rest) => {
  await loadProjects();
  const p = projects.find((p) => p.id === id);
  if (!p) throw new Error("There is no such project.");
  if (!box.isConnected) return;
  const head = el("div", "task-head"), body = el("div");
  head.append(el("h1", "", p.name), el("span", "note", p.folder));
  const now = TABS[tab] ? tab : "tasks";
  box.append(head, tabs(`Parts of ${p.name}`, Object.entries(TABS).map(([t, [label]]) => [`project/${id}/${t}`, label]), `project/${id}/${now}`), body);
  await TABS[now][1](body, p, ...rest);
});

// --- Knowledge: without a project, what every task has ---

const row = (title, about) => { const d = el("div", "item"), t = el("div"); t.append(el("strong", "", title), el("div", "note", about)); d.append(t); return d; };

/** What the index says of each file. */
const aboutOf = (index) => Object.fromEntries([...index.matchAll(/^- \[[^\]]*\]\(([^)]+)\)(?: — )?(.*)$/gm)].map(([, file, about]) => [file, about]));

export const memory = panel(async (body, project) => {
  const { memory: files, folder, index } = await api("/knowledge", { id: project }), about = aboutOf(index), s = section(project ? "Memory" : "Memory of every project", button("New memory file", () => openMemory(project, "", "")));
  s.append(el("p", "note", `In ${folder}. Every task gets the index, and reads a file when it needs it.`));
  s.append(...files.map((f) => { const d = row(f, about[f] ?? ""), b = button("Open", () => openMemory(project, f, about[f] ?? "")); b.setAttribute("aria-label", `Open ${f}`); d.append(b); return d; }));
  if (!files.length) s.append(el("p", "note", "Empty. The agent keeps notes here for later chats, and you can add some yourself."));
  if (index) { const d = el("details"); d.append(el("summary", "", "The index, as tasks get it"), el("pre", "", index)); s.append(d); }
  body.replaceChildren(s);
});

const skills = panel(async (body, project) => {
  const k = await api("/knowledge", { id: project }), first = section("Skills"), second = section("Rules for the agent"), unfold = (title, node) => { const d = el("details"); d.append(el("summary", "", title), node); return d; };
  first.append(...(k.skills.length ? k.skills.map((s) => { const r = row(s.name, `${s.description} · ${s.dir}`); if (s.files.length > 1) r.firstChild.append(unfold(`${s.files.length} files`, el("pre", "", s.files.join("\n")))); return r; }) : [el("p", "note", "None found in .agents/skills, .claude/skills or your home folder.")]));
  second.append(...(k.rules.length ? k.rules.map((r) => { const d = row(r.name, `${r.when} · ${r.path}`); d.firstChild.append(unfold(`Read ${r.name}`, el("pre", "", r.body || "(empty)"))); return d; }) : [el("p", "note", "None found in .agents/rules.")]));
  body.replaceChildren(first, second);
});

async function openMemory(project, file, about) {
  await memory.attempt(async () => {
    const text = file ? (await api("/memory/read", { project, file })).text : "";
    editItem(file ? `Memory: ${file}` : "New memory file", [
      { key: "file", label: "File", required: true, fixed: !!file, hint: "Such as topics/build.md" },
      { key: "about", label: "Its line in the index", hint: file ? "Empty: as it is" : "" },
      { key: "text", label: "Text", type: "textarea", rows: 14 },
    ], { file, about, text }, async (out) => { await api("/memory/write", { project, ...out }); await memory.refresh(); },
    file && { label: "Remove", final: true, run: async () => { await api("/memory/remove", { project, file }); await memory.refresh(); } });
  });
}
