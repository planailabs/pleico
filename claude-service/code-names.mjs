// Tools as a script calls them: `shell({...})` for pleico's own, and `github.create_issue({...})` for one of
// an MCP server, whose name is github__create_issue. Any of them is also in `tools`, under its whole name.

const word = (s) => s.replace(/[^\w$]/g, "_").replace(/^(?=\d)/, "_");

/** The words that a tool is called by: one, or a server's and its own. */
export function spoken(name) {
  const at = name.indexOf("__");
  return at > 0 && at + 2 < name.length ? [word(name.slice(0, at)), word(name.slice(at + 2))] : [word(name)];
}
