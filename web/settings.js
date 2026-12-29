// Providers, profiles, kinds and roles. Every change is sent as the whole configuration, which the
// server checks as a whole.
import { $, api, button, dialog, el, fill } from "./core.js";

export let config = null;
let keys = {};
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
  draw();
}

const names = (list) => config[list].map((x) => x.name);
const EFFORTS = [["", "Don't send"], "low", "medium", "high", "xhigh", "max"];
const KINDS = [["anthropic", "Anthropic API"], ["openai", "OpenAI API (Responses)"], ["chat", "OpenAI-compatible (Chat Completions)"], ["claude", "Claude subscription"]];

// type: text (default), number, price, select, textarea, lines, password
const LISTS = {
  profiles: {
    title: "Profiles", one: "profile",
    blank: () => ({ name: "", provider: config.providers[0]?.name ?? "", model: "", effort: "medium", context_window: 200000, max_output: 32000, price_input: 0, price_cached: 0, price_written: 0, price_output: 0, fallback: "", escalate: "", escalate_after: 0 }),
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
      { key: "fallback", label: "If the provider fails, use", type: "select", options: [["", "Nothing"], ...names("profiles")], hint: "For the rest of the turn" },
      { key: "escalate", label: "When stuck, move up to", type: "select", options: [["", "Nothing"], ...names("profiles")], hint: "For good; the model may ask for it" },
      { key: "escalate_after", label: "Move up after failed calls in a row", type: "number", hint: "0: only when the model asks" },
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
    blank: () => ({ name: "", description: "", profile: "", prompt: "", tools: [] }),
    about: (k) => [k.description, k.profile && `on ${k.profile}`, k.tools.length ? k.tools.join(", ") : "all tools"].filter(Boolean).join(" · "),
    fields: () => [
      { key: "name", label: "Name", required: true },
      { key: "description", label: "Description" },
      { key: "profile", label: "Profile", type: "select", options: [["", "The default"], ...names("profiles")] },
      { key: "prompt", label: "Instructions", type: "textarea" },
      { key: "tools", label: "Tools, one pattern per line", type: "lines", hint: "* stands for anything; empty: every tool. MCP tools are called server__tool" },
    ],
  },
};

const MULTILINE = ["textarea", "lines", "env"];

function rulesField(f, rules) {
  const box = el("fieldset", "full rules");
  box.append(el("legend", "", f.label));
  const add = (r) => {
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
    row.append(button("×", () => row.remove()));
    row.lastChild.setAttribute("aria-label", "Remove this rule");
    more.before(row);
  };
  const more = button("Add a rule", () => add({ action: "allow", tool: "shell", command: "", target: "" }));
  box.append(more);
  rules.forEach(add);
  box.append(el("span", "hint", f.hint));
  return box;
}

const readRules = () => [...$("edit-fields").querySelectorAll(".rule")].map((row) => Object.fromEntries([...row.querySelectorAll("[name]")].map((i) => [i.name, i.value.trim()])));

function field(f, value) {
  if (f.type === "rules") return rulesField(f, value);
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
    input.value = f.type === "lines" ? value.join("\n") : f.type === "env" ? value.map((v) => `${v.name}=${v.value}`).join("\n") : value ?? "";
  }
  label.append(input);
  if (f.hint) label.append(el("span", "hint", f.hint));
  return label;
}

function readField(f, input) {
  if (f.type === "rules") return readRules();
  if (f.type === "env") return input.value.split("\n").filter((l) => l.trim()).map((l) => { const i = l.indexOf("="); if (i < 1) throw new Error(`Not a NAME=value line: ${l}`); return { name: l.slice(0, i).trim(), value: l.slice(i + 1) }; });
  if (f.type === "number" || f.type === "price") return Number(input.value);
  if (f.type === "lines") return input.value.split("\n").map((l) => l.trim()).filter(Boolean);
  return f.type === "textarea" ? input.value : input.value.trim();
}

/** Names are how things refer to each other, so a new name is carried along. */
function rename(c, list, from, to) {
  const swap = (o, k) => { if (o[k] === from) o[k] = to; };
  if (list === "providers") c.profiles.forEach((p) => swap(p, "provider"));
  if (list === "profiles") {
    c.profiles.forEach((p) => { swap(p, "fallback"); swap(p, "escalate"); });
    c.kinds.forEach((k) => swap(k, "profile"));
    for (const k of ["default_profile", "approver_profile", "compaction_profile"]) swap(c, k);
  }
}

