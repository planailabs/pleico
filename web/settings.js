// Providers, profiles, kinds and roles. Every change is sent as the whole configuration, which the
// server checks as a whole.
import { $, api, button, dialog, el, fill, keep, panel, readObject, section, sure } from "./core.js";

export let config = null;
let keys = {}, machines = [];
const listeners = [];
export const onConfigChange = (f) => listeners.push(f);

export async function loadConfig() {
  ({ config, keys } = await api("/config"));
  for (const f of listeners) f();
}

async function save(change) {
  const copy = structuredClone(config);
  change(copy);
  await api("/config", copy);
  await loadConfig();
  await Promise.all([general.refresh(), models.refresh()]);
}

/** The profiles for a select, each with its model; `first` is what an empty choice means. */
export const profileOptions = (first) => [...(first === undefined ? [] : [["", first]]), ...config.profiles.map((p) => [p.name, p.model === p.name ? p.name : `${p.name} (${p.model})`])];
const names = (list) => config[list].map((x) => x.name);
const EFFORTS = [["", "Don't send"], "low", "medium", "high", "xhigh", "max"];
const KINDS = [["anthropic", "Anthropic API"], ["openai", "OpenAI API (Responses)"], ["chat", "OpenAI-compatible (Chat Completions)"], ["claude", "Claude subscription"]];

// type: text (default), number, price, select, textarea, code, json, lines, password
const LISTS = {
  profiles: {
    title: "Profiles", one: "profile",
    blank: () => ({ name: "", params: "", provider: config.providers[0]?.name ?? "", model: "", effort: "medium", context_window: 200000, max_output: 32000, price_input: 0, price_cached: 0, price_written: 0, price_output: 0, fallback: "", escalate: "", escalate_after: 0, result_limit: 0 }),
    about: (p) => [`${p.provider} / ${p.model}`, p.effort && `effort ${p.effort}`, `${p.context_window / 1000}k context`, p.fallback && `falls back to ${p.fallback}`, p.escalate && `escalates to ${p.escalate}`, config.default_profile === p.name && "default"].filter(Boolean).join(" · "),
    fields: () => [
      { key: "name", label: "Name", required: true },
      { key: "provider", label: "Provider", type: "select", options: names("providers") },
      { key: "model", label: "Model", required: true },
      { key: "effort", label: "Effort", type: "select", options: EFFORTS },
      { key: "context_window", label: "Context window, tokens", type: "number", hint: "Compacts at 80%" },
      { key: "max_output", label: "Longest reply, tokens", type: "number" },
      { key: "price_input", label: "Input, $ per million", type: "price" },
      { key: "price_output", label: "Output, $ per million", type: "price" },
      { key: "price_cached", label: "Cached input, $ per million", type: "price", hint: "0: as input" },
      { key: "price_written", label: "Cache writes, $ per million", type: "price", hint: "0: as input" },
      { key: "fallback", label: "If the provider fails, use", type: "select", options: profileOptions("Nothing"), hint: "For the rest of the turn" },
      { key: "escalate", label: "When stuck, move up to", type: "select", options: profileOptions("Nothing"), hint: "For good; the model may ask for it" },
      { key: "escalate_after", label: "Move up after failed calls in a row", type: "number", hint: "0: only when the model asks" },
      { key: "result_limit", label: "Longest result shown whole, bytes", type: "number", hint: "Longer ones are cut, and the model reads the rest if it needs it. 0: 30000" },
      { key: "params", label: "Other settings, as JSON", type: "textarea", rows: 3, hint: 'Sent with each request as they are, such as {"temperature": 0.2}. Claude models refuse temperature, top_p and top_k; the subscription takes none' },
    ],
  },
  providers: {
    title: "Providers", one: "provider",
    blank: () => ({ name: "", kind: "chat", base_url: "", key_env: "" }),
    about: (p) => [KINDS.find(([k]) => k === p.kind)[1], p.base_url, { subscription: "uses the `claude` login", stored: "key stored here", environment: "key from the environment", missing: "no key" }[keys[p.name]]].filter(Boolean).join(" · "),
    fields: (p) => [
      { key: "name", label: "Name", required: true },
      { key: "kind", label: "Speaks", type: "select", options: KINDS },
      { key: "base_url", label: "Base URL", hint: "Such as https://api.deepseek.com/v1 or http://localhost:11434/v1. Empty: the vendor's own" },
      { key: "key_env", label: "Environment variable of the key", hint: "Empty: ANTHROPIC_API_KEY or OPENAI_API_KEY" },
      { key: "$key", label: "API key", type: "password", hint: keys[p.name] === "stored" ? "One is stored. Enter another to replace it, or a single - to forget it" : "Stored unencrypted in a file only you can read. Empty: use the environment" },
    ],
  },
  kinds: {
    title: "Kinds of work", one: "kind",
    blank: () => ({ name: "", description: "", profile: "", prompt: "", tools: [], state_machine: "", planner: false }),
    about: (k) => [k.description, k.profile && `on ${k.profile}`, k.tools.length ? k.tools.join(", ") : "all tools", k.state_machine && `by the state machine ${k.state_machine}`, k.planner && "plans"].filter(Boolean).join(" · "),
    fields: () => [
      { key: "name", label: "Name", required: true },
      { key: "description", label: "Description" },
      { key: "profile", label: "Profile", type: "select", options: profileOptions("The default") },
      { key: "state_machine", label: "State machine", type: "select", options: [["", "None: the model works until it is done"], ...machines.map((m) => [m.name, m.allowed ? m.name : `${m.name} (waits for you to allow it)`])], hint: "It decides how the tasks go on. They are written on the page State machines" },
      { key: "planner", label: "Planner", type: "select", options: [["no", "No"], ["yes", "Yes: its tasks set goals, and others work on them"]] },
      { key: "prompt", label: "Instructions", type: "textarea" },
      { key: "tools", label: "Tools, one pattern per line", type: "lines", hint: "* stands for anything; empty: every tool. MCP tools are called server__tool" },
    ],
  },
};

