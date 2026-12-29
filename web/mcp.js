// MCP servers: of every project on their own page, and of one project in its tab.
import { $, addPage, api, button, el, fill, isAsking, isBusy, keep, panel, redraw, sure } from "./core.js";
import { projects } from "./projects.js";

let mcpForm = null, drawnServers = "", only = "", editing = null;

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
  redraw($("servers"), ...servers.map((s) => {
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
    const change = button("Edit", () => edit(s));
    change.setAttribute("aria-label", `Edit ${s.name}`); change.disabled = s.busy;
    box.append(change);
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
  if (editing && !all.some((s) => s.name === editing.name)) edit(null);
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
const variables = (names) => names.map((l) => { const i = l.indexOf("="); if (i < 1) throw new Error(`Not a NAME=value line: ${l}`); return { name: l.slice(0, i).trim(), value: l.slice(i + 1) }; });

/** Has the form add a server, or change `s`. What pleico only keeps, it says is there and doesn't show. */
function edit(s) {
  editing = s;
  mcpForm.reset();
  $("mcp-title").textContent = s ? `Edit ${s.name}` : "Add a server";
  $("mcp-save").textContent = s ? "Save" : "Add";
  $("mcp-back").hidden = !s;
  const { form: f } = s ?? {}, set = (more) => { for (const [k, v] of Object.entries(more)) mcpForm.elements[k].value = v; };
  set({ project: s ? s.project : only });
  mcpForm.name.readOnly = !!s;
  mcpForm.token.placeholder = f?.token ? "Stored. Empty: as it is" : "";
  mcpForm.client_secret.placeholder = f?.clientSecret ? "Stored. Empty: as it is; - forgets it" : "";
  $("mcp-kept").hidden = !s;
  if (s) set({ name: s.name, description: s.description, auth: s.auth, offer: s.offer, url: s.url, scopes: s.scopes, header: f.header, header_value: f.headerValue, command: f.command, args: f.args.join("\n"), env: f.env.map((v) => (v.value === undefined ? v.name : `${v.name}=${v.value}`)).join("\n"), client_id: f.clientId });
  mcpForm.querySelector("details").open = !!f?.clientId;
  onKind();
  if (s) { mcpForm.scrollIntoView({ block: "nearest" }); mcpForm.description.focus(); }
}

const onSubmit = async (ev) => {
  ev.preventDefault();
  const fields = Object.fromEntries(["name", "url", "auth", "token", "client_id", "client_secret", "project", "description", "scopes", "header", "header_value", "command", "offer"].map((k) => [k, mcpForm.elements[k].value.trim()]));
  const env = lines(mcpForm.env.value), kept = env.filter((l) => editing?.form.env.some((v) => v.name === l && v.value === undefined));
  if (await mcpDo(() => api("/mcp", { ...fields, args: lines(mcpForm.args.value), env: variables(env.filter((l) => !kept.includes(l))), keep_env: kept, change: !!editing, origin: location.origin }))) edit(null);
};
/** With a project, only the servers of its own. */
export const mcp = panel(async (body, project) => {
  only = project ?? ""; drawnServers = "";
  body.replaceChildren($("mcp-view").content.cloneNode(true));
  mcpForm = body.querySelector("form");
  mcpForm.auth.onchange = onKind;
  mcpForm.onsubmit = onSubmit;
  fill(mcpForm.project, [["", "Every project"], ...projects.map((p) => [p.id, p.name])], only);
  edit(null);
  $("mcp-back").onclick = () => edit(null);
  $("mcp-for").hidden = !!only;
  keep(body, 1000, async () => { const all = await api("/mcp"); if (!isBusy($("servers")) && !isAsking($("servers"))) drawServers(all); });
  drawServers(await api("/mcp"));
});

addPage("mcp", async (box) => { box.append(el("h1", "", "MCP servers")); await mcp.show(box); });
