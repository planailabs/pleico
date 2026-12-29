// MCP servers: of every project on their own page, and of one project in its tab.
import { $, addPage, api, el, fill, keep, panel, sure } from "./core.js";
import { projects } from "./projects.js";

let mcpForm = null, drawnServers = "", only = "";

function serverStatus(s) {
  const words = { busy: "Connecting…", off: "Switched off.", problem: s.problem, "signing-in": "Waiting for you to sign in.", "signed-out": "Not signed in." }[s.phase];
  if (words) return words;
  return `${s.tools.length} tools: ${s.tools.slice(0, 60).join(", ")}${s.tools.length > 60 ? ` and ${s.tools.length - 60} more` : ""}`;
}

function drawServers(all) {
  const servers = only ? all.filter((s) => s.project === only) : all;
  // Redrawing would take the focus away, so only do it when something changed.
  if (JSON.stringify(servers) === drawnServers) return;
  drawnServers = JSON.stringify(servers);
  $("servers").replaceChildren(...servers.map((s) => {
    const box = el("div", "server");
    box.append(el("strong", "", s.name), el("div", "note", [s.url || s.command, s.header, s.env.length && `sets ${s.env.join(", ")}`, s.scopes && `scopes ${s.scopes}`].filter(Boolean).join(" · ")),
      el("div", "note", [s.project ? `Only for ${projects.find((p) => p.id === s.project)?.name ?? s.project}` : "For every project", s.description].filter(Boolean).join(" · ")), el("div", s.phase === "problem" ? "bad" : "", serverStatus(s)));
    if (s.phase === "signing-in") {
      const a = el("a", "", `Open the sign-in page of ${s.name}`);
      a.href = s.signInUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
      box.append(a);
    }
    const act = (label, action) => {
      const b = el("button", "", label);
      b.type = "button"; b.disabled = s.busy;
      b.setAttribute("aria-label", `${label} ${s.name}`);
      b.onclick = () => mcpDo(() => api("/mcp/action", { name: s.name, action, origin: location.origin }));
      if (action === "remove") sure(b, b.onclick);
      box.append(b);
    };
    if (s.enabled && s.auth === "oauth") act("Sign in", "sign-in");
    if (s.enabled && s.signedIn) act("Refresh", "refresh");
    if (s.enabled) act("Turn off", "disable"); else act("Turn on", "enable");
    act("Remove", "remove");
    const offer = el("select");
    offer.setAttribute("aria-label", `When tasks see the tools of ${s.name}`);
    fill(offer, [["auto", `Automatic: ${s.tools.length > 30 ? "looked for, as there are many" : "offered from the start"}`], ["always", "Offered from the start"], ["needed", "Looked for when needed"]], s.offer);
    offer.onchange = () => mcpDo(() => api("/mcp/action", { name: s.name, action: "offer", offer: offer.value, origin: location.origin }));
    box.append(offer);
    return box;
  }));
  if (!servers.length) $("servers").append(el("p", "note", "None yet. Tools of the servers you add here are available in every chat, or in those of one project."));
}

async function mcpDo(f) {
  return await mcp.attempt(async () => { await f(); drawServers(await api("/mcp")); return true; });
}

const onKind = () => mcpForm.querySelectorAll("[data-for]").forEach((e) => {
  e.hidden = !e.dataset.for.split(" ").includes(mcpForm.auth.value);
  // A hidden field must not be required, or the form couldn't be sent.
  e.querySelectorAll("input, textarea").forEach((i) => { i.disabled = e.hidden; });
});
const lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const variables = (text) => lines(text).map((l) => { const i = l.indexOf("="); if (i < 1) throw new Error(`Not a NAME=value line: ${l}`); return { name: l.slice(0, i).trim(), value: l.slice(i + 1) }; });
const onSubmit = async (ev) => {
  ev.preventDefault();
  const fields = Object.fromEntries(["name", "url", "auth", "token", "client_id", "client_secret", "project", "description", "scopes", "header", "header_value", "command", "offer"].map((k) => [k, mcpForm.elements[k].value.trim()]));
  if (await mcpDo(() => api("/mcp", { ...fields, args: lines(mcpForm.args.value), env: variables(mcpForm.env.value), origin: location.origin }))) { mcpForm.reset(); if (only) mcpForm.project.value = only; onKind(); }
};
/** With a project, only the servers of its own. */
export const mcp = panel(async (body, project) => {
  only = project ?? ""; drawnServers = "";
  body.replaceChildren($("mcp-view").content.cloneNode(true));
  mcpForm = body.querySelector("form");
  mcpForm.auth.onchange = onKind;
  mcpForm.onsubmit = onSubmit;
  onKind();
  fill(mcpForm.project, [["", "Every project"], ...projects.map((p) => [p.id, p.name])], only);
  $("mcp-for").hidden = !!only;
  keep(body, 1000, async () => drawServers(await api("/mcp")));
  drawServers(await api("/mcp"));
});

addPage("mcp", async (box) => { box.append(el("h1", "", "MCP servers")); await mcp.show(box); });