/**
 * What makes a provider the default: the profile that is used without another choice is one of its own.
 * Asks which, if it has several, and for a first one, if it has none. `set` gets the profile's name.
 */
function chooseDefault(provider, set) {
  const own = config.profiles.filter((p) => p.provider === provider).map((p) => p.name);
  if (own.length === 1) return set(own[0]);
  if (own.length) return editItem(`Use ${provider} by default`, [{ key: "profile", label: "With the profile", type: "select", options: own }], { profile: own[0] }, (out) => set(out.profile));
  const spec = LISTS.profiles;
  return editItem(`A profile for ${provider}`, spec.fields(), { ...spec.blank(), name: provider, provider }, async (out) => { await save((c) => { c.profiles.push(out); }); await set(out.name); });
}

const providerOf = (profile) => config.profiles.find((p) => p.name === profile)?.provider;

/** The providers to choose a default from. `chosen` is a profile's name, or empty if `inherited` counts. */
export function defaultProvider(chosen, inherited, set) {
  const s = section("Default provider"), now = providerOf(chosen || inherited);
  s.append(...config.providers.map((p) => {
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", p.name), el("div", "note", p.name === now ? `The default, with the profile ${chosen || inherited}${chosen ? "" : ", as for every project"}` : LISTS.providers.about(p)));
    row.append(text);
    if (p.name !== now || !chosen) row.append(named(button("Set as default", () => set((f) => chooseDefault(p.name, f))), `Set ${p.name} as default for this project`));
    return row;
  }));
  if (chosen) s.append(button("Use the one for every project", () => set((f) => f(""))));
  return s;
}
const named = (b, label) => { b.setAttribute("aria-label", label); return b; };

const MULTILINE = ["textarea", "code", "json", "lines", "env"];

