// Chats: the list, the conversation, and sending.
import { $, api, button, dialog, el, fill } from "./core.js";
import { config, loadConfig } from "./settings.js";
import { projects } from "./projects.js";

let chats = [], chat = null, next = 0, running = false, live = null, generation = 0, last = "", quiet = 0, cost = 0;
const open = new Map(); // approval id -> its box

function pretty(input) {
  try {
    return Object.entries(JSON.parse(input)).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
  } catch { return input; }
}

function fold(title, body, bad) {
  const d = el("details");
  d.append(el("summary", bad ? "bad" : "", title), el("pre", "", body));
  return d;
}

function firstLine(input) {
  const line = pretty(input).split("\n")[0];
  return line.length > 110 ? line.slice(0, 110) + "…" : line;
}

function render(e) {
  switch (e.kind) {
    case "user": return el("div", "user", e.text);
    case "assistant": {
      const box = el("div");
      if (e.text) box.append(el("div", "assistant", e.text));
      for (const c of e.calls ?? []) box.append(fold(`${c.name} ${firstLine(c.input)}`, pretty(c.input)));
      return box.childNodes.length ? box : null;
    }
    case "tool_result": return fold(`${e.error ? "Failed" : "Result"}: ${e.name}`, e.text ?? "", e.error);
    case "approval_request": {
      const box = el("div", "ask");
      box.append(el("p", "", `Allow ${e.name}?`), el("p", "note", e.text ?? ""), el("pre", "", pretty(e.input ?? "")));
      for (const decision of ["allow", "deny", ...(current()?.project ? ["always"] : [])]) {
        const b = el("button", decision === "allow" ? "main" : "", { allow: "Allow", deny: "Deny", always: "Always allow this" }[decision]);
        b.style.marginRight = "8px";
        b.onclick = () => attempt(() => api(`/chats/${chat}/decisions`, { id: e.id, decision }));
        box.append(b);
      }
      open.set(e.id, box);
      return box;
    }
    case "approval": {
      open.get(e.id)?.querySelectorAll("button").forEach((b) => b.remove());
      open.delete(e.id);
      return el("div", e.error ? "note bad" : "note", e.text);
    }
    case "compact": return fold("Conversation compacted. The model now sees this summary and the most recent messages.", e.text);
    case "context": return fold(e.text ? `Read: ${e.name}` : `No longer applies: ${e.name}`, e.text ?? "");
    case "profile": case "notice": return el("div", "note", e.text);
    case "error": {
      const box = el("div", "bad", e.text + " ");
      const b = el("button", "", "Try again");
      b.onclick = () => attempt(() => api(`/chats/${chat}/retry`, {}));
      box.append(b);
      return box;
    }
  }
  return null;
}

function show(message) { $("log").append(el("div", "bad", message)); $("log").scrollTop = $("log").scrollHeight; }
async function attempt(f) { try { return await f(); } catch (e) { show(e.message); } }

async function poll(mine) {
  while (mine === generation && chat) {
    try {
      const r = await api(`/chats/${chat}/events/${next}`);
      if (mine !== generation) return;
      const log = $("log"), atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      live?.remove(); live = null;
      for (const e of r.events) {
        const node = render(e);
        last = e.kind;
        cost += e.cost ?? 0;
        if (node) log.append(node);
        if (e.kind === "assistant" && e.tokens) $("context").textContent = `${Math.round(e.tokens / 1000)}k of ${Math.round(windowOf() / 1000)}k tokens`;
        if (e.kind === "compact") $("context").textContent = "just compacted";
      }
      next = r.next;
      if (cost) $("cost").textContent = `$${cost < 1 ? cost.toFixed(4) : cost.toFixed(2)}`;
      if (r.events.some((e) => e.kind === "profile")) loadChats();
      // A turn that crashed can't say so itself: its log just stops in the middle.
      quiet = !r.running && !r.events.length && ["user", "tool_result", "approval", "approval_request"].includes(last) ? quiet + 1 : 0;
      if (quiet === 3) log.append(render({ kind: "error", text: "The turn ended unexpectedly." }));
      if (r.live) { live = el("div", "assistant", r.live); live.setAttribute("aria-live", "off"); log.append(live); }
      else if (r.running && !open.size) { live = el("div", "note", "Working…"); log.append(live); }
      if (!r.running) for (const box of open.values()) box.querySelectorAll("button").forEach((b) => b.remove());
      if (atEnd && (r.events.length || live)) log.scrollTop = log.scrollHeight;
      if (r.running !== running) { running = r.running; loadChats(); }
      $("go").disabled = $("text").disabled = $("compact").disabled = false;
      $("go").hidden = running; $("compact").disabled = running; $("stop").hidden = !running;
      document.title = "pleico";
    } catch { document.title = "pleico (reconnecting)"; } // The server restarts during a deploy.
    await new Promise((r) => setTimeout(r, running ? 300 : 1200));
  }
}

