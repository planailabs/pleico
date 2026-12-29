// Turns markdown into elements. This is the only place where text becomes HTML, and it may come from
// a model, so: raw HTML stays text, links only lead to the web, and nothing is loaded.
import MarkdownIt from "./markdown-it.js";
import { el } from "./core.js";

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// Only whole addresses, or every file called notes.md would become a link.
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
md.validateLink = (url) => /^(https?:|mailto:)/i.test(url.trim());
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  tokens[i].attrSet("target", "_blank");
  tokens[i].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, i, options);
};
// An image would tell its server that it was looked at, and could carry something there in its address.
md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(`[Image: ${tokens[i].content || "without a description"}, ${tokens[i].attrGet("src")}]`);

export function markdown(text, cls = "") {
  const box = el("div", `md ${cls}`.trim());
  box.innerHTML = md.render(text ?? "");
  return box;
}
