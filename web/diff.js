// Shows a change: a diff as text, readable without its colors.
import { api, button, el } from "./core.js";

const KINDS = { "+": "add", "-": "del", "@": "hunk" };

/** The files of a diff, each to fold. Every line keeps its + or -. */
export function diffView(text) {
  const box = el("div", "diff");
  const files = text.split(/^(?=diff --git )/m), before = files[0].startsWith("diff --git ") ? "" : files.shift();
  const after = files.length ? files.at(-1).indexOf("\n\nNew files that aren't added yet:") : -1;
  const rest = after < 0 ? "" : files.at(-1).slice(after);
  if (rest) files[files.length - 1] = files.at(-1).slice(0, after);
  if (before.trim()) box.append(el("pre", "", before.trim()));
  for (const file of files) {
    const lines = file.trimEnd().split("\n"), from = lines.findIndex((l) => l.startsWith("@@"));
    const head = from < 0 ? lines : lines.slice(0, from), body = from < 0 ? [] : lines.slice(from);
    const named = (mark) => head.find((l) => l.startsWith(mark))?.slice(mark.length).replace(/\t$/, "");
    const path = named("+++ b/") ?? named("--- a/") ?? named("rename to ") ?? lines[0].slice("diff --git ".length);
    const count = (sign) => body.filter((l) => l[0] === sign).length;
    const d = el("details"), code = el("pre");
    d.open = body.length > 0 && body.length < 400;
    d.append(el("summary", "", `${path}: ${body.length ? `${count("+")} added, ${count("-")} removed` : head.slice(1).join(", ")}`), code);
    code.append(...body.map((l) => el("div", KINDS[l[0]] ?? "", l || " ")));
    box.append(d);
  }
  if (rest) box.append(el("pre", "", rest.trim()));
  if (!text.trim()) box.append(el("p", "note", "No changes."));
  return box;
}

/** The change from one text to another as a diff, with three lines around each place. */
export function unified(name, before, after) {
  const a = before.split("\n"), b = after.split("\n");
  let from = 0, end = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  while (end < a.length - from && end < b.length - from && a.at(-1 - end) === b.at(-1 - end)) end++;
  const x = a.slice(from, a.length - end), y = b.slice(from, b.length - end), w = y.length + 1, all = a.slice(0, from).map((l) => ` ${l}`);
  // The longest lines in common, unless there are too many to compare: then all of it is new.
  const common = x.length * y.length < 4e6 ? new Uint32Array((x.length + 1) * w) : null;
  if (common) for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) common[i * w + j] = x[i] === y[j] ? common[(i + 1) * w + j + 1] + 1 : Math.max(common[(i + 1) * w + j], common[i * w + j + 1]);
  for (let i = 0, j = 0; i < x.length || j < y.length;) {
    if (common && i < x.length && j < y.length && x[i] === y[j]) { all.push(` ${x[i++]}`); j++; }
    else if (i < x.length && (!common || j === y.length || common[(i + 1) * w + j] >= common[i * w + j + 1])) all.push(`-${x[i++]}`);
    else all.push(`+${y[j++]}`);
  }
  all.push(...a.slice(a.length - end).map((l) => ` ${l}`));
  const near = all.map((_, i) => all.slice(Math.max(0, i - 3), i + 4).some((l) => l[0] !== " ")), out = [];
  let old = 1, now = 1;
  all.forEach((l, i) => {
    if (near[i] && !near[i - 1]) {
      const until = near.indexOf(false, i), hunk = all.slice(i, until < 0 ? undefined : until), size = (sign) => hunk.filter((h) => h[0] !== sign).length;
      out.push(`@@ -${old},${size("+")} +${now},${size("-")} @@`);
    }
    if (near[i]) out.push(l);
    if (l[0] !== "+") old++;
    if (l[0] !== "-") now++;
  });
  return out.length ? [`diff --git a/${name} b/${name}`, `--- a/${name}`, `+++ b/${name}`, ...out].join("\n") : "";
}

const box = el("dialog", "wide"), title = el("h2"), body = el("div"), alert = el("p", "bad"), row = el("div", "row");
title.id = "diff-title";
box.id = "diff-dialog";
box.setAttribute("aria-labelledby", title.id);
alert.setAttribute("role", "alert");
row.append(button("Close", () => box.close()));
box.append(title, body, alert, row);
document.body.append(box);

/** Opens a change in a dialog. `load` brings the text. */
export async function showDiff(name, load) {
  title.textContent = name;
  alert.textContent = "";
  body.replaceChildren(el("p", "note", "Loading…"));
  if (!box.open) box.showModal();
  try { body.replaceChildren(diffView(await load())); } catch (e) { alert.textContent = e.message; }
}

export const postDiff = (path, more) => async () => (await api(path, more)).text;
