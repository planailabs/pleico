// The MCP servers dialog.
import { $, api, el } from "./core.js";

const mcpDialog = $("mcp-dialog"), mcpForm = mcpDialog.querySelector("form"), mcpAlert = mcpDialog.querySelector("[role=alert]");
let drawnServers = "";

function serverStatus(s) {
  if (s.busy) return "Connecting…";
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
    box.append(el("strong", "", s.name), el("div", "note", s.url), el("div", s.problem && !s.busy ? "bad" : "", serverStatus(s)));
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
    if (s.auth === "oauth") act("Sign in", "sign-in");
    if (s.signedIn) act("Refresh", "refresh");
    act("Remove", "remove");
    return box;
  }));
  if (!servers.length) $("servers").append(el("p", "note", "None yet. Tools of the servers you add here are available in every chat."));
}

async function mcpDo(f) {
  mcpAlert.textContent = "";
  try { await f(); drawServers(await api("/mcp")); return true; } catch (e) { mcpAlert.textContent = e.message; }
}

mcpForm.auth.onchange = () => mcpForm.querySelectorAll("[data-for]").forEach((e) => { e.hidden = e.dataset.for !== mcpForm.auth.value; });
mcpForm.onsubmit = async (ev) => {
  ev.preventDefault();
  const fields = Object.fromEntries(["name", "url", "auth", "token", "client_id", "client_secret"].map((k) => [k, mcpForm.elements[k].value.trim()]));
  if (await mcpDo(() => api("/mcp", { ...fields, origin: location.origin }))) { mcpForm.reset(); mcpForm.auth.onchange(); }
};
$("mcp-close").onclick = () => mcpDialog.close();
$("mcp").onclick = async () => {
  drawnServers = ""; $("servers").replaceChildren(); mcpForm.auth.onchange();
  mcpDialog.showModal();
  while (mcpDialog.open) {
    try { drawServers(await api("/mcp")); } catch (e) { mcpAlert.textContent = e.message; }
    await new Promise((r) => setTimeout(r, 1000));
  }
};
