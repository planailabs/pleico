// Ideas and components: what is being worked on right now, the pieces of work there are, and the ideas,
// which may lead to some or not.
import { addPage, api, button, el, fill, go, isAsking, keep, link, section, sure } from "./core.js";
import { markdown } from "./markdown.js";
import { loadMachines, placesOf } from "./machines.js";
import { projects } from "./projects.js";
import { config, editItem } from "./settings.js";
import { ago, glyph, nameOf, WORDS } from "./tasks.js";
import { placeName } from "./thought.js";

const stateOf = (phase) => (phase === "starting" ? "running" : phase);
const going = (run) => ["new", "queued", "starting", "running", "waiting", "paused"].includes(run.phase);
const numbers = (text) => text.split(/[\s,]+/).filter(Boolean).map((n) => { if (!/^\d+$/.test(n)) throw new Error(`"${n}" is not a number of a component or an idea`); return Number(n); });
const named = (b, what) => { b.setAttribute("aria-label", `${b.textContent}: ${what}`); return b; };

/** A task that works on something, with how it stands. */
function runRow(run, about) {
  const row = el("div", "item"), text = el("div"), state = stateOf(run.phase);
  text.append(link(run.title, `task/${run.task}`), el("div", "note", [about, WORDS[state], `${ago(run.created)} old`].filter(Boolean).join(" · ")));
  row.append(glyph(state), text);
  if (state === "waiting") row.append(link("Answer", `task/${run.task}`, "main"));
  return row;
}

