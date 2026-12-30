// Notifications and secrets. The MCP servers of single projects are in mcp.js.
import { api, button, el, go, link, panel, sure } from "./core.js";
import { editItem } from "./settings.js";
import { projects } from "./projects.js";

const act = (label, name, f) => { const b = button(label, f); b.setAttribute("aria-label", `${label} ${name}`); return b; };
const section = (title, ...content) => { const s = el("section"); s.append(el("h2", "", title), ...content); return s; };
const row = (title, about, ...buttons) => {
  const d = el("div", "item"), t = el("div");
  t.append(el("strong", "", title), el("div", "note", about));
  d.append(t, ...buttons);
  return d;
};

// --- Notifications ---

const canPush = window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
// The first word is how `notify` in src/ calls it.
const KINDS = [
  ["done", "Done: a task is finished"], ["failed", "Failed: a task gave up"], ["waiting", "Waiting: a task needs you"], ["budget", "Budget: a task used it up"],
  ["model", "Model: a task moved to another, or waits for a limit"], ["cron", "Cron: an entry didn't start"],
  ["trigger", "Trigger: needs your approval, or keeps failing"], ["service", "Service: needs your approval, or keeps failing"],
  ["sync", "Sync: one fails or is stuck"], ["merge", "Merge: a worktree was not merged"], ["secret", "Secret: a task set or removed one"],
];

if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", (e) => { if (e.data?.open) go(`task/${e.data.open}`); });

async function subscription() { return (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription(); }

async function subscribe() {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("The browser doesn't allow notifications from this page. Allow them in its settings for this site.");
  const { key } = await api("/notifications/key");
  await navigator.serviceWorker.register("/sw.js");
  const worker = await navigator.serviceWorker.ready;
  // One made for other keys would be in the way.
  await (await worker.pushManager.getSubscription())?.unsubscribe();
  const s = (await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })).toJSON();
  await api("/notifications/channel", { type: "push", name: `Browser on ${navigator.userAgentData?.platform || navigator.platform || "a device"}`, target: JSON.stringify({ endpoint: s.endpoint, keys: s.keys }) });
}

export const news = panel(async (body) => {
  const { channels, history, address } = await api("/notifications");
  const own = canPush ? await subscription() : null, mine = own && channels.find((c) => c.endpoint === own.endpoint);
  const change = (f) => () => news.attempt(async () => { await f(); await news.refresh(); });
  const edit = (c) => editItem(c ? `Edit channel ${c.name}` : "New channel", [
    { key: "name", label: "Name", required: true },
    ...(c?.type === "push" ? [] : [{ key: "target", label: "URL for apprise", type: "password", required: !c, hint: c ? "Empty: as it is" : "Such as tgram://BOT_TOKEN/CHAT_ID or ntfy://TOPIC. Kept encrypted. Needs the apprise program" }]),
    { key: "kinds", label: "Kinds of news", type: "checks", options: KINDS, hint: "None ticked: all of them" },
  ], { type: "apprise", target: "", name: "", kinds: [], ...c }, async (out) => { await api("/notifications/channel", { id: c?.id ?? "", type: out.type, name: out.name, target: out.target, kinds: out.kinds, enabled: c?.enabled ?? true }); await news.refresh(); });

  const here = !canPush ? el("p", "note", "Web Push needs https, or localhost, and a browser that has it. Open pleico that way to get notifications on this device.")
    : mine ? el("p", "note", "This browser gets notifications, also while the page is closed. Where the system shows buttons on them, you can decide right there.")
    : button("Notify this browser", change(subscribe), "main");
  const addressForm = el("form", "row-inline"), input = el("input");
  input.value = address; input.placeholder = location.origin; input.setAttribute("aria-label", "Address for links");
  addressForm.append(input, el("button", "", "Save"));
  addressForm.onsubmit = (ev) => { ev.preventDefault(); change(() => api("/notifications/address", { address: input.value }))(); };

  body.replaceChildren(
    section("Notifications in this browser", here),
    section("Notification channels", ...channels.map((c) => row(c.name, [c.type === "push" ? "Web Push" : c.about, c.kinds.length ? c.kinds.join(", ") : "all kinds", !c.enabled && "off", c === mine && "this browser"].filter(Boolean).join(" · "),
      act("Test", c.name, change(() => api("/notifications/test", { id: c.id }))),
      act("Edit", c.name, () => edit(c)),
      act(c.enabled ? "Turn off" : "Turn on", c.name, change(() => api("/notifications/channel", { id: c.id, type: c.type, name: c.name, kinds: c.kinds, enabled: !c.enabled }))),
      sure(act("Remove", c.name), change(async () => { if (c === mine) await own.unsubscribe(); await api("/notifications/remove", { id: c.id }); })))), button("Add an apprise channel", () => edit(null))),
    section("Address of this page, for links in messages", addressForm, el("p", "note", "As your devices reach it, such as https://pleico.example.org. Empty: messages through apprise have no link.")),
    section("Past notifications", ...(history.length ? history.map((n) => {
      const d = el("details");
      d.append(el("summary", "", `${new Date(n.at).toLocaleString()} · ${n.title}`), el("pre", "", n.body));
      for (const s of n.sent) d.append(el("div", s.state === "sent" ? "note" : "note bad", { sent: `Sent to ${s.name}`, failed: `Given up on ${s.name}: ${s.problem}`, waiting: s.tries ? `${s.name} failed ${s.tries} times and will be tried again: ${s.problem}` : `On its way to ${s.name}` }[s.state]));
      if (n.task) d.append(link("Open the task", `task/${n.task}`));
      return d;
    }) : [el("p", "note", "Nothing yet. You hear of tasks that are done, failed, over budget or wait for you.")])),
  );
});

