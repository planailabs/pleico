// The MCP servers dialog.
import { $, api, el, fill } from "./core.js";
import { projects } from "./projects.js";

const mcpDialog = $("mcp-dialog"), mcpForm = mcpDialog.querySelector("form"), mcpAlert = mcpDialog.querySelector("[role=alert]");
let drawnServers = "";

function serverStatus(s) {
  if (s.busy) return "Connecting…";
  if (!s.enabled) return "Switched off.";
  if (s.problem) return s.problem;
  if (!s.signedIn) return s.signInUrl ? "Waiting for you to sign in." : "Not signed in.";
  return `${s.tools.length} tools: ${s.tools.join(", ")}`;
}

function drawServers(servers) {
  // Redrawing would take the focus away, so only do it when something changed.
  if (JSON.stringify(servers) === drawnServers) return;
  drawnServers = JSON.stringify(servers);
  $("servers").replaceChildren(...servers.map((s) => {
    const box = el("div", "server");
    box.append(el("strong", "", s.name), el("div", "note", [s.url || s.command, s.header, s.env.length && `sets ${s.env.join(", ")}`, s.scopes && `scopes ${s.scopes}`].filter(Boolean).join(" · ")),
      el("div", "note", [s.project ? `Only for ${projects.find((p) => p.id === s.project)?.name ?? s.project}` : "For every project", s.description].filter(Boolean).join(" · ")), el("div", s.problem && !s.busy ? "bad" : "", serverStatus(s)));
    if (s.signInUrl && !s.busy) {
      const a = el("a", "", `Open the sign-in page of ${s.name}`);
      a.href = s.signInUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
      box.append(a);
    }
    const act = (label, action) => {
      const b = el("button", "", label);
      b.type = "button"; b.disabled = s.busy;
      b.setAttribute("aria-label", `${label} ${s.name}`);
      b.onclick = () => mcpDo(() => api("/mcp/action", { name: s.name, action, origin: location.origin }));
      box.append(b);
    };
    if (s.enabled && s.auth === "oauth") act("Sign in", "sign-in");
    if (s.enabled && s.signedIn) act("Refresh", "refresh");
    if (s.enabled) act("Turn off", "disable"); else act("Turn on", "enable");
    act("Remove", "remove");
    return box;
  }));
  if (!servers.length) $("servers").append(el("p", "note", "None yet. Tools of the servers you add here are available in every chat, or in those of one project."));
}

async function mcpDo(f) {
  mcpAlert.textContent = "";
  try { await f(); drawServers(await api("/mcp")); return true; } catch (e) { mcpAlert.textContent = e.message; }
}

mcpForm.auth.onchange = () => mcpForm.querySelectorAll("[data-for]").forEach((e) => {
  e.hidden = !e.dataset.for.split(" ").includes(mcpForm.auth.value);
  // A hidden field must not be required, or the form couldn't be sent.
  e.querySelectorAll("input, textarea").forEach((i) => { i.disabled = e.hidden; });
});
const lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const variables = (text) => lines(text).map((l) => { const i = l.indexOf("="); if (i < 1) throw new Error(`Not a NAME=value line: ${l}`); return { name: l.slice(0, i).trim(), value: l.slice(i + 1) }; });
mcpForm.onsubmit = async (ev) => {
  ev.preventDefault();
  const fields = Object.fromEntries(["name", "url", "auth", "token", "client_id", "client_secret", "project", "description", "scopes", "header", "header_value", "command"].map((k) => [k, mcpForm.elements[k].value.trim()]));
  if (await mcpDo(() => api("/mcp", { ...fields, args: lines(mcpForm.args.value), env: variables(mcpForm.env.value), origin: location.origin }))) { mcpForm.reset(); mcpForm.auth.onchange(); }
};
$("mcp-close").onclick = () => mcpDialog.close();
$("mcp").onclick = async () => {
  drawnServers = ""; $("servers").replaceChildren(); mcpForm.auth.onchange();
  fill(mcpForm.project, [["", "Every project"], ...projects.map((p) => [p.id, p.name])]);
  mcpDialog.showModal();
  while (mcpDialog.open) {
    try { drawServers(await api("/mcp")); } catch (e) { mcpAlert.textContent = e.message; }
    await new Promise((r) => setTimeout(r, 1000));
  }
};
