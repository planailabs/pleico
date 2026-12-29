// A planner's plan on its task's page: the goals, how they stand, what the checks said, and what was
// found out on the way.
import { api, button, el, keep, link } from "./core.js";
import { config } from "./settings.js";

const WORDS = { draft: "not agreed yet", open: "open", working: "a worker is at it", checking: "being checked", proven: "proven", disproven: "disproven", blocked: "blocked", dropped: "dropped" };
const MARKS = { proven: "✓", disproven: "✗", blocked: "!", dropped: "–", working: "▸", checking: "▸", open: "○", draft: "○" };

export const isPlanner = (kind) => !!config.kinds.find((k) => k.name === kind)?.planner;

function drawCriterion(c) {
  const li = el("li"), how = { command: c.failed_first ? "a command that failed before the work" : c.fails_first ? "a command that has to fail before the work" : "a command that works already and has to stay so", verifier: "a verifier looks", user: "you say" }[c.kind];
  li.append(el("div", "", c.text), el("div", c.result === "not met" ? "bad" : "note", [c.result || "not checked", how].join(" · ")));
  if (c.command) li.append(el("pre", "", c.command));
  if (c.note) { const d = el("details"); d.append(el("summary", "", "What the check said"), el("pre", "", c.note)); li.append(d); }
  return li;
}

function drawGoal(id, g, act) {
  const box = el("section", `goal ${g.state}`), head = el("h3", "", `${MARKS[g.state]} ${g.title}`), list = el("ul", "criteria");
  box.setAttribute("aria-label", `Goal g${g.id}: ${g.title}`);
  box.append(head, el("p", g.state === "blocked" || g.state === "disproven" ? "bad" : "note", [`g${g.id}`, WORDS[g.state], g.state === "proven" && g.basis, g.checked && g.state === "proven" && `at ${g.checked.slice(0, 10)}`, g.stale && "before the last changes, so it is checked again", g.parent && `part of g${g.parent}`, g.needs.length && `needs ${g.needs.join(", ")}`, g.tries > 1 && `tried ${g.tries} times`].filter(Boolean).join(" · ")));
  if (g.reason) box.append(el("p", "", g.reason));
  if (g.description) box.append(el("p", "", g.description));
  list.append(...g.criteria.map(drawCriterion));
  box.append(list);
  const row = el("div", "row-inline");
  g.workers.forEach((w, i) => row.append(link(g.workers.length > 1 ? `Worker ${i + 1}` : "Its worker", `task/${w}`)));
  const add = (label, action) => { const b = button(label, () => act(g, action)); b.setAttribute("aria-label", `${label}: ${g.title}`); row.append(b); };
  if (g.state !== "dropped") add("Drop", "drop");
  if (["proven", "disproven", "blocked", "dropped"].includes(g.state)) add("Open it again", "open");
  box.append(row);
  return box;
}

/** Draws the plan of a task and keeps it as it stands. */
export async function drawGoals(box, id, attempt) {
  let drawn = "";
  const draw = async () => {
    const plan = await api(`/chats/${id}/plan`), now = JSON.stringify(plan);
    if (now === drawn || !box.isConnected) return;
    const open = [...box.querySelectorAll("details")].map((d) => d.open);
    drawn = now;
    if (!plan.outcome) return box.replaceChildren(el("p", "note", "There is no plan yet. The planner reads and asks first."));
    const act = (g, action) => attempt(async () => { await api(`/chats/${id}/goals`, { goal: `g${g.id}`, action }); await draw(); });
    const count = (s) => plan.goals.filter((g) => g.state === s).length, parts = [el("h2", "", "What is to come out"), el("p", "", plan.outcome)];
    for (const [title, list] of [["Limits", plan.limits], ["Out of scope", plan.outside], ["Assumed", plan.assumptions]]) if (list.length) { const ul = el("ul"); ul.append(...list.map((x) => el("li", "", x))); parts.push(el("h3", "", title), ul); }
    parts.push(el("h2", "", `Goals, ${count("proven")} of ${plan.goals.length - count("dropped")} proven`));
    if (!plan.agreed && plan.goals.length) parts.push(el("p", "note", "You haven't agreed to the plan yet. The planner asks once it is complete."));
    parts.push(...plan.goals.map((g) => drawGoal(id, g, act)));
    if (plan.findings.length) {
      const ul = el("ul", "criteria");
      ul.append(...plan.findings.map((f) => { const li = el("li"); li.append(el("div", "", f.text), el("div", "note", `${f.goal ? `g${f.goal} · ` : ""}shown by: ${f.evidence}`)); return li; }));
      parts.push(el("h2", "", "Found out on the way"), ul);
    }
    const focused = document.activeElement?.getAttribute("aria-label");
    box.replaceChildren(...parts);
    box.querySelectorAll("details").forEach((d, i) => { d.open = open[i] ?? false; });
    if (focused) [...box.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === focused)?.focus();
  };
  await draw();
  keep(box, 2000, draw);
}
