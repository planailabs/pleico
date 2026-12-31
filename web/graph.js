// The map of a project's system: a tree and a picture of it, each entry with what is known of it, and
// what was changed by whom. The server makes the diagrams' text, and Mermaid draws it.
import { $, api, button, el, go, keep, link, section, sleep } from "./core.js";
import { markdown } from "./markdown.js";
import { config, editItem, profileOptions } from "./settings.js";
import { ago, isActive, loadTasks, tasks } from "./tasks.js";

const DEPTHS = [["1", "1 level"], ["2", "2 levels"], ["3", "3 levels"], ["4", "4 levels"], ["50", "All levels"]];
const AROUND = [["0", "Nothing around it"], ["1", "What is next to it"], ["2", "2 steps around it"], ["3", "3 steps around it"]];
const SHAPES = [["box", "Box"], ["round", "Rounded"], ["pill", "Pill"], ["cylinder", "Cylinder"], ["hexagon", "Hexagon"], ["double", "Double walls"], ["sub", "Slanted"]];

const named = (b, label) => { b.setAttribute("aria-label", label); return b; };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function select(label, options, value, onchange) {
  const s = el("select");
  s.setAttribute("aria-label", label);
  s.append(...options.map(([v, name]) => { const o = el("option", "", name); o.value = v; return o; }));
  s.value = value;
  s.onchange = () => onchange(s.value);
  return s;
}

/** Who wrote something: a link if it was a task. */
function writer(by) {
  const task = /^task:(.+)/.exec(by)?.[1], token = /^api:(.+)/.exec(by)?.[1];
  if (task) return link(tasks.find((t) => t.id === task)?.title ?? "a task", `task/${task}`);
  return document.createTextNode(token ? `an agent with your token ${token}` : by ? by : "you");
}

// --- The picture ---

let library;
/** Large, so it is only loaded for this. */
const mermaid = () => (library ??= import("./mermaid.js").then(({ default: m }) => {
  m.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false, flowchart: { htmlLabels: false, useMaxWidth: false }, maxTextSize: 5e6, maxEdges: 20000, theme: "base" });
  return m;
}));

const DRAWS = new Set(["svg", "g", "defs", "marker", "title", "desc", "path", "rect", "circle", "ellipse", "line", "polygon", "polyline", "text", "tspan"]);
/**
 * The drawing as elements. It is read as XML and not as HTML, and only shapes and text may be in it, so whatever
 * a name in the map says, and whatever Mermaid makes of it, nothing here can run, load or lead anywhere.
 */
export function drawing(svg) {
  const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
  for (const e of [root, ...root.querySelectorAll("*")]) {
    if (!DRAWS.has(e.localName)) throw new Error(`The diagram has something in it that isn't shown here: ${e.localName}`);
    for (const a of e.attributes) if (/^on|href|^src$/i.test(a.localName)) throw new Error(`The diagram has something in it that isn't shown here: ${a.name}`);
  }
  return document.importNode(root, true);
}

// --- The page ---

