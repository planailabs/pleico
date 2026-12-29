// Projects, and what the agent knows in them: skills, rules and memory.
import { $, api, button, el } from "./core.js";
import { config, editItem } from "./settings.js";
import { openWorktrees } from "./worktrees.js";

export let projects = [];
const listeners = [];
export const onProjectsChange = (f) => listeners.push(f);

export async function loadProjects() {
  projects = await api("/projects");
  for (const f of listeners) f();
}

const ACTIONS = [["auto", "Let the approver decide"], ["allow", "Allow"], ["ask", "Ask me"], ["deny", "Deny"]];

const fields = (isNew) => [
  { key: "id", label: "Id", required: true, fixed: !isNew, hint: "Lowercase letters, digits and dashes. It stays" },
  { key: "name", label: "Name" },
  { key: "folder", label: "Folder", required: true },
  { key: "profile", label: "Model profile", type: "select", options: [["", "The default"], ...config.profiles.map((p) => p.name)] },
  { key: "default_action", label: "Calls that no rule covers", type: "select", options: ACTIONS },
  { key: "devshell", label: "Nix dev shell", type: "select", options: [["auto", "If there is a flake.nix"], ["on", "Always"], ["off", "Never"]] },
  { key: "devshell_attr", label: "Name of the dev shell", hint: "Empty: the default one" },
  { key: "memory", label: "Memory", type: "select", options: [["central", "Kept by pleico"], ["repo", "In .pleico/memory, to commit"]] },
  { key: "merge", label: "Merging a task's branch", type: "select", options: [["review", "A reviewer decides, and asks me if unsure"], ["approve", "Ask me"], ["auto", "Without asking"]] },
  { key: "worktrees", label: "Worktrees", type: "select", options: [["central", "Kept by pleico"], ["repo", "In .worktrees, hidden from git status"]] },
  { key: "checks", label: "Calls that repeat themselves, or throw away work unseen", type: "select", options: [["refuse", "Refuse"], ["warn", "Run them with a warning to the model"], ["off", "Don't check"]] },
  { key: "daily_cost", label: "Cost per day in $", type: "price", hint: "0: no limit. Once reached, no more turns start until midnight UTC" },
  { key: "max_tasks", label: "Tasks at once", type: "number", hint: "0: no limit" },
  { key: "budget.tokens", label: "Budget of a task: tokens", type: "number", hint: "0: no limit" },
  { key: "budget.cost", label: "Budget of a task: $", type: "price", hint: "0: no limit" },
  { key: "budget.minutes", label: "Budget of a task: minutes", type: "number", hint: "0: no limit" },
  { key: "env", label: "Environment, one NAME=value per line", type: "env", hint: "The agent can read these. They are not for secrets" },
  { key: "rules", label: "Rules: the first that fits decides", type: "rules", hint: "* stands for anything. A command line is only allowed when it is plain and every command in it is allowed; one fragment is enough to ask or deny" },
];

async function edit(project) {
  const item = project ?? { id: "", name: "", folder: "", profile: "", default_action: "auto", rules: await api("/starter-rules"), env: [], devshell: "auto", devshell_attr: "", memory: "central", merge: "review", worktrees: "central", checks: "refuse", budget: { tokens: 0, cost: 0, minutes: 0 }, daily_cost: 0, max_tasks: 0 };
  editItem(project ? `Edit project ${project.name}` : "New project", fields(!project), item, async (out) => {
    if (!project && projects.some((p) => p.id === out.id)) throw new Error(`There already is a project called ${out.id}.`);
    await api("/projects", out);
    await loadProjects();
    draw();
  });
}

const box = $("projects-dialog"), alert = box.querySelector("[role=alert]");
async function attempt(f) { alert.textContent = ""; try { await f(); } catch (e) { alert.textContent = e.message; } }

function draw() {
  $("projects-body").replaceChildren(...projects.map((p) => {
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", p.name), el("div", "note", [p.folder, p.profile && `on ${p.profile}`, `${p.rules.length} rules`].filter(Boolean).join(" · ")));
    const act = (label, f) => { const b = button(label, f); b.setAttribute("aria-label", `${label} project ${p.name}`); return b; };
    row.append(text, act("Knowledge", () => attempt(() => know(p.id, p.name))), act("Worktrees", () => attempt(() => openWorktrees(p))), act("Edit", () => attempt(() => edit(p))), act("Remove", () => attempt(async () => { await api("/projects/remove", { id: p.id }); await loadProjects(); draw(); })));
    return row;
  }));
  if (!projects.length) $("projects-body").append(el("p", "note", "None yet. A project is a folder with its own rules, memory, environment and model profile."));
}

$("projects").onclick = () => attempt(async () => { await loadProjects(); draw(); box.showModal(); });
$("projects-new").onclick = () => attempt(() => edit(null));
$("projects-global").onclick = () => attempt(() => know("", "Every chat"));
$("projects-close").onclick = () => box.close();

// --- Knowledge ---

const shelf = $("knowledge-dialog"), shelfAlert = shelf.querySelector("[role=alert]");
let where = "";

async function know(id, name) {
  where = id;
  const k = await api("/knowledge", { id });
  $("knowledge-title").textContent = `Knowledge: ${name}`;
  shelfAlert.textContent = "";
  const list = (title, items, empty) => {
    const s = el("section");
    s.append(el("h3", "", title), ...(items.length ? items : [el("p", "note", empty)]));
    return s;
  };
  const row = (title, about) => { const d = el("div", "item"), t = el("div"); t.append(el("strong", "", title), el("div", "note", about)); d.append(t); return d; };
  $("knowledge-body").replaceChildren(
    list("Memory", k.memory.map((f) => { const d = row(f, ""); const b = button("Open", () => openMemory(f)); b.setAttribute("aria-label", `Open ${f}`); d.append(b); return d; }), "Empty. The agent keeps notes here for later chats, and you can add some yourself."),
    list("Skills", k.skills.map((s) => row(s.name, `${s.description} · ${s.dir}`)), "None found in .agents/skills, .claude/skills or your home folder."),
    list("Rules", k.rules.map((r) => row(r.name, `${r.when} · ${r.path}`)), "None found in .agents/rules."),
  );
  if (!shelf.open) shelf.showModal();
}

async function openMemory(file) {
  const text = file ? (await api("/memory/read", { project: where, file })).text : "";
  editItem(file ? `Memory: ${file}` : "New memory file", [
    { key: "file", label: "File", required: true, fixed: !!file, hint: "Such as topics/build.md" },
    { key: "about", label: "Its line in the index", hint: file ? "Empty: as it is" : "" },
    { key: "text", label: "Text", type: "textarea", rows: 14 },
  ], { file, about: "", text }, async (out) => { await api("/memory/write", { project: where, ...out }); await know(where, $("knowledge-title").textContent.slice(11)); },
  file && { label: "Remove", run: async () => { await api("/memory/remove", { project: where, file }); await know(where, $("knowledge-title").textContent.slice(11)); } });
}
$("knowledge-new").onclick = () => openMemory("");
$("knowledge-close").onclick = () => shelf.close();
