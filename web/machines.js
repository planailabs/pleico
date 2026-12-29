// The user's other machines that tasks can work on: the list in the settings, with how to connect one,
// and a project's folders on them.
import { api, button, el, link, panel, section } from "./core.js";
import { editItem } from "./settings.js";
import { ago, nameOf } from "./tasks.js";

let machines = [];
export async function loadMachines() { machines = await api("/machines"); }

/** The machines with a folder of a project, for a select. */
export const placesOf = (project) => machines.filter((m) => m.checkouts.some((c) => c.project === project)).map((m) => [m.name, m.here ? m.name : `${m.name} (away)`]);

const named = (b, label) => { b.setAttribute("aria-label", label); return b; };
const standing = (m) => (m.here ? "connected" : m.seen ? `away for ${ago(m.seen)}` : "never connected yet");

/** A folder, with the switch for the project's secrets. `title` is what it is called here. */
function folderRow(title, m, c, on) {
  const row = el("div", "item"), text = el("div"), label = el("label", "check"), box = Object.assign(el("input"), { type: "checkbox", checked: c.secrets });
  label.append(box, " Send the project's secrets there");
  box.setAttribute("aria-label", `Send the secrets of ${nameOf(c.project)} to ${m.name}`);
  box.onchange = () => on.attempt(async () => { try { await api("/machines/secrets", { project: c.project, machine: m.name, on: box.checked }); } finally { await on.refresh(); } });
  text.append(title, el("div", "note", c.folder), label, el("span", "hint", c.secrets ? `Commands of tasks on ${m.name} get them as environment variables, so whatever runs there can read them.` : `Commands of tasks on ${m.name} do without them. Switched on, they get them as environment variables, and whatever runs there can read them.`));
  row.append(text);
  return row;
}

// --- Connecting one ---

const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** One command, so that a shell that is given all of it at once doesn't take the next line for the token. */
function installCommand(file) {
  const check = file.name.endsWith("macos") ? "shasum -a 256 -c" : "sha256sum -c";
  return `(printf 'Token: ' && read -rs T && echo && mkdir -p ~/.local/bin && cd ~/.local/bin &&
printf 'header = "Authorization: Bearer %s"' "$T" | curl -fsS -K - -o pleico.new ${quote(`${location.origin}/download/${file.name}`)} &&
echo '${file.sum}  pleico.new' | ${check} && chmod 755 pleico.new && mv pleico.new pleico &&
printf %s "$T" | ./pleico local login ${quote(location.origin)})`;
}

/** Something to run or to copy. */
const commands = (text) => { const box = el("div"), pre = el("pre", "", text); box.append(pre, button("Copy", async (ev) => {
  // Without TLS a page has no clipboard; then it is marked, to be copied by hand.
  try { await navigator.clipboard.writeText(pre.textContent); ev.target.textContent = "Copied"; } catch { getSelection().selectAllChildren(pre); }
})); return box; };

/** What to do on the machine, with its token, which nobody can look up again. */
function drawSetup(name, token, files, renewed) {
  const box = el("div", "card setup"), steps = el("ol", "steps"), step = (...what) => { const li = el("li"); li.append(...what); steps.append(li); };
  box.append(el("h3", "", `Connect ${name}`), el("p", "", "This is its token. Copy it now; it won't be shown again."), commands(token));
  if (["localhost", "127.0.0.1"].includes(location.hostname)) box.append(el("p", "bad", `${location.origin} is only good on this machine. In what follows, put in the address by which ${name} reaches pleico.`));
  const login = commands(`pleico local login ${quote(location.origin)}`);
  if (renewed) step(`On ${name}, give it the new token; the old one has stopped working:`, login);
  else {
    if (files.length) {
      const which = el("select"), shown = el("div"), draw = () => shown.replaceChildren(commands(installCommand(files[which.value])));
      which.setAttribute("aria-label", `The system of ${name}`);
      which.append(...files.map((f, i) => { const o = el("option", "", f.system); o.value = i; return o; }));
      which.onchange = draw; draw();
      step(`On ${name}, this fetches pleico into ~/.local/bin, checks its SHA-256 and logs in. It asks for the token. `, which, shown);
      step("Or, if pleico is there already, such as from Nix:", login);
    } else step(`On ${name}, with pleico installed, log in. It asks for the token. `, el("span", "note", "This pleico has no files for other machines yet; see below."), login);
    step("Say which folder is for which project:", commands("~/.local/bin/pleico local add ~/code/shop --project shop"));
    step("Have it run by itself from now on:", commands("~/.local/bin/pleico local install"));
    if (!files.length) for (const pre of steps.querySelectorAll("pre")) pre.textContent = pre.textContent.replace("~/.local/bin/", "");
  }
  box.append(steps, button("Done", () => box.remove()));
  return box;
}

