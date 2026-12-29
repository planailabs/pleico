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

const box = el("dialog", "wide"), title = el("h2"), body = el("div"), alert = el("p", "bad"), row = el("div", "row");
title.id = "diff-title";
box.id = "diff-dialog";
box.setAttribute("aria-labelledby", title.id);
alert.setAttribute("role", "alert");
box.append(title, body, alert, row);
document.body.append(box);

/**
 * Opens a change in a dialog. `load` brings the text. `discard`, if given, is {warning, run}: a way to
 * throw the change away, which asks once more.
 */
export async function showDiff(name, load, discard) {
  title.textContent = name;
  alert.textContent = "";
  body.replaceChildren(el("p", "note", "Loading…"));
  const attempt = async (f) => { try { alert.textContent = ""; await f(); } catch (e) { alert.textContent = e.message; } };
  const close = button("Close", () => box.close());
  const ask = button("Discard…", () => {
    alert.textContent = discard.warning;
    ask.replaceWith(button("Discard for good", () => attempt(async () => { await discard.run(); box.close(); }), "main"));
  });
  row.replaceChildren(...(discard ? [ask] : []), close);
  if (!box.open) box.showModal();
  await attempt(async () => body.replaceChildren(diffView(await load())));
}

export const postDiff = (path, more) => async () => (await api(path, more)).text;