export async function systemMap(box, project, first) {
  if (first === "history") return drawHistory(box, project.id);
  if (first === "types") return drawTypes(box, project.id);
  const id = project.id, ask = (what, body = {}) => api(`/graph${what && `/${what}`}`, { project: id, ...body });
  let map = await ask(""), part = "", chosen = "", depth = "", around = "1", zoom = 0, drawn = 0, text = "", search = 0;
  const only = new Set(), opened = new Set();
  await loadTasks();

  const alert = el("p", "bad"), said = el("p", "note"), news = el("p", "note"), facts = el("p", "note"), working = el("p", "note");
  alert.setAttribute("role", "alert"); said.setAttribute("role", "status"); news.setAttribute("role", "status");
  const attempt = async (f) => { alert.textContent = ""; try { return await f(); } catch (e) { alert.textContent = e.message; } };
  const of = (key) => map.nodes.find((n) => n.key === key);
  let below = new Map();
  const index = () => { below = new Map(); for (const n of map.nodes) below.set(n.parent, [...(below.get(n.parent) ?? []), n]); };
  const inside = (key) => (below.get(key) ?? []).flatMap((n) => [n, ...inside(n.key)]);
  const path = (key) => { const out = []; for (let n = of(key); n && out.length < 100; n = of(n.parent)) out.unshift(n); return out; };
  const typeOf = (list, name) => map.types[list].find((t) => t.name === name)?.def ?? {};

  /** Writes, says what that did with a way back, and draws what there is now. */
  const write = async (what, body) => {
    const r = await ask(what, body);
    said.replaceChildren(r.text, " ");
    if (r.write) said.append(button("Undo", () => attempt(() => write("undo", { write: r.write }))));
    await refresh();
  };

  const top = section("Map of the system", button("Map the system", () => mapIt(""), "main"), button("New entry", () => attempt(() => editEntry(null, part))), link("Types", `project/${id}/graph/types`), link("History", `project/${id}/graph/history`));
  const about = el("p", "note", "What the system is made of and how the parts are connected. Tasks read it to find their way, and correct it. It says what was true when it was written; nothing here changes by itself.");
  const crumbs = el("nav", "crumbs"), controls = el("div", "row-inline map-controls"), chips = el("div", "chips"), grid = el("div", "map-grid"), ways = el("div", "chips map-switch");
  crumbs.setAttribute("aria-label", "The part that is drawn"); chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Only these edges");
  ways.setAttribute("role", "group"); ways.setAttribute("aria-label", "Show");
  const side = el("div", "map-side"), words = el("input"), tree = el("div", "map-tree"), picture = el("div", "map-picture"), canvas = el("div", "map-canvas"), note = el("p", "note"), entry = el("section", "map-entry");
  Object.assign(words, { type: "search", placeholder: "Search the map" });
  words.setAttribute("aria-label", "Search the map");
  entry.setAttribute("aria-label", "The chosen entry"); canvas.tabIndex = 0;
  entry.hidden = true;

  const show = (which) => { grid.dataset.shows = which; for (const b of ways.children) b.setAttribute("aria-pressed", b.dataset.which === which); };
  for (const [which, label] of [["tree", "List"], ["picture", "Picture"]]) { const b = button(label, () => show(which)); b.dataset.which = which; ways.append(b); }
  show("tree");

  // --- The list ---

  let kind = "";
  const types = select("Only entries of this type", [["", "Every type"], ...map.types.nodes.map((t) => [t.name, t.name])], "", (v) => { kind = v; attempt(drawTree); });
  words.oninput = async () => { const mine = ++search; await sleep(200); if (mine === search && box.isConnected) attempt(drawTree); };
  const row = (n, more) => {
    const r = el("div", "map-row"), kids = below.get(n.key)?.length, b = button(n.title, () => attempt(() => choose(n.key)), "map-name");
    b.dataset.key = n.key;
    b.append(el("span", "note", ` ${n.type}`));
    if (n.key === chosen) b.setAttribute("aria-current", "true");
    if (more && kids) {
      const fold = button(opened.has(n.key) ? "▾" : "▸", () => { if (!opened.delete(n.key)) opened.add(n.key); drawTree(); tree.querySelector(`[data-fold="${n.key}"]`)?.focus(); }, "map-fold");
      fold.dataset.fold = n.key;
      fold.setAttribute("aria-expanded", opened.has(n.key));
      r.append(named(fold, `What is in ${n.title}`));
    } else r.append(el("span", "map-fold"));
    r.append(b);
    return r;
  };
  const branch = (key) => { const list = el("ul"); list.append(...(below.get(key) ?? []).map((n) => { const li = el("li"); li.append(row(n, true)); if (opened.has(n.key) && below.has(n.key)) li.append(branch(n.key)); return li; })); return list; };
  const drawTree = async () => {
    const wanted = words.value.trim(), mine = ++search;
    if (!wanted && !kind) return tree.replaceChildren(branch(""));
    const keys = Object.values(await ask("", { search: wanted, type: kind, below: part })).filter((k) => typeof k === "string");
    if (mine !== search) return;
    const list = el("ul"), found = keys.map(of).filter(Boolean);
    list.append(...found.slice(0, 200).map((n) => { const li = el("li"); li.append(row(n), ...(n.parent ? [el("div", "note map-where", path(n.parent).map((x) => x.title).join(" › "))] : [])); return li; }));
    tree.replaceChildren(el("p", "note", found.length ? `${plural(found.length, "entry", "entries")}${part ? ` in ${of(part).title}` : ""}${found.length > 200 ? ", the first 200" : ""}` : "Nothing fits."), list);
  };

  // --- The picture ---

  /** Until somebody chooses: a part alone is large enough with one level. */
  const usual = () => (part ? "1" : "2");
  const tallest = () => Math.min(620, innerHeight * 0.75);
  const scale = () => {
    const svg = canvas.querySelector("svg");
    if (!svg) return;
    const { width, height } = svg.viewBox.baseVal;
    // At first as wide as the page, but not so small that nothing can be read.
    const now = zoom || Math.min(1, Math.max(0.6, (canvas.clientWidth - 24) / width));
    svg.setAttribute("width", width * now); svg.setAttribute("height", height * now);
    // No taller than what is in it, with room for a scroll bar.
    canvas.style.height = `${Math.min(tallest(), Math.max(160, height * now + 42))}px`;
    return now;
  };
  const zoomBy = (f) => { zoom = Math.min(3, Math.max(0.05, (scale() ?? 1) * f)); scale(); };
  const fit = () => { const svg = canvas.querySelector("svg"); if (!svg) return; const { width, height } = svg.viewBox.baseVal; zoom = Math.min(1, (canvas.clientWidth - 24) / width, (tallest() - 42) / height); scale(); };
  let ids = {};
  const mark = () => {
    for (const g of canvas.querySelectorAll("g[data-id]")) g.classList.toggle("chosen", !!chosen && ids[g.dataset.id] === chosen);
    for (const b of tree.querySelectorAll("[data-key]")) if (b.dataset.key === chosen) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
  };
  const drawPicture = async () => {
    const mine = ++drawn;
    note.textContent = map.nodes.length ? "Drawing…" : "";
    const [m, d] = await Promise.all([mermaid(), ask("draw", { node: part, depth: Number(depth || usual()), around: Number(around), edges: [...only] })]);
    // Waits so that the note shows while a large one is laid out.
    await sleep(0);
    const { svg } = await m.render(`map-${mine}`, d.text);
    if (mine !== drawn || !box.isConnected) return;
    ({ text, ids } = d);
    const made = drawing(svg);
    made.setAttribute("aria-label", `The map ${part ? `around ${of(part)?.title}` : "of the system"}, with ${plural(Object.keys(ids).length, "entry", "entries")}. The list has the same as text`);
    for (const g of made.querySelectorAll("g.node, g.cluster")) if (ids[g.dataset.id]) g.classList.add("clickable");
    canvas.replaceChildren(...(Object.keys(ids).length ? [made] : []));
    zoom = 0; scale(); canvas.scrollTo(0, 0);
    note.textContent = d.note;
    mark();
  };
  canvas.onclick = (ev) => { const key = ids[ev.target.closest("g.node, g.cluster")?.dataset.id]; if (key) attempt(() => choose(key)); };

  const drawControls = () => {
    const all = button("All", () => attempt(() => showPart("")));
    if (!part) all.setAttribute("aria-current", "true");
    crumbs.replaceChildren(el("span", "note", "Drawn: "), all, ...path(part).flatMap((n) => { const b = button(n.title, () => attempt(() => showPart(n.key))); if (n.key === part) b.setAttribute("aria-current", "true"); return [" › ", b]; }));
    const again = () => attempt(drawPicture);
    const copy = button("Copy as Mermaid", () => attempt(async () => { await navigator.clipboard.writeText(text); said.textContent = "Copied. It is the text of the diagram as it is drawn here."; }));
    controls.replaceChildren(select("How deep", DEPTHS, depth || usual(), (v) => { depth = v; again(); }), ...(part ? [select("What is around it", AROUND, around, (v) => { around = v; again(); })] : []),
      named(button("−", () => zoomBy(1 / 1.3)), "Smaller"), named(button("+", () => zoomBy(1.3)), "Larger"), button("Fit", fit), copy);
    chips.replaceChildren(...map.types.edges.map((t) => { const b = button(t.name, () => { if (!only.delete(t.name)) only.add(t.name); b.setAttribute("aria-pressed", only.has(t.name)); again(); }); b.setAttribute("aria-pressed", only.has(t.name)); b.title = t.def.about ?? ""; return b; }));
  };
  const showPart = async (key) => { part = key; drawControls(); if (words.value.trim() || kind) drawTree(); await drawPicture(); };

  // --- One entry ---

  // Not once somebody has gone to another page, whose address it is then.
  const place = (key) => { if (box.isConnected) history.replaceState(null, "", `#/project/${id}/graph${key ? `/${key}` : ""}`); };
  const choose = async (key) => {
    const n = await ask("entry", { key });
    chosen = key; place(key);
    for (const p of path(key).slice(0, -1)) opened.add(p.key);
    if (!words.value.trim() && !kind) drawTree();
    entry.hidden = false;
    drawEntry(n);
    mark();
    if (matchMedia("(max-width: 720px)").matches) entry.scrollIntoView();
  };
  const go2 = (key) => { const b = button(of(key)?.title ?? key, () => attempt(() => choose(key)), "link"); b.title = key; return b; };
  const drawEntry = (n) => {
    const def = typeOf("nodes", n.type), kids = below.get(n.key) ?? [], more = inside(n.key).length;
    const s = section(n.title, button("Show this part", () => { attempt(() => showPart(n.key)); show("picture"); }), button("Edit", () => attempt(() => editEntry(n))), button("Update this part", () => mapIt(n.key)));
    const when = el("p", "note");
    when.append(`${n.key} · ${n.type} · written ${ago(n.at)} ago by `, writer(n.made_by));
    s.append(when);
    if (n.description) s.append(markdown(n.description));
    const table = el("table");
    for (const [k, v] of Object.entries(n.fields)) { const tr = el("tr"); tr.append(el("th", "", k), el("td", "", Array.isArray(v) ? v.join(", ") : `${v}`)); tr.title = def.fields?.[k]?.about ?? ""; table.append(tr); }
    if (table.childNodes.length) s.append(table);
    const list = (title, items) => { if (items.length) { const ul = el("ul", "map-links"); ul.append(...items); s.append(el("h3", "", title), ul); } };
    const line = (...what) => { const li = el("li"); li.append(...what); return li; };
    list("Shown by", n.sources.map((x) => line(el("code", "", x))));
    if (n.parent) list("Is in", [line(go2(n.parent))]);
    list("In it", kids.map((k) => line(go2(k.key), el("span", "note", ` ${k.type}`))));
    const edge = (e, out) => {
      const other = out ? e.to : e.from, extra = [e.label, ...Object.entries(e.fields).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join(" · ");
      return line(el("span", "", out ? `${e.type} ` : ""), go2(other), el("span", "", out ? "" : ` ${e.type} it`), el("span", "note", ` ${extra} `), named(button("Edit", () => attempt(() => editEdge(n.key, e)), "small"), `Edit the edge ${e.from} ${e.type} ${e.to}`));
    };
    list("Edges", [...n.edges.filter((e) => e.from === n.key).map((e) => edge(e, true)), ...n.edges.filter((e) => e.from !== n.key).map((e) => edge(e, false))]);
    const acts = el("div", "row-inline"), past = el("div");
    acts.append(button("New edge", () => attempt(() => editEdge(n.key))), button("New entry in it", () => attempt(() => editEntry(null, n.key))), button("What it said before", () => attempt(async () => { past.replaceChildren(await changes({ node: n.key })); })), button("Remove", () => {
      const all = [more && `${plural(more, "entry", "entries")} in it`, n.edges.length && `${plural(n.edges.length, "edge")}`].filter(Boolean).join(" and "), warning = el("div", "warning");
      warning.append(el("p", "", all ? `This removes ${n.title} with ${all}${more ? ", and the edges of those" : ""}.` : `This removes ${n.title}.`), button("Remove it", () => attempt(async () => { chosen = ""; place(""); if ([n, ...inside(n.key)].some((x) => x.key === part)) part = ""; await write("write", { remove: [{ key: n.key, all: true }] }); })), " ", button("Keep it", () => warning.remove()));
      past.replaceChildren(warning);
    }));
    s.append(acts, past);
    entry.replaceChildren(s);
  };

  /** What happened to an entry or in a write, with a way back to before each. */
  const changes = async (which) => changeList(await ask("history", which), (c) => attempt(() => write("undo", { change: c.id })), true);

  // --- Editing ---

  const keys = el("datalist"); keys.id = "graph-keys";
  const suggest = (...names) => { for (const n of names) $("edit-fields").querySelector(`[name="${n}"]`)?.setAttribute("list", "graph-keys"); };
  const shown = (v) => (Array.isArray(v) ? v.join("\n") : v === undefined || v === null ? "" : `${v}`);
  const fieldForms = (def) => Object.entries(def.fields ?? {}).map(([name, f]) => ({ key: `f_${name}`, label: `${name}${f.needed ? " (needed)" : ""}`, hint: f.about, ...(f.kind === "choice" ? { type: "select", options: [["", "–"], ...f.options] } : f.kind === "bool" ? { type: "select", options: [["", "–"], ["true", "Yes"], ["false", "No"]] } : f.kind === "list" ? { type: "textarea", rows: 3, hint: [f.about, "one per line"].filter(Boolean).join("; ") } : {}) }));
  /** The fields that were changed, as the server takes them: null for one that is to go. */
  const fieldsFrom = (def, out, before) => {
    const now = {};
    for (const k of Object.keys(before)) if (!def.fields?.[k]) now[k] = null;
    for (const [name, f] of Object.entries(def.fields ?? {})) {
      const typed = out[`f_${name}`].trim();
      if (typed === shown(before[name]).trim()) continue;
      if (f.kind === "number" && typed && Number.isNaN(Number(typed))) throw new Error(`${name} has to be a number.`);
      now[name] = !typed ? null : f.kind === "number" ? Number(typed) : f.kind === "bool" ? typed === "true" : f.kind === "list" ? typed.split("\n").map((l) => l.trim()).filter(Boolean) : typed;
    }
    return Object.keys(now).length ? { fields: now } : {};
  };
  const withFields = (item, before) => ({ ...item, ...Object.fromEntries(map.types.nodes.concat(map.types.edges).flatMap((t) => Object.keys(t.def.fields ?? {})).map((k) => [`f_${k}`, shown(before[k])])) });

  function editEntry(n, parent = "", item = withFields(n ? { ...n, sources: n.sources.join("\n") } : { key: parent ? `${parent}.` : "", type: map.types.nodes[0]?.name ?? "", title: "", parent, description: "", sources: "" }, n?.fields ?? {})) {
    const def = typeOf("nodes", item.type);
    editItem(n ? `Edit ${n.title}` : "New entry", [
      { key: "key", label: "Key", required: true, fixed: !!n, hint: n ? "It stays" : "Short, such as api.auth: lowercase letters, digits, dots and dashes. It stays" },
      { key: "type", label: "Type", type: "select", options: map.types.nodes.map((t) => t.name), hint: def.about },
      { key: "title", label: "Title", required: true },
      { key: "parent", label: "Is in", hint: "The key of an entry. Empty: on top" },
      ...fieldForms(def),
      { key: "description", label: "Description, in markdown", type: "textarea", rows: 6 },
      { key: "sources", label: "Files that show it, one per line", type: "textarea", rows: 3, hint: "Such as src/server.c:120-140" },
    ], item, async (out) => {
      const list = out.sources.split("\n").map((l) => l.trim()).filter(Boolean), change = { key: out.key };
      if (!n && of(out.key)) throw new Error(`There already is an entry called ${out.key}.`);
      for (const k of ["type", "title", "parent", "description"]) if (!n || out[k].trim() !== n[k]) change[k] = out[k];
      if (!n || list.join("\n") !== n.sources.join("\n")) change.sources = list;
      Object.assign(change, fieldsFrom(def, out, n?.fields ?? {}));
      if (n && Object.keys(change).length === 1) return;
      chosen = out.key; place(chosen);
      await write("write", { nodes: [change] });
    });
    suggest("parent");
    // Another type has other fields.
    const form = $("edit-fields").closest("form");
    form.elements.type.onchange = () => { const now = { ...item }; for (const e of form.elements) if (e.name in now) now[e.name] = e.value; editEntry(n, parent, now); };
  }

  function editEdge(own, e, item = withFields(e ? { ...e } : { from: own, type: map.types.edges[0]?.name ?? "", to: "", label: "" }, e?.fields ?? {})) {
    const def = typeOf("edges", item.type), known = e ? { from: e.from, type: e.type, to: e.to } : null;
    editItem(e ? `Edit the edge ${e.from} ${e.type} ${e.to}` : "New edge", [
      { key: "from", label: "From", required: true, fixed: !!e, hint: "The key of an entry" },
      { key: "type", label: "Type", ...(e ? { fixed: true } : { type: "select", options: map.types.edges.map((t) => t.name) }), hint: def.about },
      { key: "to", label: "To", required: true, fixed: !!e, hint: "The key of an entry" },
      { key: "label", label: "Label", hint: "A few words, such as what is read" },
      ...fieldForms(def),
    ], item, async (out) => { await write("write", { edges: [{ from: out.from, type: out.type, to: out.to, ...(!e || out.label !== e.label ? { label: out.label } : {}), ...fieldsFrom(def, out, e?.fields ?? {}) }] }); },
    e && { label: "Remove", final: true, run: () => write("write", { remove: [known] }) });
    if (e) return;
    suggest("from", "to");
    const form = $("edit-fields").closest("form");
    form.elements.type.onchange = () => { const now = { ...item }; for (const x of form.elements) if (x.name in now) now[x.name] = x.value; editEdge(own, e, now); };
  }

  function mapIt(key) {
    editItem(key ? `Update ${of(key).title}` : "Map the system", [
      { key: "what", label: "What to look at above all", type: "textarea", rows: 4, hint: `A task reads the project's files and ${key ? "brings this entry, what is in it and its edges up to date" : "writes down what the system is made of; what is there already it corrects"}. Empty: what it finds` },
      { key: "profile", label: "Model profile", type: "select", options: profileOptions("The usual one") },
    ], { what: "", profile: "" }, async (out) => { go(`task/${(await ask("map", { part: key, ...out })).id}`); }, { save: "Start" });
  }

  // --- Together ---

  const drawAll = async () => {
    // Which version of the map a thought is about that is noted here.
    box.dataset.version = map.last?.id ?? 0;
    index();
    if (part && !of(part)) part = "";
    if (chosen && !of(chosen)) chosen = "";
    keys.replaceChildren(...map.nodes.map((n) => { const o = el("option"); o.value = n.key; o.label = n.title; return o; }));
    facts.replaceChildren(...(map.last ? [`${plural(map.nodes.length, "entry", "entries")} and ${plural(map.edges, "edge")} · last written ${ago(map.last.at)} ago by `, writer(map.last.made_by)] : ["Nothing is in it yet. A task can read the project and draw the first one: Map the system."]));
    grid.hidden = ways.hidden = !map.nodes.length;
    entry.hidden = !chosen;
    news.textContent = "";
    drawControls();
    await drawTree();
    if (chosen) await choose(chosen);
    await drawPicture();
  };
  const refresh = async () => { map = await ask(""); await drawAll(); };
  const drawWork = () => {
    const busy = tasks.filter((t) => t.project === id && t.kind === "map" && isActive(t));
    working.replaceChildren(...(busy.length ? ["At work on it: ", ...busy.flatMap((t, i) => [i ? ", " : "", link(t.title, `task/${t.id}`)])] : []));
  };

  side.append(words, types, tree);
  picture.append(crumbs, controls, chips, note, canvas);
  grid.append(side, picture);
  box.append(top, about, facts, working, alert, news, said, ways, grid, entry, keys);
  if (first) { if (map.nodes.some((n) => n.key === first)) chosen = first; else alert.textContent = `There is no entry called ${first}.`; }
  opened.add(""); for (const n of map.nodes) if (!n.parent) opened.add(n.key);
  drawWork();
  await attempt(drawAll);
  keep(box, 4000, async () => {
    await loadTasks();
    drawWork();
    if (news.textContent || (await ask("history", {}).then((h) => h[0]?.id ?? 0)) === (map.last?.id ?? 0)) return;
    // Not by itself, because whoever is reading would lose their place.
    news.replaceChildren("The map was changed. ", button("Show it", () => attempt(refresh)));
  });
}

// --- What was changed ---

const WORDS = { from: "from", to: "to", made_by: "by" };
/** A state as lines, with fields by their names. */
const lines = (v) => Object.fromEntries(Object.entries(v ?? {}).flatMap(([k, x]) => (k === "fields" ? Object.entries(x).map(([f, y]) => [f, y]) : [[WORDS[k] ?? k, x]])).map(([k, x]) => [k, typeof x === "string" ? x : JSON.stringify(x)]).filter(([, x]) => x !== "" && x !== "[]"));

/** `alone`: each says when and by whom, because they are of different writes. */
function changeList(list, back, alone = false) {
  const box = el("div");
  box.append(...Object.values(list).filter((c) => c?.what).map((c) => {
    const row = el("div", "item"), text = el("div"), was = lines(c.was), now = lines(c.now), how = !c.was ? "added" : !c.now ? "removed" : "changed", when = el("div", "note");
    when.append(`${ago(c.at)} ago by `, writer(c.made_by), c.about ? ` (${c.about})` : "");
    text.append(el("strong", "", `${c.key} ${how}`), ...(alone ? [when] : []));
    // One that was added has nothing to go back to that isn't plain from "Remove".
    for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
      // Its name says these already.
      if (was[k] === now[k] || (c.what === "edge" ? ["from", "type", "to"] : ["key"]).includes(k)) continue;
      const line = el("div", "map-change");
      line.append(el("span", "note", `${k}: `), ...(was[k] !== undefined ? [el("del", "", was[k])] : []), " ", ...(now[k] !== undefined ? [el("ins", "", now[k])] : []));
      text.append(line);
    }
    row.append(text, named(button(c.was ? "Go back to before" : "Take it away", () => back(c)), `Undo the change of ${c.key}`));
    return row;
  }));
  if (!box.childNodes.length) box.append(el("p", "note", "Nothing."));
  return box;
}