// With "all", as from "Go to", also the components that are done.
addPage("ideas", async (box, which) => {
  const alert = el("p", "bad"), now = el("div"), list = el("div"), all = el("div");
  alert.setAttribute("role", "alert");
  let data = { ideas: [], components: [], collecting: [], links: [], runs: [] }, drawn = "", show = which === "all" ? "all" : "open", words = "";
  const open = new Set();
  const attempt = async (f) => { alert.textContent = ""; try { return await f(); } catch (e) { alert.textContent = e.message; alert.scrollIntoView({ block: "center" }); } };
  const change = (path, body) => attempt(async () => { const r = await api(path, body); await load(); return r; });

  const form = el("form"), said = el("textarea"), say = section("Something new");
  form.className = "say"; said.rows = 3; said.placeholder = "What do you have in mind?"; said.setAttribute("aria-label", "A new idea");
  form.append(said, el("button", "main", "Write it down"));
  form.onsubmit = (ev) => { ev.preventDefault(); if (said.value.trim()) change("/ideas/collect", { text: said.value }).then((r) => { if (r) said.value = ""; }); };
  const how = el("p", "note", "An agent writes it down and links it to what is like it. It makes no work of it: for that, reflect on an idea, now or much later. You can also ");
  how.append(link("speak", "recorder"), ".");
  say.append(how, form);

  const filter = el("select"), find = el("input");
  filter.setAttribute("aria-label", "Which components"); find.setAttribute("aria-label", "Find components and ideas"); find.placeholder = "Find"; find.type = "search";
  fill(filter, [["open", "Not done"], ["ready", "Ready to start"], ["done", "Done"], ["all", "All"]], show);
  filter.onchange = () => { show = filter.value; draw(true); };
  find.oninput = () => { words = find.value.toLowerCase(); draw(true); };

  const titleOf = (id) => data.components.find((c) => c.id === id)?.title ?? `component ${id}`;
  const lacks = (c) => c.needs.filter((n) => !data.components.find((x) => x.id === n)?.done);
  const fits = (...texts) => !words || texts.join(" ").toLowerCase().includes(words);

  function editComponent(c) {
    const fields = [
      { key: "title", label: "Title", required: true }, { key: "description", label: "Description, in markdown", type: "textarea", rows: 10 },
      { key: "priority", label: "Priority", type: "select", options: ["High", "Medium", "Low"] },
      { key: "needs", label: "Components it needs first", hint: "Their numbers" }, { key: "ideas", label: "Ideas it comes from", hint: "Their numbers" },
      { key: "repos", label: "Repositories", type: "json", rows: 5, hint: `By a short name: {"shop": {"project": "shop", "git": "https://…", "note": "what has to change"}}. Projects: ${projects.map((p) => p.id).join(", ") || "none yet"}` },
      { key: "kv", label: "Anything else", type: "env", hint: "One NAME=text on each line" },
    ];
    const shown = { priority: "Medium", ...c, needs: (c?.needs ?? []).join(", "), ideas: (c?.ideas ?? []).join(", "), kv: Object.entries(c?.kv ?? {}).map(([name, value]) => ({ name, value })) };
    editItem(c ? `Edit component ${c.id}` : "New component", fields, shown, async (out) => {
      await api("/components/save", { id: c?.id ?? 0, title: out.title, description: out.description, priority: out.priority, needs: numbers(out.needs), ideas: numbers(out.ideas), repos: out.repos ?? {}, kv: Object.fromEntries(out.kv.map((x) => [x.name, x.value])) });
      await load();
    });
  }

  async function start(c) {
    await loadMachines();
    const known = Object.values(c.repos).map((r) => r.project).filter(Boolean), choice = known.length ? known : projects.map((p) => p.id), missing = lacks(c);
    editItem(`Start work on "${c.title}"`, [
      ...(missing.length ? [{ key: "anyway", label: `It needs ${missing.map((n) => `"${titleOf(n)}"`).join(" and ")}, not done yet`, type: "select", options: [["", "Wait with it"], ["yes", "Start anyway"]] }] : []),
      { key: "project", label: "Project to work in", type: "select", options: choice.map((p) => [p, nameOf(p)]) },
      { key: "kind", label: "Kind of work", type: "select", options: [["", "The usual one"], ...config.kinds.map((k) => k.name)] },
      { key: "machine", label: "Works on", type: "select", options: [["", "The machine where pleico runs"], ...new Map(choice.flatMap((p) => placesOf(p)).map((m) => [m[0], m])).values()] },
    ], { anyway: "", project: choice[0] ?? "", kind: "", machine: "" }, async (out) => {
      const { id } = await api("/components/start", { id: c.id, project: out.project, kind: out.kind, machine: out.machine, anyway: out.anyway === "yes" });
      go(`task/${id}`);
    });
  }

  function drawComponent(c) {
    const card = el("section", `goal ${c.done ? "dropped" : ""}`), missing = lacks(c), at = c.runs.filter(going), facts = el("p", "note");
    card.setAttribute("aria-label", `Component ${c.id}: ${c.title}`);
    facts.textContent = [`${c.id}`, `${c.priority} priority`, c.done ? "done" : at.length ? "being worked on" : missing.length ? `needs ${missing.map((n) => `${n}, ${titleOf(n)}`).join("; ")}` : "ready to start", ...Object.entries(c.kv).map(([k, v]) => `${k}: ${v}`)].join(" · ");
    card.append(el("h3", "", c.title), facts);
    const key = `c${c.id}`, more = el("details"), row = el("div", "row-inline");
    more.open = open.has(key); more.ontoggle = () => { if (more.open) open.add(key); else open.delete(key); };
    more.append(el("summary", "", "What it is"), markdown(c.description || "Nothing is written about it yet."));
    const repos = Object.entries(c.repos);
    if (repos.length) { const ul = el("ul"); ul.append(...repos.map(([name, r]) => { const li = el("li", "", `${name}: `); if (r.project) li.append(link(nameOf(r.project), `project/${r.project}`), " "); li.append([r.git, r.note].filter(Boolean).join(", ")); return li; })); more.append(el("p", "note", "Repositories"), ul); }
    const from = data.ideas.filter((i) => c.ideas.includes(i.id));
    if (from.length) more.append(el("p", "note", `From ${from.map((i) => `idea ${i.id}, ${i.title}`).join("; ")}`));
    card.append(more, ...c.runs.map((r) => runRow(r)));
    const act = (label, f, cls) => row.append(named(button(label, f, cls), c.title));
    if (!c.done && !at.length) act("Start…", () => attempt(() => start(c)), missing.length ? "" : "main");
    if (!c.done) act("Split", () => change("/components/split", { id: c.id }));
    act("Edit", () => editComponent(c));
    act(c.done ? "Not done after all" : "Mark as done", () => change("/components/save", { id: c.id, done: !c.done }));
    act("Remove");
    sure(row.lastChild, () => change("/components/remove", { id: c.id }));
    card.append(row);
    return card;
  }

  function drawIdea(i) {
    const box = el("section", "goal"), key = `i${i.id}`, more = el("details"), row = el("div", "row-inline"), out = data.components.filter((c) => c.ideas.includes(i.id)), parts = data.ideas.filter((x) => x.merged_into === i.id);
    const links = data.links.filter((l) => l.one === i.id || l.other === i.id).map((l) => data.ideas.find((x) => x.id === (l.one === i.id ? l.other : l.one))).filter(Boolean);
    const runs = data.runs.filter((r) => r.idea === i.id), last = runs.find((r) => r.what === "reflected"), places = new Map(runs.filter((r) => r.page).map((r) => [r.page, r]));
    box.setAttribute("aria-label", `Idea ${i.id}: ${i.title}`);
    more.open = open.has(key); more.ontoggle = () => { if (more.open) open.add(key); else open.delete(key); };
    more.append(el("summary", "", "Read it"), markdown(i.content));
    box.append(el("h3", "", i.title), el("p", "note", [`${i.id}`, `changed ${ago(i.updated)} ago`, out.length ? `${out.filter((c) => c.done).length} of ${out.length} components done` : "no components", parts.length && `with ${parts.map((p) => p.title).join(", ")}`].filter(Boolean).join(" · ")), more);
    if (links.length) box.append(el("p", "note", `Linked to ${links.map((x) => `idea ${x.id}, ${x.title}`).join("; ")}`));
    if (places.size) { const p = el("p", "note", "Said at "); p.append(...[...places.values()].flatMap((r, n) => [n ? "; " : "", link(placeName(r.page, r.version), r.page)])); box.append(p); }
    if (last) { const p = el("p", "note"); p.append(link(going(last) ? "Being reflected on" : `Reflected on ${ago(last.created)} ago`, `task/${last.task}`)); box.append(p); }
    if (!last || !going(last)) row.append(named(button(last ? "Reflect again" : "Reflect on it", () => change("/ideas/reflect", { id: i.id })), i.title));
    row.append(named(button("Edit", () => editItem(`Edit idea ${i.id}`, [{ key: "title", label: "Title", required: true }, { key: "content", label: "Text, in markdown", type: "textarea", rows: 14 }], i, async (o) => { await api("/ideas/save", { id: i.id, title: o.title, content: o.content }); await load(); })), i.title),
      sure(named(button("Remove"), i.title), () => change("/ideas/remove", { id: i.id })));
    if (i.source) row.append(link("Where it was written down", `task/${i.source}`));
    box.append(row);
    return box;
  }

  function draw(forced) {
    // The age of things moves on by itself.
    const as = JSON.stringify([data, show, words, Math.floor(Date.now() / 60000)]);
    if (!forced && (as === drawn || isAsking(box))) return;
    drawn = as;
    const focused = document.activeElement?.getAttribute("aria-label");
    const busy = data.components.flatMap((c) => c.runs.filter(going).map((r) => runRow(r, `on ${c.title}`)));
    const s = section("Being worked on now");
    s.append(...busy, ...data.collecting.map((r) => runRow(r, "on ideas")));
    if (!busy.length && !data.collecting.length) s.append(el("p", "note", "Nothing at the moment."));
    now.replaceChildren(s);
    const some = data.components.filter((c) => (show === "all" || (show === "done" ? c.done : !c.done && (show === "open" || (!lacks(c).length && !c.runs.some(going))))) && fits(c.title, c.description, c.priority, ...Object.keys(c.repos), ...Object.values(c.kv)));
    list.replaceChildren(...(some.length ? some.map(drawComponent) : [el("p", "note", data.components.length ? "None that fits." : "None yet. They come out of ideas, or you add one.")]));
    const ideas = data.ideas.filter((i) => !i.merged_into && fits(i.title, i.content)), t = section(`Ideas, ${data.ideas.filter((i) => !i.merged_into).length}`);
    t.append(...(ideas.length ? ideas.map(drawIdea) : [el("p", "note", data.ideas.length ? "None that fits." : "None yet.")]));
    all.replaceChildren(t);
    if (focused) [...box.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === focused)?.focus();
  }

  async function load() { data = await api("/ideas"); draw(); }
  const c = section("Components", button("New component", () => editComponent(null))), row = el("div", "row-inline");
  row.append(filter, find);
  c.append(row, list);
  box.append(el("h1", "", "Ideas and components"), alert, now, say, c, all);
  await load();
  keep(box, 3000, load);
});