// --- Secrets ---

const ownerName = (id) => (id ? projects.find((p) => p.id === id)?.name ?? id : "Every project");

/** Those of one project, or without one those for every project. */
export const vault = panel(async (body, project = "") => {
  const all = (await api("/secrets")).filter((s) => s.project === project);
  const edit = (s) => {
    const fields = [
      { key: "name", label: "Name", required: true, fixed: !!s, hint: "Commands get it as an environment variable, such as GITHUB_TOKEN" },
      { key: "value", label: "Value", type: "textarea", required: true },
    ];
    editItem(s ? `Replace ${s.name}` : "New secret", fields, { project, name: "", ...s, value: "" }, async (out) => {
      if (!s && all.some((x) => x.project === out.project && x.name === out.name)) throw new Error(`There already is a secret called ${out.name} there. Replace that one.`);
      await api("/secrets", { project: out.project, name: out.name, value: out.value });
      await vault.refresh();
    });
  };
  body.replaceChildren(section(project ? "Secrets of this project" : "Secrets of every project",
    el("p", "note", "Commands, jobs and terminals get these as environment variables, a project's own before every project's. In results their values show as ***. They are stored encrypted; the key is the file secret.key in pleico's state folder."),
    ...all.map((s) => {
      const name = `${s.name} of ${ownerName(s.project)}`, value = el("pre");
      value.hidden = true;
      const show = act("Show", name, () => vault.attempt(async () => {
        if (value.hidden) value.textContent = (await api("/secrets/show", { project: s.project, name: s.name })).value; else value.textContent = "";
        value.hidden = !value.hidden;
        show.textContent = value.hidden ? "Show" : "Hide";
      }));
      const r = row(s.name, `${ownerName(s.project)} · changed ${new Date(s.updated).toLocaleString()}`, show, act("Replace", name, () => edit(s)),
        sure(act("Remove", name), () => vault.attempt(async () => { await api("/secrets/remove", { project: s.project, name: s.name }); await vault.refresh(); })));
      r.firstChild.append(value);
      return r;
    }),
    button("New secret", () => edit(null), "main"),
  ));
});