async function drawHistory(box, project) {
  const alert = el("p", "bad"), said = el("p", "note"), body = el("div"), ask = (what, body = {}) => api(`/graph/${what}`, { project, ...body });
  alert.setAttribute("role", "alert"); said.setAttribute("role", "status");
  const s = section("What was written to the map", link("Back to the map", `project/${project}/graph`));
  s.append(el("p", "note", "Each write was made as a whole, and can be taken back as a whole while nothing in it has changed since."), alert, said, body);
  box.append(s);
  await loadTasks();
  const undo = async (which) => { alert.textContent = ""; try { said.textContent = (await ask("undo", which)).text; await draw(); } catch (e) { alert.textContent = e.message; } };
  const rows = (list) => list.map((w) => {
    const row = el("div", "item"), text = el("div"), when = el("div", "note"), more = el("div");
    when.append(`${ago(w.at)} ago by `, writer(w.made_by), w.about ? ` · ${w.about}` : "");
    text.append(el("strong", "", `Write ${w.id}: ${plural(w.changes, "change")}`), when, more);
    const open = named(button("Show", async () => { if (more.childNodes.length) { more.replaceChildren(); open.textContent = "Show"; return; } try { more.replaceChildren(changeList(await ask("history", { write: w.id }), (c) => undo({ change: c.id }))); open.textContent = "Hide"; } catch (e) { alert.textContent = e.message; } }), `Show write ${w.id}`);
    row.append(text, open, named(button("Undo", () => undo({ write: w.id })), `Undo write ${w.id}`));
    return row;
  });
  const draw = async () => {
    const list = await ask("history"), older = button("Older ones", async () => { const next = await ask("history", { before: list.at(-1).id }); list.push(...next); older.before(...rows(next)); older.hidden = next.length < 50; });
    older.hidden = list.length < 50;
    body.replaceChildren(...(list.length ? rows(list) : [el("p", "note", "Nothing yet.")]), older);
  };
  await draw();
}