function rulesField(f, rules) {
  const box = el("fieldset", "full rules");
  box.append(el("legend", "", f.label));
  const add = (r, place = (row) => more.before(row)) => {
    const row = el("div", "rule"), action = el("select");
    action.setAttribute("aria-label", "Action");
    action.name = "action";
    fill(action, [["allow", "Allow"], ["auto", "Approver"], ["ask", "Ask me"], ["deny", "Deny"]], r.action);
    row.append(action);
    for (const [key, hint] of [["tool", "tool"], ["command", "command"], ["target", "path or URL"]]) {
      const input = el("input");
      Object.assign(input, { name: key, value: r[key], placeholder: `any ${hint}` });
      input.setAttribute("aria-label", hint);
      row.append(input);
    }
    const acts = el("span", "rule-acts"), act = (sign, label, f) => acts.append(named(button(sign, f), label));
    act("↑", "Move this rule up", (ev) => { const before = row.previousElementSibling; if (before?.classList.contains("rule")) { before.before(row); ev.target.focus(); } });
    act("↓", "Move this rule down", (ev) => { const after = row.nextElementSibling; if (after?.classList.contains("rule")) { after.after(row); ev.target.focus(); } });
    act("×", "Remove this rule", () => row.remove());
    row.append(acts);
    place(row);
    return row;
  };
  const more = el("span");
  // On top, where it counts before all others.
  box.append(button("Add a rule", (ev) => add({ action: "allow", tool: "shell", command: "", target: "" }, (row) => ev.target.after(row)).querySelector("select").focus()), more);
  rules.forEach((r) => add(r));
  box.append(el("span", "hint", f.hint));
  return box;
}

const readRules = (form) => [...form.querySelectorAll(".rule")].map((row) => Object.fromEntries([...row.querySelectorAll("[name]")].map((i) => [i.name, i.value.trim()])));

/** Any number of `options`. A value that isn't one of them gets a box as well, so that saving doesn't drop it. */
function checksField(f, values) {
  const box = el("fieldset", "full checks");
  box.append(el("legend", "", f.label));
  for (const [value, text] of [...f.options, ...values.filter((v) => !f.options.some(([o]) => o === v)).map((v) => [v, v])]) {
    const label = el("label", "check");
    label.append(Object.assign(el("input"), { type: "checkbox", name: f.key, value, checked: values.includes(value) }), ` ${text}`);
    box.append(label);
  }
  if (f.hint) box.append(el("span", "hint", f.hint));
  return box;
}

function field(f, value) {
  if (f.type === "rules") return rulesField(f, value);
  if (f.type === "checks") return checksField(f, value);
  const label = el("label", MULTILINE.includes(f.type) ? "full" : "", f.label);
  const input = el(f.type === "select" ? "select" : MULTILINE.includes(f.type) ? "textarea" : "input");
  input.name = f.key;
  if (f.type === "select") fill(input, f.options, value);
  else {
    if (f.type === "number" || f.type === "price") { input.type = "number"; input.min = 0; input.required = true; input.step = f.type === "price" ? "any" : 1; }
    if (f.type === "password") { input.type = "password"; input.autocomplete = "off"; }
    if (f.required) input.required = true;
    if (f.fixed) input.readOnly = true;
    if (f.rows) input.rows = f.rows;
    // Tab leaves it like any other field, so that the keyboard is never caught in it.
    if (f.type === "code" || f.type === "json") { input.className = "code"; input.spellcheck = false; }
    input.value = f.type === "lines" ? value.join("\n") : f.type === "env" ? value.map((v) => `${v.name}=${v.value}`).join("\n") : f.type === "json" ? (value ? JSON.stringify(value, null, 2) : "") : value ?? "";
  }
  label.append(input);
  if (f.hint) label.append(el("span", "hint", f.hint));
  return label;
}

