// The arrows at the side of every page: up, and down, which goes on following the end of the page until somebody scrolls.
import { $ } from "./core.js";

let following = false;
const toEnd = () => scrollTo({ top: document.documentElement.scrollHeight });
export const followEnd = (on) => { following = on; $("to-bottom").setAttribute("aria-pressed", on); if (on) toEnd(); };
$("to-top").onclick = () => { followEnd(false); scrollTo({ top: 0 }); };
$("to-bottom").onclick = () => followEnd(true);
new ResizeObserver(() => { if (following) toEnd(); }).observe($("page"));
for (const kind of ["wheel", "touchmove"]) addEventListener(kind, () => { if (following) followEnd(false); }, { passive: true });
addEventListener("keydown", (ev) => { if (following && ["ArrowUp", "PageUp", "Home"].includes(ev.key) && !ev.target.matches("input, textarea, select, #job-screen")) followEnd(false); });

// By the scrollbar or any other way: going up is what ends it. What only grows or shrinks keeps one at the end.
let was = 0;
addEventListener("scroll", () => { const up = scrollY < was - 1, end = scrollY + innerHeight >= document.documentElement.scrollHeight - 2; was = scrollY; if (following && up && !end) followEnd(false); }, { passive: true });
