import { redraw, start } from "./chat.js";
import { onConfigChange } from "./settings.js";
import "./mcp.js";

onConfigChange(redraw);
start();