function readField(f, input, form) {
  if (f.type === "rules") return readRules(form);
  if (f.type === "checks") return [...form.querySelectorAll(`[name="${f.key}"]:checked`)].map((i) => i.value);
  if (f.type === "env") return input.value.split("\n").filter((l) => l.trim()).map((l) => { const i = l.indexOf("="); if (i < 1) throw new Error(`Not a NAME=value line: ${l}`); return { name: l.slice(0, i).trim(), value: l.slice(i + 1) }; });
  if (f.type === "number" || f.type === "price") return Number(input.value);
  if (f.type === "lines") return input.value.split("\n").map((l) => l.trim()).filter(Boolean);
  if (f.type === "json") return readObject(input.value, f.label);
  return f.type === "textarea" || f.type === "code" ? input.value : input.value.trim();
}

/** Names are how things refer to each other, so a new name is carried along. */
function rename(c, list, from, to) {
  const swap = (o, k) => { if (o[k] === from) o[k] = to; };
  if (list === "providers") c.profiles.forEach((p) => swap(p, "provider"));
  if (list === "profiles") {
    c.profiles.forEach((p) => { swap(p, "fallback"); swap(p, "escalate"); });
    c.kinds.forEach((k) => swap(k, "profile"));
    for (const k of ["default_profile", "approver_profile", "compaction_profile", "design_profile"]) swap(c, k);
    c.critics = c.critics.map((p) => (p === from ? to : p));
  }
  if (list === "kinds") { swap(c, "default_kind"); for (const k of Object.keys(c.kinds_from)) swap(c.kinds_from, k); }
}

// A key may lead into an object: budget.cost
const at = (o, key) => key.split(".").reduce((x, k) => x?.[k], o);
const put = (o, key, value) => { const path = key.split("."), last = path.pop(); path.reduce((x, k) => x[k], o)[last] = value; };

function read(form, { fields, item }) {
  const out = structuredClone(item);
  for (const f of fields) if (!f.key.startsWith("$")) put(out, f.key, readField(f, form.elements[f.key], form));
  return out;
}

/** The same editor as part of a page. `submit` returns what to say once it is saved. */
export function editForm(fields, item, submit, label = "Save") {
  const form = el("form"), grid = el("div", "grid"), said = el("p", "note"), alert = el("p", "bad");
  alert.setAttribute("role", "alert"); said.setAttribute("role", "status");
  grid.append(...fields.map((f) => field(f, at(item, f.key))));
  form.append(grid, alert, said, el("button", "main", label));
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    alert.textContent = said.textContent = "";
    try { said.textContent = (await submit(read(form, { fields, item }))) ?? "Saved."; } catch (e) { alert.textContent = e.message; }
  };
  return form;
}

let editing = null;
const editDialog = dialog("edit-dialog", (form) => editing.submit(read(form, editing), form));

/**
 * Opens the editor for any object. `extra` is one more button, such as Remove; its `run` gets a function
 * that reads the form. `final`: it can't be undone, so it asks first. `extra.save` is another word for Save.
 */
export function editItem(title, fields, item, submit, extra) {
  editing = { fields, item, submit };
  $("edit-title").textContent = title;
  $("edit-fields").replaceChildren(...fields.map((f) => field(f, f.key === "$key" ? "" : at(item, f.key))));
  const alert = editDialog.querySelector("[role=alert]");
  alert.textContent = "";
  const run = async () => { try { await extra.run(() => read(editDialog.querySelector("form"), editing)); editDialog.close(); } catch (e) { alert.textContent = e.message; } };
  $("edit-extra").replaceChildren(...(extra?.label ? [extra.final ? sure(button(extra.label), run) : button(extra.label, run)] : []));
  editDialog.querySelector("button[value=ok]").textContent = extra?.save ?? "Save";
  editDialog.showModal();
}

// --- A profile at an endpoint that isn't a provider yet ---

const NEW = "$new";

/** The fields of a profile, with those of a new endpoint after the provider. */
function withEndpoint(fields) {
  return fields.flatMap((f) => (f.key !== "provider" ? [f] : [
    { ...f, options: [...f.options, [NEW, "Another one, OpenAI-compatible…"]] },
    { key: "$url", label: "Base URL", required: true, hint: "Such as https://openrouter.ai/api/v1 or http://localhost:11434/v1" },
    { key: "$key", label: "API key", type: "password", hint: "Stored unencrypted in a file only you can read. Empty: none is sent" },
  ]));
}