// A key may lead into an object: budget.cost
const at = (o, key) => key.split(".").reduce((x, k) => x?.[k], o);
const put = (o, key, value) => { const path = key.split("."), last = path.pop(); path.reduce((x, k) => x[k], o)[last] = value; };

let editing = null;
function edited(form) {
  const out = structuredClone(editing.item);
  for (const f of editing.fields) if (f.key !== "$key") put(out, f.key, readField(f, form.elements[f.key]));
  return out;
}
const editDialog = dialog("edit-dialog", (form) => editing.submit(edited(form), form));

/**
 * Opens the editor for any object. `extra` is one more button, such as Remove; its `run` gets a function
 * that reads the form. `extra.save` is another word for Save.
 */
export function editItem(title, fields, item, submit, extra) {
  editing = { fields, item, submit };
  $("edit-title").textContent = title;
  $("edit-fields").replaceChildren(...fields.map((f) => field(f, f.key === "$key" ? "" : at(item, f.key))));
  const alert = editDialog.querySelector("[role=alert]");
  alert.textContent = "";
  $("edit-extra").replaceChildren(...(extra?.label ? [button(extra.label, async () => { try { await extra.run(() => edited(editDialog.querySelector("form"))); editDialog.close(); } catch (e) { alert.textContent = e.message; } })] : []));
  editDialog.querySelector("button[value=ok]").textContent = extra?.save ?? "Save";
  editDialog.showModal();
}

async function submitItem(list, index, item, out, form) {
  await save((c) => {
    if (index < 0) c[list].push(out);
    else { c[list][index] = out; if (item.name !== out.name) rename(c, list, item.name, out.name); }
  });
  const key = form.elements.$key?.value.trim();
  if (key) { await api("/keys", { provider: out.name, key: key === "-" ? "" : key }); await loadConfig(); draw(); }
}

function edit(list, index) {
  const spec = LISTS[list], item = index < 0 ? spec.blank() : config[list][index], fields = spec.fields(item);
  editItem(index < 0 ? `New ${spec.one}` : `Edit ${spec.one} ${item.name}`, fields, item, (out, form) => submitItem(list, index, item, out, form));
}

const settingsDialog = $("settings-dialog"), alert = settingsDialog.querySelector("[role=alert]");
async function attempt(f) { alert.textContent = ""; try { await f(); } catch (e) { alert.textContent = e.message; draw(); } }

function draw() {
  const lists = Object.entries(LISTS).map(([list, spec]) => {
    const section = el("section"), head = el("header");
    head.append(el("h3", "", spec.title), button(`New ${spec.one}`, () => edit(list, -1)));
    section.append(head, ...config[list].map((item, i) => {
      const row = el("div", "item"), text = el("div");
      text.append(el("strong", "", item.name), el("div", "note", spec.about(item)));
      const act = (label, f) => { const b = button(label, f); b.setAttribute("aria-label", `${label} ${spec.one} ${item.name}`); return b; };
      row.append(text, act("Edit", () => edit(list, i)), act("Remove", () => attempt(() => save((c) => c[list].splice(i, 1)))));
      return row;
    }));
    return section;
  });
  const roles = el("section"), grid = el("div", "grid");
  const role = (key, label, options) => {
    const l = field({ key, label, type: "select", options }, config[key]);
    l.querySelector("select").onchange = (ev) => attempt(() => save((c) => { c[key] = ev.target.value; }));
    return l;
  };
  const same = [["", "The one doing the work"], ...names("profiles")];
  const auto = el("label", "full"), box = el("input");
  box.type = "checkbox"; box.name = "auto_approve"; box.checked = config.auto_approve;
  box.onchange = () => attempt(() => save((c) => { c.auto_approve = box.checked; }));
  auto.append(box, " Let a model approve safe calls and ask me about the rest");
  const limit = field({ key: "max_tasks", label: "Tasks at once", type: "number", hint: "0: no limit. Subtasks don't count" }, config.max_tasks);
  limit.querySelector("input").onchange = (ev) => attempt(() => save((c) => { c.max_tasks = Number(ev.target.value); }));
  grid.append(role("default_profile", "Default profile", names("profiles")), role("approver_profile", "Approver", same), role("compaction_profile", "Compaction", same), limit, auto);
  roles.append(el("h3", "", "Roles"), grid);
  $("settings-body").replaceChildren(roles, ...lists);
}

$("settings").onclick = () => attempt(async () => { await loadConfig(); draw(); settingsDialog.showModal(); });
$("settings-close").onclick = () => settingsDialog.close();