// --- The settings ---

let setup = null;

function drawMachine(m, server) {
  const row = el("div", "item"), text = el("div"), buttons = el("span", "row-inline");
  text.append(el("strong", "", m.name), el("div", "note", [standing(m), m.system, m.version && `version ${m.version}`].filter(Boolean).join(" · ")));
  if (m.other_version) text.append(el("div", "bad", `This server has another version, ${server}. On ${m.name}, \`pleico local update\` takes the one that is offered here; one from Nix is updated there.`));
  text.append(...m.checkouts.map((c) => folderRow(link(nameOf(c.project), `project/${c.project}/machines`), m, c, computers)));
  if (!m.checkouts.length) text.append(el("div", "note", "No folders yet. `pleico local add FOLDER --project ID` there adds one."));
  const ask = (what, label, run) => {
    text.querySelector(":scope > .warning")?.remove();
    const warning = el("div", "warning");
    warning.setAttribute("role", "alert");
    warning.append(el("p", "", what), button(label, () => computers.attempt(run)), " ", button("Keep it", () => warning.remove()));
    text.append(warning);
  };
  buttons.append(
    named(button("New token", () => ask(`${m.name} stops working with its old token until it has the new one.`, "Make a new one", async () => { const { token } = await api("/machines/renew", { name: m.name }); setup = { name: m.name, token, renewed: true }; await computers.refresh(); })), `New token for ${m.name}`),
    named(button("Remove", () => ask(`Its token stops working, and tasks can't work there any more. What is on ${m.name} stays.`, "Remove it", async () => { await api("/machines/remove", { name: m.name }); await computers.refresh(); })), `Remove ${m.name}`));
  text.append(buttons);
  row.append(text);
  return row;
}

function drawFiles(f) {
  const box = el("div"), old = f.files.length > 0 && f.files_version !== f.version;
  box.append(el("h3", "", "The program for machines without Nix"));
  if (f.files.length) box.append(el("p", "note", `There are files for ${f.files.map((x) => x.system).join(", ")}${f.files_version && `, version ${f.files_version}`}.${old ? ` This server is ${f.version}, so they are older or newer.` : ""}`));
  else box.append(el("p", "note", "There are no files for other machines yet. They are built from this pleico's own source, for Linux and macOS, which takes some minutes and needs Nix on an x86-64 Linux."));
  if (f.problem) box.append(el("pre", "bad", f.problem));
  if (f.building) {
    box.append(el("p", "", "They are being built…"));
    setTimeout(() => { if (box.isConnected) computers.refresh(); }, 3000);
  } else if (!f.files.length || old) box.append(button(f.files.length ? "Build them again" : "Build them", () => computers.attempt(async () => { await api("/machines/build", {}); await computers.refresh(); })));
  return box;
}

export const computers = panel(async (body) => {
  const [files] = await Promise.all([api("/machines/files"), loadMachines()]);
  const s = section("Other machines", button("Add a machine", () => editItem("Add a machine", [{ key: "name", label: "Name", required: true, hint: "Lowercase letters, digits and dashes, such as laptop" }], { name: "" }, async ({ name }) => {
    const { token } = await api("/machines", { name });
    setup = { name, token };
    await computers.refresh();
  }, { save: "Add" })));
  s.append(el("p", "note", "Tasks can work on these instead of where pleico runs. Files, commands and git are theirs; the model, the rules and the conversation stay here. They connect to pleico by themselves."));
  // Shown once: drawn again, such as after a switch, it would go, so it is moved along.
  if (setup) { s.append(drawSetup(setup.name, setup.token, files.files, setup.renewed)); setup = null; } else { const shown = document.querySelector(".setup"); if (shown) s.append(shown); }
  s.append(...machines.map((m) => drawMachine(m, files.version)), drawFiles(files));
  body.replaceChildren(s);
});

// --- A project's folders ---

export const folders = panel(async (body, project) => {
  await loadMachines();
  const s = section("Folders on other machines"), all = machines.flatMap((m) => m.checkouts.filter((c) => c.project === project.id).map((c) => folderRow(el("strong", "", `${m.name}, ${standing(m)}`), m, c, folders)));
  s.append(...all, el("p", "note", machines.length ? `To add one, run this there: pleico local add FOLDER --project ${project.id}. To take it back: pleico local remove FOLDER` : "Tasks of this project can work on another machine of yours, once it is connected."), link(machines.length ? "All machines" : "Connect a machine", "settings/machines"));
  body.replaceChildren(s);
});
