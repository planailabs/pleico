// The inbox: what waits for the user, what goes on, and what is new.
import { $, addPage, api, button, el, go, keep, link, section } from "./core.js";
import { ago, isActive, loadTasks, nameOf, taskRow } from "./tasks.js";
import { markdown } from "./markdown.js";
import { askTrigger } from "./automation.js";
import { askService } from "./services.js";
import { askMachine } from "./states.js";

let inbox = null;
/** The number in the navigation, on every page. */
export async function lookAtInbox() {
  inbox = await api("/inbox");
  $("waiting").textContent = inbox.count || "";
  $("waiting").hidden = !inbox.count;
}

addPage("inbox", async (box) => {
  const alert = el("p", "bad"), body = el("div");
  alert.setAttribute("role", "alert");
  box.append(alert, body);
  let drawn = "";
  const change = async (f) => { alert.textContent = ""; try { await f(); await draw(); } catch (e) {
    alert.textContent = e.message;
    alert.scrollIntoView({ block: "center" });
    // It may be something else by now than what was shown.
    try { await draw(); } catch { /* the next time, then */ }
  } };
  async function draw() {
    const [tasks] = await Promise.all([loadTasks(), lookAtInbox()]);
    const now = JSON.stringify([tasks, inbox, Math.floor(Date.now() / 60000)]);
    if (now === drawn) return;
    drawn = now;
    // What was unfolded stays so.
    const unfolded = new Set([...body.querySelectorAll("details[open]")].map((d) => d.dataset.id));

    const waits = section("Waiting for you");
    waits.append(...tasks.filter((t) => t.state === "waiting" || (t.state === "failed" && !t.parent)).map((t) => taskRow(t, { project: true })));
    for (const { project, trigger } of inbox.triggers) waits.append(about("Trigger", trigger.name, project, "triggers"), askTrigger(project, trigger, change));
    for (const s of inbox.services) {
      waits.append(about("Service", s.service.name, s.service.project, "services"));
      waits.append(s.service.status === "approval" ? askService(s, change) : el("p", "bad", `${s.service.failures > 1 ? `It failed ${s.service.failures} times in a row` : "It failed"}, and is started again by itself: ${s.service.last_error}`));
    }
    for (const m of inbox.state_machines) {
      const p = el("p");
      p.append("State machine ", link(m.name, `state-machines/edit/${m.name}`));
      waits.append(p, askMachine(m, change));
    }
    if (inbox.sweep) { const p = el("p"); p.append(link(`The sweeper proposes what to do with ${inbox.sweep} old task${inbox.sweep === 1 ? "" : "s"}`, "settings/sweeper")); waits.append(p); }
    if (!inbox.count) waits.append(el("p", "note", "Nothing waits for you."));

    const goes = section("Going on", button("New task", () => go("quick"), "main")), active = tasks.filter((t) => isActive(t) && t.state !== "waiting");
    goes.append(...(active.length ? active.map((t) => taskRow(t, { project: true })) : [el("p", "note", "No task is running.")]));

    const seen = (n, all) => change(() => api("/notifications/seen", { id: n.id, all }));
    const news = section("Notifications", ...(inbox.news.length ? [button("Mark all as seen", () => seen(inbox.news[0], true))] : []));
    news.append(...(inbox.news.length ? inbox.news.map((n) => {
      const d = el("details", "news"), s = el("summary", "", `${n.title} `), b = button("Seen", (ev) => { ev.preventDefault(); seen(n, false); });
      d.dataset.id = `news-${n.id}`;
      d.open = unfolded.has(d.dataset.id);
      b.setAttribute("aria-label", `Mark "${n.title}" as seen`);
      s.append(el("span", "note", `${n.kind} · ${ago(n.at)} ago`), b);
      d.append(s, markdown(n.body));
      if (n.task) d.append(link("Open the task", `task/${n.task}`));
      return d;
    }) : [el("p", "note", "Nothing new.")]));

    const before = section("Recent"), over = tasks.filter((t) => !isActive(t) && t.state !== "failed" && !t.parent).sort((a, b) => b.last - a.last).slice(0, 10);
    before.append(...over.map((t) => taskRow(t, { project: true })));
    before.hidden = !over.length;
    body.replaceChildren(waits, goes, news, before);
  }
  await draw();
  keep(box, 2000, draw);
});

function about(what, name, project, tab) {
  const p = el("p");
  p.append(`${what} ${name} in `, link(nameOf(project), `project/${project}/${tab}`));
  return p;
}

// --- Search ---

addPage("search", (box) => {
  const form = el("form", "row-inline"), text = el("input"), alert = el("p", "bad"), body = el("div");
  Object.assign(text, { name: "text", type: "search", required: true, placeholder: "A word or a phrase" });
  text.setAttribute("aria-label", "What to look for");
  alert.setAttribute("role", "alert");
  body.setAttribute("aria-live", "polite");
  form.append(text, el("button", "main", "Search"));
  const look = async (task = "") => {
    alert.textContent = "";
    try {
      const found = await api("/search", { text: text.value, task });
      body.replaceChildren(...found.map((t) => {
        const card = el("div", "card"), row = el("div", "row-inline");
        row.append(link(t.title, `task/${t.id}`), el("span", "note", [t.project && nameOf(t.project), `${t.count} line${t.count === 1 ? "" : "s"}`].filter(Boolean).join(" · ")));
        if (t.count > t.hits.length && !task) row.append(button("All of them", () => look(t.id)));
        card.append(row, ...t.hits.map((h) => el("pre", "", `${{ user: "You", assistant: "Agent", tool_result: "Result", compact: "Summary" }[h.kind] ?? h.kind}: ${h.text}`)));
        return card;
      }));
      if (!found.length) body.append(el("p", "note", "No conversation has that."));
    } catch (e) { alert.textContent = e.message; }
  };
  form.onsubmit = (ev) => { ev.preventDefault(); look(); };
  box.append(el("h1", "", "Search every task's conversation"), form, alert, body);
  text.focus();
});