/** Shows the fields of the endpoint only while there is a new one. */
function followProvider(form, creating) {
  const { provider, effort } = form.elements;
  const show = () => {
    for (const key of ["$url", "$key"]) { const input = form.elements[key]; input.disabled = input.closest("label").hidden = provider.value !== NEW; }
  };
  // Many models elsewhere refuse an effort.
  provider.addEventListener("change", () => { if (creating && provider.value === NEW) effort.value = ""; show(); });
  show();
}

/** The provider for the endpoint in the form: one that is there already, or a new one named after its host. */
function endpoint(form) {
  const typed = form.elements.$url.value.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, ""), key = form.elements.$key.value.trim();
  if (!URL.canParse(typed)) throw new Error("The base URL must be a whole address, such as https://api.example.com/v1");
  const same = !key && config.providers.find((p) => p.kind === "chat" && p.base_url === typed);
  if (same) return { name: same.name };
  const host = new URL(typed).hostname.replace(/^(api|www)\./, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "endpoint";
  let name = host;
  for (let i = 2; names("providers").includes(name); i++) name = `${host}-${i}`;
  return { name, key, add: { name, kind: "chat", base_url: typed, key_env: "" } };
}

async function submitProfile(index, item, out, form) {
  if (out.provider !== NEW) return submitItem("profiles", index, item, out, form);
  const { name, key, add } = endpoint(form);
  // Before anything is saved: the server would only refuse it afterwards.
  if (key && !/^[!-~]+$/.test(key)) throw new Error("A key has no spaces, line breaks or special characters");
  await submitItem("profiles", index, item, { ...out, provider: name }, form, add);
  // Also without one: a provider of this name that was removed may have left its key, which isn't for this address.
  if (add) { await api("/keys", { provider: name, key }); await loadConfig(); await models.refresh(); }
}

async function submitItem(list, index, item, out, form, provider) {
  await save((c) => {
    if (provider) c.providers.push(provider);
    if (index < 0) c[list].push(out);
    else { c[list][index] = out; if (item.name !== out.name) rename(c, list, item.name, out.name); }
  });
  const key = list === "providers" && form.elements.$key.value.trim();
  if (key) { await api("/keys", { provider: out.name, key: key === "-" ? "" : key }); await loadConfig(); await models.refresh(); }
}

async function edit(list, index) {
  if (list === "kinds") machines = await api("/state-machines");
  const spec = LISTS[list], item = index < 0 ? spec.blank() : config[list][index], own = spec.fields(item), fields = list === "profiles" ? withEndpoint(own) : own;
  const shown = list === "kinds" ? { ...item, planner: item.planner ? "yes" : "no" } : item;
  editItem(index < 0 ? `New ${spec.one}` : `Edit ${spec.one} ${item.name}`, fields, shown, (out, form) => (list === "profiles" ? submitProfile(index, item, out, form) : submitItem(list, index, item, list === "kinds" ? { ...out, planner: out.planner === "yes" } : out, form)));
  if (list === "profiles") followProvider(editDialog.querySelector("form"), index < 0);
}

/** Providers, profiles and kinds of work. */
export const models = panel((body) => {
  body.replaceChildren(...Object.entries(LISTS).map(([list, spec]) => {
    const s = section(spec.title, button(`New ${spec.one}`, () => models.attempt(() => edit(list, -1))));
    s.append(...config[list].map((item, i) => {
      const row = el("div", "item"), text = el("div");
      text.append(el("strong", "", item.name), el("div", "note", spec.about(item)));
      const act = (label, f) => { const b = button(label, f); b.setAttribute("aria-label", `${label} ${spec.one} ${item.name}`); return b; };
      const used = list === "profiles" ? config.default_profile === item.name : list === "providers" && providerOf(config.default_profile) === item.name;
      if (used && list === "providers") text.append(el("div", "note", `The default, with the profile ${config.default_profile}`));
      const set = (name) => save((c) => { c.default_profile = name; });
      row.append(text);
      if (!used && list !== "kinds") row.append(act("Set as default", () => models.attempt(() => (list === "profiles" ? set(item.name) : chooseDefault(item.name, set)))));
      row.append(act("Edit", () => models.attempt(() => edit(list, i))), sure(act("Remove"), () => models.attempt(() => save((c) => c[list].splice(i, 1)))));
      return row;
    }));
    return s;
  }));
});

