// Who may use pleico: sessions of this page, and API tokens for other agents.
import { $, api, button, el, panel, sure } from "./core.js";

const when = (ms) => (ms ? new Date(ms).toLocaleString() : "never");

function item(name, about, ...buttons) {
  const row = el("div", "item"), text = el("div");
  text.append(el("strong", "", name), el("div", "note", about));
  row.append(text, ...buttons);
  return row;
}

function section(title, ...nodes) {
  const s = el("section");
  s.append(el("h2", "", title), ...nodes);
  return s;
}

function sessions(state) {
  if (!state.password) return section("Login", el("p", "note", "There is no password, so pleico only answers on this machine. Set one with `pleico passwd` to use it from elsewhere."));
  const row = el("div", "row-inline");
  row.append(
    sure(button("End all sessions"), () => access.attempt(async () => { await api("/access/end-sessions", {}); location.reload(); }), "End them all, also this one?"),
  );
  return section("Sessions", ...state.sessions.map((s) => item(s.current ? `${s.address} (this one)` : s.address, `Since ${when(s.created)}, last seen ${when(s.seen)}. ${s.agent}`)), row);
}

function tokens(state, body) {
  const form = el("form", "row-inline"), name = el("input"), shown = el("div");
  name.name = "token-name"; name.required = true; name.maxLength = 40; name.placeholder = "Name, like laptop";
  name.setAttribute("aria-label", "Name of the new token");
  shown.setAttribute("aria-live", "polite");
  const terminal = el("input"), only = el("label", "", " Only for the terminal interface");
  terminal.type = "checkbox"; terminal.name = "token-terminal";
  only.prepend(terminal);
  form.append(name, only, el("button", "main", "New token"));
  form.onsubmit = (ev) => {
    ev.preventDefault();
    access.attempt(async () => {
      const { token } = await api("/access/tokens", { name: name.value.trim(), terminal: terminal.checked });
      await access.refresh();
      const box = body.querySelector("#new-token");
      box.append(el("p", "", "Copy it now; it won't be shown again."), el("pre", "", token));
    });
  };
  shown.id = "new-token";
  const list = state.tokens.map((t) => {
    const b = button("Revoke");
    b.setAttribute("aria-label", `Revoke ${t.name}`);
    sure(b, () => access.attempt(async () => { await api("/access/tokens/revoke", { name: t.name }); await access.refresh(); }));
    return item(t.name, `${t.terminal ? "Only for the terminal interface. " : ""}Made ${when(t.created)}, last used ${when(t.used)}`, b);
  });
  return section("API tokens", el("p", "note", `With one, an agent of yours can start and steer tasks here over MCP, at ${location.origin}/mcp, or at ${location.origin}/mcp/code with scripts instead of many tools. What it writes counts as your words, and it may allow what tasks ask for. One for the terminal interface is only good for \`pleico local tui\` on another machine of yours, which asks for it at \`pleico local login --interactive\`.`), ...list, form, shown);
}

export const access = panel(async (body) => {
  const state = await api("/access");
  body.replaceChildren(sessions(state), tokens(state, body));
});

/** The button in the navigation, for those who logged in. */
export async function offerLogout() {
  $("logout").hidden = !(await api("/access")).password;
  $("logout").onclick = async () => { await api("/logout", {}); location.reload(); };
}
