// Shown instead of the page while there is no session.
const form = document.getElementById("login"), alert = form.querySelector("[role=alert]");

// Coming from a link on another site, the browser held the cookie back; from here it sends it.
if ((await fetch("/api/access")).ok) location.replace("/");

form.onsubmit = async (ev) => {
  ev.preventDefault();
  alert.textContent = "";
  try {
    const res = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json", "x-pleico": "1" }, body: JSON.stringify({ password: form.password.value }) });
    if (res.ok) return location.replace("/");
    alert.textContent = (await res.json()).error;
  } catch { alert.textContent = "The server doesn't answer. Try again in a moment."; }
  form.password.select();
};
document.body.dataset.ready = "1";
