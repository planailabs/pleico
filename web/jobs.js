// Background jobs and terminals of a task.
import { $, api, button, el } from "./core.js";

const box = $("jobs-dialog"), alert = box.querySelector("[role=alert]"), screen = $("job-screen");
let chat = null, watched = null, round = 0;
async function attempt(f) { alert.textContent = ""; try { return await f(); } catch (e) { alert.textContent = e.message; } }

const KEYS = { Enter: "\r", Tab: "\t", Escape: "\x1b", Backspace: "\x7f", Delete: "\x1b[3~", ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D", Home: "\x1b[H", End: "\x1b[F", PageUp: "\x1b[5~", PageDown: "\x1b[6~" };

/** What a key press sends to a terminal; null for keys that are the browser's. */
export function keyBytes(ev) {
  if (ev.metaKey || ev.isComposing) return null;
  if (ev.ctrlKey && !ev.altKey && /^[a-z]$/i.test(ev.key)) return String.fromCharCode(ev.key.toLowerCase().charCodeAt(0) - 96);
  if (ev.ctrlKey) return null;
  const plain = KEYS[ev.key] ?? (ev.key.length === 1 ? ev.key : null);
  return plain && ev.altKey ? "\x1b" + plain : plain;
}

// One request after the other, or the letters would arrive in any order.
let sending = Promise.resolve();
function send(text) {
  const id = watched;
  sending = sending.then(() => attempt(() => api(`/jobs/${id}/input`, { text })));
}

screen.onkeydown = (ev) => {
  // Shift+Tab leaves the terminal, or the keyboard would be trapped in it.
  if (!screen.dataset.terminal || (ev.key === "Tab" && ev.shiftKey)) return;
  const bytes = keyBytes(ev);
  if (bytes === null) return;
  ev.preventDefault();
  send(bytes);
};
screen.onpaste = (ev) => { if (screen.dataset.terminal) { ev.preventDefault(); send(ev.clipboardData.getData("text")); } };

function show(j) {
  const atEnd = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 40;
  if (j.terminal) {
    const lines = j.text.split("\n"), row = lines.length - 1 - j.rows + j.row, line = (lines[row] ?? "").padEnd(j.col + 1);
    const cursor = el("span", "cursor", line[j.col]);
    screen.replaceChildren(lines.slice(0, row).map((l) => l + "\n").join(""), line.slice(0, j.col), cursor, line.slice(j.col + 1) + "\n" + lines.slice(row + 1).join("\n"));
  } else screen.textContent = j.text || "(no output yet)";
  if (atEnd) screen.scrollTop = screen.scrollHeight;
}

async function watch(id) {
  watched = id;
  const mine = ++round;
  let sized = false;
  while (box.open && mine === round) {
    const j = await attempt(() => api(`/jobs/${id}`));
    if (!j || mine !== round) return;
    $("job-title").textContent = `${j.name}: ${j.state}`;
    screen.hidden = false;
    if (j.terminal) screen.dataset.terminal = "1"; else delete screen.dataset.terminal;
    screen.setAttribute("aria-label", j.terminal ? `Terminal ${j.name}. Shift and Tab leaves it` : `Output of ${j.name}`);
    show(j);
    if (j.terminal && !sized && j.state === "running") {
      sized = true;
      const probe = el("span", "", "x".repeat(50)); screen.append(probe);
      const width = probe.getBoundingClientRect().width / 50; probe.remove();
      const cols = Math.floor((screen.clientWidth - 24) / width);
      if (cols >= 20 && cols !== j.cols) await attempt(() => api(`/jobs/${id}/resize`, { rows: 28, cols }));
      screen.focus();
    }
    if (j.state !== "running") return list();
    await new Promise((r) => setTimeout(r, j.terminal ? 120 : 700));
  }
}

async function list() {
  const jobs = await attempt(() => api(`/chats/${chat}/jobs`));
  if (!jobs) return;
  $("jobs-body").replaceChildren(...jobs.reverse().map((j) => {
    const row = el("div", "item"), text = el("div");
    text.append(el("strong", "", j.name), el("div", "note", `${j.terminal ? "terminal" : j.background ? "background job" : "the task waits for it"} · ${j.state}`));
    const act = (label, f) => { const b = button(label, f); b.setAttribute("aria-label", `${label} ${j.name}`); return b; };
    row.append(text, act("Show", () => watch(j.id)));
    if (j.state === "running" && !j.background) row.append(act("Move to background", () => attempt(async () => { await api(`/jobs/${j.id}/background`, {}); await list(); })));
    if (j.state === "running") row.append(act("End", () => attempt(async () => { await api(`/jobs/${j.id}/kill`, {}); await list(); })));
    return row;
  }));
  if (!jobs.length) $("jobs-body").append(el("p", "note", "Nothing runs or ran in the background."));
}

export function openJobs(id) {
  chat = id; round++; screen.hidden = true; $("job-title").textContent = "";
  box.showModal();
  list();
}
$("jobs-terminal").onclick = () => attempt(async () => { const { id } = await api(`/chats/${chat}/terminal`, {}); await list(); watch(id); });
$("jobs-refresh").onclick = list;
$("jobs-close").onclick = () => box.close();
