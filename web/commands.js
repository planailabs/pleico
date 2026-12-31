// Suggestions for what a message can begin with: /goal and what belongs to it.
import { el } from "./core.js";

// What is put in, what follows it, and what it does. `open`: only for a task that has a goal.
const COMMANDS = [
  { put: "/goal ", then: "what is to be reached", about: "Keep the task at it, round after round, until it says that it is reached" },
  { put: "/goal:verified ", then: "what is to be reached", about: "The same, but another agent has to confirm that it is reached" },
  { put: "/goal edit ", then: "the new words", about: "Change the goal", open: true },
  { put: "/goal pause", about: "No more rounds for now", open: true },
  { put: "/goal resume", about: "Go on with a paused or blocked goal", open: true },
  { put: "/goal clear", about: "Drop the goal", open: true },
];
let made = 0;

/** Offers them under a text field while it holds the beginning of one. The box is returned, to be put near it. */
export function suggest(text, hasGoal = () => false) {
  const box = el("ul", "suggest");
  let found = [], at = 0, closed = "";
  box.id = `suggest-${++made}`; box.hidden = true;
  box.setAttribute("role", "listbox"); box.setAttribute("aria-label", "Commands");
  text.setAttribute("aria-autocomplete", "list"); text.setAttribute("aria-controls", box.id);
  const mark = () => {
    [...box.children].forEach((o, i) => o.setAttribute("aria-selected", i === at));
    if (box.hidden) text.removeAttribute("aria-activedescendant"); else text.setAttribute("aria-activedescendant", box.children[at].id);
  };
  const draw = () => {
    const now = text.value;
    // One that is written out has nothing left to suggest.
    found = now.startsWith("/") && now !== closed ? COMMANDS.filter((c) => c.put.startsWith(now) && c.put !== now && (!c.open || hasGoal())) : [];
    at = 0;
    box.hidden = !found.length;
    box.replaceChildren(...found.map((c, i) => {
      const o = el("li");
      o.id = `${box.id}-${i}`;
      o.setAttribute("role", "option");
      o.append(el("strong", "", c.put.trim()), c.then ? ` ${c.then}` : "", el("span", "note", c.about));
      // Before the field loses the focus.
      o.onpointerdown = (ev) => { ev.preventDefault(); take(c); };
      return o;
    }));
    mark();
  };
  const take = (c) => { text.value = c.put; text.focus(); text.setSelectionRange(c.put.length, c.put.length); closed = ""; text.dispatchEvent(new Event("input", { bubbles: true })); };
  text.addEventListener("input", () => { if (text.value !== closed) closed = ""; draw(); });
  text.addEventListener("focus", draw);
  text.addEventListener("blur", () => { box.hidden = true; mark(); });
  // Before the field's own keys, or Enter would send it.
  text.addEventListener("keydown", (ev) => {
    if (box.hidden || ev.isComposing || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { at = (at + (ev.key === "ArrowDown" ? 1 : found.length - 1)) % found.length; mark(); }
    else if (ev.key === "Enter" || ev.key === "Tab") take(found[at]);
    else if (ev.key === "Escape") { closed = text.value; draw(); }
    else return;
    ev.preventDefault(); ev.stopImmediatePropagation();
  }, true);
  return box;
}
