import { redraw, start } from "./chat.js";
import { onConfigChange } from "./settings.js";
import { loadProjects, onProjectsChange } from "./projects.js";
import "./mcp.js";

onConfigChange(redraw);
onProjectsChange(redraw);
start(loadProjects);
