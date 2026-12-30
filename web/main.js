import { $, addPage, go, keep, showPage } from "./core.js";
import { general, loadConfig, models } from "./settings.js";
import { loadProjects, memory } from "./projects.js";
import { pluginPanel, templatePanel } from "./library.js";
import { news, vault } from "./outreach.js";
import { sweeper } from "./services.js";
import { computers, loadMachines } from "./machines.js";
import { access, offerLogout } from "./access.js";
import { speech } from "./dictate.js";
import { lookAtInbox } from "./inbox.js";
import "./task.js";
import "./new.js";
import "./mcp.js";
import "./states.js";
import "./recorder.js";
import "./ideas.js";
import "./thought.js";

const SETTINGS = { notifications: news, plugins: pluginPanel, templates: templatePanel, tasks: general, models, speech, sweeper, machines: computers, secrets: vault, access, memory };
addPage("settings", async (box, wanted) => {
  box.append(Object.assign(document.createElement("h1"), { textContent: "Settings" }));
  await Promise.all(Object.entries(SETTINGS).map(([name, panel]) => panel.show(box, name === "memory" || name === "secrets" || name === "templates" ? "" : undefined)));
  SETTINGS[wanted]?.box.scrollIntoView();
});

// Up, and down: down goes on following the end of the page until somebody scrolls.
let following = false;
const follow = (on) => { following = on; $("to-bottom").setAttribute("aria-pressed", on); if (on) scrollTo({ top: document.documentElement.scrollHeight }); };
$("to-top").onclick = () => { follow(false); scrollTo({ top: 0 }); };
$("to-bottom").onclick = () => follow(!following);
new ResizeObserver(() => { if (following) scrollTo({ top: document.documentElement.scrollHeight }); }).observe($("page"));
for (const kind of ["wheel", "touchmove"]) addEventListener(kind, () => { if (following) follow(false); }, { passive: true });
addEventListener("keydown", (ev) => { if (following && ["ArrowUp", "PageUp", "Home"].includes(ev.key) && !ev.target.matches("input, textarea, select, #job-screen")) follow(false); });

// By the scrollbar or any other way: going up is what ends it. What only grows or shrinks keeps one at the end.
let was = 0;
addEventListener("scroll", () => { const up = scrollY < was - 1, end = scrollY + innerHeight >= document.documentElement.scrollHeight - 2; was = scrollY; if (following && up && !end) follow(false); }, { passive: true });

addEventListener("hashchange", () => { follow(false); showPage(); });
try {
  await Promise.all([loadConfig(), loadProjects(), loadMachines()]);
  if (!location.hash.slice(1)) go("inbox"); else await showPage();
  await lookAtInbox();
  await offerLogout();
} catch (e) { $("page").textContent = e.message; }
document.body.dataset.ready = "1";
keep($("page"), 4000, lookAtInbox);
