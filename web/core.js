// Small helpers every part of the page uses.
export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  const res = await fetch("/api" + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", "x-pleico": "1" }, body: JSON.stringify(body) });
  if (res.status === 401) location.reload(); // The session is over; the server sends the login page.
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A button that isn't a form's submit button. */
export function button(label, onclick, cls = "") {
  const b = el("button", cls, label);
  b.type = "button";
  b.onclick = onclick;
  return b;
}

/** Fills a select; `items` are names or [value, label] pairs. Keeps `value` even if it is unknown. */
export function fill(select, items, value = "") {
  const pairs = items.map((i) => (Array.isArray(i) ? i : [i, i]));
  if (!pairs.some(([v]) => v === value)) pairs.push([value, `${value} (gone)`]);
  select.replaceChildren(...pairs.map(([v, label]) => { const o = el("option", "", label); o.value = v; return o; }));
  select.value = value;
}

/** A dialog whose form is sent to `submit`; it closes unless that fails, and shows why. */
export function dialog(id, submit) {
  const d = $(id), form = d.querySelector("form"), alert = d.querySelector("[role=alert]");
  form.onsubmit = async (ev) => {
    if (ev.submitter?.value === "cancel") return;
    ev.preventDefault();
    alert.textContent = "";
    try { await submit(form); d.close(); } catch (e) { alert.textContent = e.message; }
  };
  return d;
}

/**
 * A dialog of one's own without touching index.html: adds a button for it to the sidebar. `draw(body)`
 * fills it when it opens, and again after `refresh()`. Errors of either are shown in it.
 */
export function place(label, draw) {
  const d = el("dialog", "wide"), title = el("h2", "", label), body = el("div"), alert = el("p", "bad"), row = el("div", "row");
  alert.setAttribute("role", "alert");
  title.id = `place-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  d.setAttribute("aria-labelledby", title.id);
  row.append(button("Close", () => d.close()));
  d.append(title, body, alert, row);
  document.body.append(d);
  const attempt = async (f) => { alert.textContent = ""; try { return await f(); } catch (e) { alert.textContent = e.message; } };
  const refresh = () => attempt(() => draw(body));
  $("places").append(button(label, async () => { await refresh(); d.showModal(); }));
  return { dialog: d, body, attempt, refresh };
}