/** Who does what, and how much at once. */
export const general = panel((body) => {
  const s = section("Tasks and approval"), grid = el("div", "grid");
  // What was refused goes back to what is kept.
  const change = async (f) => { let failed; try { await save(f); } catch (e) { failed = e; } if (failed) { await general.refresh(); await general.attempt(() => { throw failed; }); } };
  const role = (key, label, options) => {
    const l = field({ key, label, type: "select", options }, config[key] ?? "");
    l.querySelector("select").onchange = (ev) => change((c) => { c[key] = ev.target.value; });
    return l;
  };
  const same = profileOptions("The one doing the work");
  const auto = el("label", "full"), box = el("input");
  box.type = "checkbox"; box.name = "auto_approve"; box.checked = config.auto_approve;
  box.onchange = () => change((c) => { c.auto_approve = box.checked; });
  auto.append(box, " Let a model approve safe calls and ask me about the rest");
  const limit = field({ key: "max_tasks", label: "Tasks at once", type: "number", hint: "0: no limit. Subtasks don't count" }, config.max_tasks);
  // How it stands to the limit, as long as this is shown. Subtasks are left out, as they are of the limit.
  const now = limit.querySelector(".hint").appendChild(el("span")), count = async () => { const top = (await api("/chats")).filter((t) => !t.parent), n = (...states) => top.filter((t) => states.includes(t.state)).length, text = `. Now ${n("running", "waiting")} at work, ${n("queued")} in the queue`; if (now.textContent !== text) now.textContent = text; };
  count().catch(() => {});
  keep(s, 3000, count);
  limit.querySelector("input").onchange = (ev) => change((c) => { c.max_tasks = Number(ev.target.value); });
  grid.append(role("default_profile", "Default profile", profileOptions()), role("approver_profile", "Approver", same), role("compaction_profile", "Compaction", same), role("design_profile", "Designer of prompts", [["", "The default"], ...profileOptions()]), limit, auto);
  s.append(grid);
  const critics = section("Critics");
  critics.append(el("p", "note", "Another model that looks for what is wrong with a task's work, when the task or you ask for it. The first one that isn't the author's own model is taken."), editForm([
    { key: "critics", label: "Profiles for critics, one per line, the first choice first", type: "lines", hint: `There are ${config.profiles.map((p) => p.name).join(", ")}` },
  ], config, (out) => save((c) => { c.critics = out.critics; })));
  const kinds = section("Kind of work of tasks that don't name one"), which = (none) => [["", none], ...names("kinds")];
  kinds.append(editForm([
    { key: "default_kind", label: "Usually", type: "select", options: which("Any work") },
    ...[["subtask", "Subtasks"], ["cron", "Tasks by the clock"], ["trigger", "Tasks of triggers"], ["agent", "Tasks of outside agents"]].map(([key, label]) => ({ key: `kinds_from.${key}`, label, type: "select", options: which("As usual, or as their project says") })),
  ], config, (out) => save((c) => { c.default_kind = out.default_kind; c.kinds_from = out.kinds_from; })));
  const words = section("Your instructions");
  words.append(editForm([
    { key: "approver_prompt", label: "For the approver, in every project", type: "textarea", hint: "Such as: Never let a call reach production hosts" },
    { key: "reviewer_prompt", label: "For whoever reviews a merge, in every project", type: "textarea", hint: "Such as: Every change needs a test that fails without it" },
  ], config, (out) => save((c) => { c.approver_prompt = out.approver_prompt; c.reviewer_prompt = out.reviewer_prompt; })));
  body.replaceChildren(s, critics, kinds, words);
});
