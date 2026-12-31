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
import { followEnd } from "./scroll.js";
import "./task.js";
import "./new.js";
import "./mcp.js";
import "./states.js";
import "./recorder.js";
import "./ideas.js";
import "./thought.js";
import { offerPalette } from "./palette.js";

const SETTINGS = { notifications: news, plugins: pluginPanel, templates: templatePanel, tasks: general, models, speech, sweeper, machines: computers, secrets: vault, access, memory };
addPage("settings", async (box, wanted) => {
  box.append(Object.assign(document.createElement("h1"), { textContent: "Settings" }));
  await Promise.all(Object.entries(SETTINGS).map(([name, panel]) => panel.show(box, name === "memory" || name === "secrets" || name === "templates" ? "" : undefined)));
  SETTINGS[wanted]?.box.scrollIntoView();
});

offerPalette(Object.keys(SETTINGS));
addEventListener("hashchange", () => { followEnd(false); showPage(); });
try {
  await Promise.all([loadConfig(), loadProjects(), loadMachines()]);
  if (!location.hash.slice(1)) go("inbox"); else await showPage();
  await lookAtInbox();
  await offerLogout();
} catch (e) { $("page").textContent = e.message; }
document.body.dataset.ready = "1";
keep($("page"), 4000, lookAtInbox);
