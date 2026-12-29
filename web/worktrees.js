// The worktrees a project keeps: long-lived branches in folders of their own that tasks can start in.
import { $, api, button, el } from "./core.js";
import { editItem } from "./settings.js";
import { postDiff, showDiff } from "./diff.js";

const box = $("worktrees-dialog"), alert = box.querySelector("[role=alert]"), said = $("worktrees-said");
let project = null, adoptable = [];
async function attempt(f) { alert.textContent = said.textContent = ""; try { return await f(); } catch (e) { alert.textContent = e.message; } }
const act = (what, more) => api(`/worktrees/${what}`, { project: project.id, ...more });
const SHARING = [["", "Any number"], ["1", "One; others wait in the queue"]];

export const listWorktrees = async (id) => (await api("/worktrees", { project: id })).worktrees;

async function draw() {
  const r = await api("/worktrees", { project: project.id });
  adoptable = r.adoptable;
  $("worktrees-adopt").hidden = !adoptable.length;
  $("worktrees-new").hidden = !!r.problem;
  $("worktrees-body").replaceChildren(...r.worktrees.map((w) => {
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", w.name), el("div", "note", [`${w.branch}: ${w.standing}`, w.exclusive && "one task at a time", w.adopted && "adopted", w.path].filter(Boolean).join(" · ")));
    const b = (label, f) => { const x = button(label, f); x.setAttribute("aria-label", `${label} worktree ${w.name}`); return x; };
    row.append(text,
      b("Changes", () => showDiff(`${w.branch}, compared with ${w.base}`, postDiff("/worktrees/diff", { project: project.id, name: w.name }))),
      b("Merge", () => merge(w)),
      b("Remove", () => attempt(() => remove(w, row, false))));
    return row;
  }));
  if (!r.worktrees.length) $("worktrees-body").append(el("p", "note", r.problem ? `${r.problem}.` : "None yet. One is a branch in a folder of its own, for a feature or a release that takes many tasks."));
}

function merge(w) {
  editItem(`Merge ${w.branch} into ${w.base}`, [{ key: "strategy", label: "How", type: "select", options: [["merge", "With a merge commit"], ["squash", "As one commit"], ["rebase", "Rebased, without a merge commit"]] }], { strategy: "merge" }, async ({ strategy }) => {
    const { commit } = await act("merge", { name: w.name, strategy });
    await attempt(draw);
    said.textContent = `Merged ${w.branch} into ${w.base} as ${commit}.`;
  });
}

/** What would be lost is named by the refusal; only then there is a way around it. */
async function remove(w, row, force) {
  try { await act("remove", { name: w.name, force }); } catch (e) {
    if (force || !e.message.includes("would be lost")) throw e;
    const warning = el("div", "warning");
    warning.setAttribute("role", "alert");
    warning.append(el("p", "", `${w.name} can't be removed without a loss: ${e.message}`), button("Remove it and lose these files", () => attempt(() => remove(w, row, true))), " ", button("Keep it", () => warning.remove()));
    row.nextElementSibling?.classList.contains("warning") && row.nextElementSibling.remove();
    row.after(warning);
    return;
  }
  await draw();
  said.textContent = w.adopted ? `${w.name} is no longer kept here. Its folder and its branch ${w.branch} stay.` : `Removed ${w.name}. Its branch ${w.branch} stays.`;
}

const add = (out) => act("add", { ...out, exclusive: out.exclusive === "1" }).then(() => attempt(draw));

$("worktrees-new").onclick = () => editItem("New worktree", [
  { key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes" },
  { key: "branch", label: "Branch", hint: "Empty: as the name. Made if there is none" },
  { key: "base", label: "Merged into", hint: "Empty: the branch the project's folder is on" },
  { key: "exclusive", label: "Tasks at once", type: "select", options: SHARING },
], { name: "", branch: "", base: "", exclusive: "" }, add);
$("worktrees-adopt").onclick = () => editItem("Adopt a worktree", [
  { key: "path", label: "Worktree", type: "select", options: adoptable.map((a) => [a.path, `${a.branch}: ${a.path}`]) },
  { key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes" },
  { key: "base", label: "Merged into", hint: "Empty: the branch the project's folder is on" },
  { key: "exclusive", label: "Tasks at once", type: "select", options: SHARING },
], { path: adoptable[0].path, name: "", base: "", exclusive: "" }, add);
$("worktrees-close").onclick = () => box.close();

export async function openWorktrees(p) {
  project = p;
  $("worktrees-title").textContent = `Worktrees of ${p.name}`;
  alert.textContent = said.textContent = "";
  await draw();
  box.showModal();
}