function select(id) {
  chat = id; next = 0; running = false; live = null; last = ""; quiet = 0; cost = 0; open.clear();
  $("log").replaceChildren(); $("context").textContent = $("cost").textContent = "";
  location.hash = id;
  drawChats();
  poll(++generation);
}

const current = () => chats.find((c) => c.id === chat);
const profileOf = (c) => c?.profile || config.kinds.find((k) => k.name === c?.kind)?.profile || projects.find((p) => p.id === c?.project)?.profile || config.default_profile;
const windowOf = () => config.profiles.find((p) => p.name === profileOf(current()))?.context_window ?? 1000000;

function drawChats() {
  const c = current();
  $("where").textContent = c ? c.workspace + (c.kind ? ` · ${c.kind}` : "") : "No chat selected";
  $("profile").hidden = !c;
  if (c && document.activeElement !== $("profile")) fill($("profile"), config.profiles.map((p) => p.name), profileOf(c));
  const draw = (c) => {
    const b = el("button", "chat", (c.running ? "● " : "") + c.title);
    b.title = c.workspace;
    b.setAttribute("aria-current", c.id === chat);
    b.onclick = () => select(c.id);
    return b;
  };
  const known = projects.filter((p) => chats.some((c) => c.project === p.id));
  const loose = chats.filter((c) => !known.some((p) => p.id === c.project));
  $("chats").replaceChildren(...known.flatMap((p) => [el("h2", "", p.name), ...chats.filter((c) => c.project === p.id).map(draw)]), ...(known.length && loose.length ? [el("h2", "", "Other folders")] : []), ...loose.map(draw));
}

async function loadChats() { chats = await api("/chats"); drawChats(); }

export function redraw() { drawChats(); }

const newDialog = dialog("new-dialog", async (form) => {
  const { id } = await api("/chats", { workspace: form.workspace.value, profile: form.profile.value, kind: form.kind.value, project: form.project.value });
  form.reset();
  await loadChats();
  select(id);
  $("text").disabled = false;
  $("text").focus();
});
$("new").onclick = () => {
  const form = newDialog.querySelector("form");
  fill(form.project, [["", "None, just a folder"], ...projects.map((p) => [p.id, p.name])], current()?.project ?? "");
  const defaultProfile = () => config.kinds.find((k) => k.name === form.kind.value)?.profile || projects.find((p) => p.id === form.project.value)?.profile || config.default_profile;
  fill(form.kind, [["", "Any work"], ...config.kinds.map((k) => [k.name, k.description ? `${k.name}: ${k.description}` : k.name])]);
  fill(form.profile, [["", `Default (${config.default_profile})`], ...config.profiles.map((p) => p.name)]);
  form.kind.onchange = form.project.onchange = () => {
    form.profile.options[0].textContent = `Default (${defaultProfile()})`;
    $("folder-field").hidden = !!form.project.value;
  };
  form.project.onchange();
  newDialog.showModal();
};
$("profile").onchange = () => attempt(async () => { await api(`/chats/${chat}/profile`, { profile: $("profile").value }); await loadChats(); });

$("compact").onclick = () => attempt(() => api(`/chats/${chat}/compact`, {}));
$("stop").onclick = () => attempt(() => api(`/chats/${chat}/stop`, {}));
$("send").onsubmit = async (ev) => {
  ev.preventDefault();
  const text = $("text").value;
  if (!text.trim() || running || $("go").disabled) return;
  $("go").disabled = true;
  if (await attempt(() => api(`/chats/${chat}/messages`, { text }))) { $("text").value = ""; $("log").scrollTop = $("log").scrollHeight; loadChats(); }
  $("go").disabled = false;
};
$("text").onkeydown = (ev) => { if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $("send").requestSubmit(); } };

export async function start(loadMore) {
  await attempt(async () => {
    await loadConfig();
    await loadMore();
    await loadChats();
    const wanted = location.hash.slice(1);
    if (chats.some((c) => c.id === wanted)) select(wanted); else if (chats.length) select(chats[0].id);
  });
  document.body.dataset.ready = "1";
}
