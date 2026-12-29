// The worktrees a project keeps: long-lived branches in folders of their own that tasks can start in.
import { api, button, el, keep, link, panel, section, sure } from "./core.js";
import { editItem } from "./settings.js";
import { postDiff, showDiff } from "./diff.js";

const said = el("p", "note");
said.setAttribute("role", "status");
let project = null, adoptable = [], machines = [];
const attempt = (f) => { said.textContent = ""; return worktrees.attempt(f); };
const act = (what, more) => api(`/worktrees/${what}`, { project: project.id, ...more });
// Without a choice of its own a worktree goes by its project.
const sharing = () => ({ key: "exclusive", label: "Tasks at once", type: "select", options: [["", `As the project's settings say: ${project.exclusive_worktrees ? "one" : "any number"}`], ["any", "Any number"], ["1", "One; others wait in the queue"]] });
const chosen = (word) => (word ? word === "1" : null);

/** Where a worktree can be: only asked if there is a choice. */
const placeField = () => (machines.length ? [{ key: "machine", label: "On", type: "select", options: [["", "The machine pleico runs on"], ...machines.map((m) => [m.name, m.here ? m.name : `${m.name} (away)`])] }] : []);

export const listWorktrees = async (id) => (await api("/worktrees", { project: id })).worktrees;

async function draw() {
  const { body } = worktrees, r = await api("/worktrees", { project: project.id }), standing = {};
  adoptable = r.adoptable.map((a) => ({ ...a, machine: "" }));
  machines = r.machines;
  const adopt = button("Adopt one", adoptOne);
  adopt.hidden = !adoptable.length;
  const s = section("Persistent worktrees", adopt, ...(r.problem && !machines.length ? [] : [button("New worktree", newOne)]));
  s.append(...r.worktrees.map((w) => {
    const row = el("div", "item"), text = el("div");
    const how = el("span", "", !w.machine ? w.standing : machines.some((m) => m.name === w.machine) ? "asking…" : `${w.machine} offers no folder for this project any more`), note = el("div", "note", `${w.branch}: `);
    if (w.machine) (standing[w.machine] ??= []).push(how);
    note.append(how, ["", w.machine && `on ${w.machine}`, `${w.exclusive ? "one task at a time" : "any number of tasks"}${w.follows ? ", as in every worktree of the project" : ""}`, w.adopted && "adopted", w.merge, w.path].filter((x, i) => !i || x).join(" · "));
    text.append(el("strong", "", w.name), note);
    const b = (label, f) => { const x = button(label, f); x.setAttribute("aria-label", `${label} worktree ${w.name}`); return x; };
    if (w.tasks.length) {
      const past = el("div", "note", "Tasks that worked here: ");
      w.tasks.forEach((t, i) => past.append(i ? ", " : "", link(t.title, `task/${t.id}`)));
      text.append(past);
    }
    row.append(text,
      b("Changes", () => showDiff(`${w.branch}, compared with ${w.base}`, postDiff("/worktrees/diff", { project: project.id, name: w.name }))),
      b("Merge", () => merge(w)),
      b("Tasks at once…", () => editItem(`Tasks at once in ${w.name}`, [sharing()], { exclusive: w.follows ? "" : w.exclusive ? "1" : "any" }, async (out) => { await act("share", { name: w.name, exclusive: chosen(out.exclusive) }); await attempt(draw); })),
      sure(b("Remove"), () => attempt(() => remove(w, row, false))));
    return row;
  }));
  if (!r.worktrees.length) s.append(el("p", "note", r.problem ? `${r.problem}.` : "None yet. One is a branch in a folder of its own, for a feature or a release that takes many tasks."));
  s.append(said);
  body.replaceChildren(s);
  // Only a machine can say how its worktrees stand, so that comes later.
  for (const m of machines) (async () => {
    const mine = standing[m.name] ?? [];
    try {
      const there = await api("/worktrees/there", { project: project.id, machine: m.name });
      mine.forEach((e, i) => { e.textContent = there.standing[i]; });
      if (!s.isConnected) return;
      adoptable.push(...there.adoptable.map((a) => ({ path: a.path, branch: a.branch, machine: m.name })));
      adopt.hidden = !adoptable.length;
    } catch (e) { for (const x of mine) x.textContent = e.message; }
  })();
  // A merge on a machine is on its way: show what comes of it.
  if (r.worktrees.some((w) => w.machine && /^is (about to be|being) merged/.test(w.merge))) keep(s, 1000, () => attempt(draw));
}

function merge(w) {
  editItem(`Merge ${w.branch} into ${w.base}`, [{ key: "strategy", label: "How", type: "select", options: [["merge", "With a merge commit"], ["squash", "As one commit"], ["rebase", "Rebased, without a merge commit"]] }, { key: "message", label: "Message of the commit", type: "textarea", rows: 3, hint: `Empty: Merge ${w.branch}. Rebased commits keep their own` }], { strategy: "merge", message: "" }, async ({ strategy, message }) => {
    const { commit, waits } = await act("merge", { name: w.name, strategy, message });
    await attempt(draw);
    said.textContent = waits ? w.machine ? `${w.machine} merges it as soon as it can. What comes of it is shown here.` : `Not merged yet, because ${waits}. It is merged as soon as that is free, within an hour.` : `Merged ${w.branch} into ${w.base} as ${commit}.`;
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

const place = (a) => `${a.machine}:${a.path}`;
const add = (out) => act("add", { ...out, exclusive: chosen(out.exclusive) }).then(() => attempt(draw));

const newOne = () => editItem("New worktree", [
  { key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes" },
  { key: "branch", label: "Branch", hint: "Empty: as the name. Made if there is none" },
  ...placeField(),
  { key: "base", label: "Merged into", hint: "Empty: the branch the project's folder is on" },
  sharing(),
], { name: "", branch: "", base: "", exclusive: "", machine: "" }, add);
const adoptOne = () => editItem("Adopt a worktree", [
  { key: "path", label: "Worktree", type: "select", options: adoptable.map((a) => [place(a), `${a.branch}: ${a.path}${a.machine && ` on ${a.machine}`}`]) },
  { key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes" },
  { key: "base", label: "Merged into", hint: "Empty: the branch the project's folder is on" },
  sharing(),
], { path: place(adoptable[0]), name: "", base: "", exclusive: "" }, (out) => { const a = adoptable.find((x) => place(x) === out.path); return add({ ...out, path: a.path, machine: a.machine }); });
export const worktrees = panel((_, p) => { project = p; said.textContent = ""; return draw(); });
