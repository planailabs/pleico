// The inbox: what waits for the user, what goes on, and what is new.
import { $, addPage, api, button, el, go, isAsking, isBusy, keep, link, redraw, section } from "./core.js";
import { ago, glyph, isActive, loadTasks, nameOf, taskRow } from "./tasks.js";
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
  /** `quiet`: nobody asked for it, so it waits for who is reading or writing. */
  async function draw(quiet) {
    const [tasks] = await Promise.all([loadTasks(), lookAtInbox()]);
    const now = JSON.stringify([tasks, inbox, Math.floor(Date.now() / 60000)]);
    if (now === drawn || isAsking(body) || (quiet && isBusy(body))) return;
    drawn = now;
    // What was unfolded stays so.
    const unfolded = new Set([...body.querySelectorAll("details[open]")].map((d) => d.dataset.id));

    const waits = section("Waiting for you");
    waits.append(...tasks.filter((t) => t.state === "waiting" || t.over || (t.state === "failed" && !t.parent)).map((t) => taskRow(t, { project: true })));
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

    const goes = section("Going on", button("New task", () => go("quick"), "main")), active = tasks.filter((t) => isActive(t) && t.state !== "waiting" && !t.over);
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
    redraw(body, waits, goes, news, before);
  }
  await draw();
  keep(box, 2000, () => draw(true));
});

function about(what, name, project, tab) {
  const p = el("p");
  p.append(`${what} ${name} in `, link(nameOf(project), `project/${project}/${tab}`));
  return p;
}

// --- Search ---

const SAID = { user: "You", assistant: "Agent", tool_result: "Result", compact: "Summary" };

addPage("search", (box, first = "") => {
  const form = el("form"), row = el("div", "row-inline"), text = el("input"), label = el("label", "check"), regex = Object.assign(el("input"), { type: "checkbox", name: "regex" }), alert = el("p", "bad"), said = el("p", "note"), body = el("div");
  Object.assign(text, { name: "text", type: "search", required: true, placeholder: "A word or a phrase" });
  text.setAttribute("aria-label", "What to look for");
  alert.setAttribute("role", "alert"); said.setAttribute("role", "status");
  label.append(regex, " It is a regular expression, about single lines, such as error \\d+");
  row.append(text, el("button", "main", "Search"));
  form.append(row, label);
  let latest = 0;

  const card = (t, wanted) => {
    const c = el("div", "card"), head = el("div", "row-inline");
    head.append(glyph(t.state), link(t.title, `task/${t.id}`), el("span", "note", [t.project && nameOf(t.project), `${t.count} line${t.count === 1 ? "" : "s"}`].filter(Boolean).join(" · ")));
    if (t.count > t.hits.length && !wanted.task) head.append(button("All of them", () => look({ ...wanted, task: t.id, page: 1 })));
    if (wanted.task) head.append(button("Back to every task", () => look({ ...wanted, task: "", page: 1 })));
    c.append(head, ...t.hits.map((h) => el("pre", "", `${h.n}. ${SAID[h.kind] ?? h.kind}${h.summarised ? " (summarised)" : ""}: ${h.text}`)));
    return c;
  };
  /** Shows a page of what was found; those after the first go below what is there. */
  const look = async (wanted) => {
    const mine = ++latest;
    alert.textContent = ""; said.textContent = "Searching…";
    try {
      const { more, tasks } = await api("/search", wanted);
      // Another search was begun since.
      if (mine !== latest || !box.isConnected) return;
      const cards = tasks.map((t) => card(t, wanted));
      if (more) { const next = button(wanted.task ? "More lines" : "More tasks", () => { next.disabled = true; look({ ...wanted, page: wanted.page + 1 }); }); cards.push(next); }
      body.querySelector(":scope > button")?.remove();
      if (wanted.page === 1) body.replaceChildren(...cards); else { body.append(...cards); cards[0]?.querySelector("a")?.focus(); }
      said.textContent = tasks.length ? "" : wanted.page > 1 ? "That was all." : "No conversation has that.";
    } catch (e) { if (mine === latest) { said.textContent = ""; alert.textContent = e.message; for (const b of body.querySelectorAll(":scope > button")) b.disabled = false; } }
  };
  form.onsubmit = (ev) => { ev.preventDefault(); look({ text: text.value, regex: regex.checked, task: "", page: 1 }); };
  box.append(el("h1", "", "Search every task's conversation"), form, el("p", "note", "The number says which message of the conversation it is. Of what is summarised, the task's model only has the summary now."), alert, said, body);
  text.focus();
  if (first) { text.value = first; form.requestSubmit(); }
});
