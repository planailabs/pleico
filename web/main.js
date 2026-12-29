import { redraw, start } from "./chat.js";
import { onConfigChange } from "./settings.js";
import { loadProjects, onProjectsChange } from "./projects.js";
import "./mcp.js";
import "./automation.js";
import "./services.js";
import "./library.js";
import "./outreach.js";
import "./access.js";

onConfigChange(redraw);
onProjectsChange(redraw);
start(loadProjects);