// --- Types ---

async function drawTypes(box, project) {
  const alert = el("p", "bad"), body = el("div");
  alert.setAttribute("role", "alert");
  const s = section("Types of the map", link("Back to the map", `project/${project}/graph`));
  s.append(el("p", "note", "What entries and edges there can be, and which fields they have. Every write is checked against this. You and your agents can change it for this project; what you leave as it came gets better with pleico."), alert, body);
  box.append(s);
  let types = await api("/graph/types", { project });
  const change = async (what) => { types = await api("/graph/types", { project, ...what }); draw(); };
  const edit = (list, t) => {
    const edge = list === "edges", def = t?.def ?? { about: "", shape: "box", from: [], to: [], fields: {} };
    editItem(t ? `Type ${t.name}` : edge ? "New type of edge" : "New type of entry", [
      { key: "name", label: "Name", required: true, fixed: !!t, hint: "Lowercase letters, digits and dashes. It stays" },
      ...(edge ? [] : [{ key: "shape", label: "Shape in the picture", type: "select", options: SHAPES }]),
      { key: "about", label: "What it is for", type: "textarea", rows: 2 },
      ...(edge ? [{ key: "from", label: "May start at, one type per line", type: "lines", hint: "Empty: anything" }, { key: "to", label: "May lead to, one type per line", type: "lines", hint: "Empty: anything" }] : []),
      { key: "fields", label: "Fields, as JSON", type: "json", rows: 8, hint: 'Such as {"owner": {"kind": "choice", "options": ["web", "ops"], "needed": true, "about": "Who looks after it"}}. Kinds: text, number, bool, choice, list' },
    ], { name: t?.name ?? "", shape: def.shape ?? "box", about: def.about ?? "", from: def.from ?? [], to: def.to ?? [], fields: Object.keys(def.fields ?? {}).length ? def.fields : null }, async (out) => {
      const next = { about: out.about, ...(edge ? { from: out.from, to: out.to } : { shape: out.shape }) }, patch = {};
      for (const [k, v] of Object.entries(next)) if (JSON.stringify(v) !== JSON.stringify(def[k] ?? (Array.isArray(v) ? [] : ""))) patch[k] = v;
      const fields = difference(def.fields ?? {}, out.fields ?? {});
      if (Object.keys(fields).length) patch.fields = fields;
      if (!t && types[list].some((x) => x.name === out.name)) throw new Error(`There already is a type called ${out.name}.`);
      if (!t || Object.keys(patch).length) await change({ [list]: { [out.name]: patch } });
    }, t && { label: "Remove", final: true, run: () => change({ [list]: { [t.name]: null } }) });
  };
  const draw = () => {
    body.replaceChildren(...[["nodes", "Entries", "New type of entry"], ["edges", "Edges", "New type of edge"]].map(([list, title, more]) => {
      const part = section(title, button(more, () => edit(list)));
      part.append(...types[list].map((t) => {
        const row = el("div", "item"), text = el("div"), f = Object.entries(t.def.fields ?? {}).map(([k, x]) => `${k}${x.needed ? " (needed)" : ""}`).join(", ");
        text.append(el("strong", "", t.name), t.own ? el("span", "note", " changed here") : "", el("div", "", t.def.about ?? ""), ...(f ? [el("div", "note", `Fields: ${f}`)] : []));
        if (list === "edges") text.append(el("div", "note", `From ${t.def.from?.length ? t.def.from.join(", ") : "anything"} to ${t.def.to?.length ? t.def.to.join(", ") : "anything"}`));
        row.append(text, named(button("Edit", () => edit(list, t)), `Edit the type ${t.name}`));
        return row;
      }));
      return part;
    }));
  };
  draw();
}

/** What has to be sent so that `a` becomes `b`: null takes something away. */
function difference(a, b) {
  const plain = (v) => v && typeof v === "object" && !Array.isArray(v), out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    out[k] = !(k in b) ? null : plain(a[k]) && plain(b[k]) ? difference(a[k], b[k]) : b[k];
  }
  return out;
}
