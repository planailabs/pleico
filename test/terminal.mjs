// The terminal interface, driven as a person would: the real program in a terminal of pleico's own, which is
// a real pty with an emulator behind it, so this needs no other program.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { anthropic, bin, fakeProvider, isReview, sleep, start, verdict } from "./helpers.mjs";

export const DOWN = "\x1b[B", LEFT = "\x1b[D", TAB = "\t", ESC = "\x1b", ENTER = "\r", PGUP = "\x1b[5~";
export const ctrl = (c) => String.fromCharCode(c.charCodeAt(0) - 96);
export const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** A shell in a terminal of the server `s`, with what types into it and what looks at its screen. */
export async function shell(s, { rows = 24, cols = 100, env = {} } = {}) {
  const { id } = await s.post(`/api/chats/${s.id}/terminal`);
  const type = async (text) => { const r = await s.post(`/api/jobs/${id}/input`, { text }); assert.equal(r.status, 200, r.error); };
  const size = async (r, c) => { const a = await s.post(`/api/jobs/${id}/resize`, { rows: r, cols: c }); assert.equal(a.status, 200, a.error); };
  const look = async () => { const r = await s.get(`/api/jobs/${id}`); return { text: r.text.split("\n").slice(-r.rows - 1).join("\n"), row: r.row, col: r.col }; };
  const sees = async (what) => {
    const ok = typeof what === "function" ? what : (t) => (what instanceof RegExp ? what.test(t) : t.includes(what));
    let now;
    for (let i = 0; i < 300; i++) { now = await look(); if (ok(now.text)) return now.text; await sleep(30); }
    assert.fail(`never saw ${what}; the screen is:\n${now.text}`);
  };
  const raw = () => readFileSync(path.join(s.state, "jobs", `${id}.log`), "utf8");
  await size(rows, cols);
  // Its prompt says that it is there, in words that the typed line doesn't have.
  await type(`PS1='REA''DY '; unset PROMPT_COMMAND; clear${ENTER}`);
  await sees("READY");
  const run = (args, more = {}) => type(`${Object.entries({ TERM: "xterm-256color", ...env, ...more }).map(([k, v]) => `${k}=${quoted(v)}`).join(" ")} bash -c ${quoted(`echo $$ > child; exec ${quoted(bin)} ${args}`)}; echo "LEFT $?"${ENTER}`);
  return { id, type, size, look, sees, raw, run };
}

export const here = (s) => ({ PLEICO_DATA: s.state, PLEICO_PORT: new URL(s.base).port });

/** A server with a project, whose model does what `steps` say; `judge` is the approver. */
export async function served(steps, { judge = () => "ask", env = {} } = {}) {
  const asked = [];
  const p = await fakeProvider((b) => {
    if (isReview(b)) return verdict(judge(b));
    asked.push(b);
    const step = steps(JSON.stringify(b.messages), b);
    return typeof step === "string" ? anthropic({ text: step }) : anthropic(step);
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...env });
  const folder = path.join(s.root, "shop");
  mkdirSync(folder);
  assert.equal((await s.post("/api/projects", { id: "shop", name: "The shop", folder, devshell: "off" })).status, 200);
  return { ...s, folder, asked };
}
