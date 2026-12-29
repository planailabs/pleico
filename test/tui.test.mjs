// The terminal interface, driven as a person would: the real program in a terminal of pleico's own, which is
// a real pty with an emulator behind it, so this needs no other program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { anthropic, bin, fakeProvider, isReview, pleico, sleep, start, verdict } from "./helpers.mjs";

const UP = "\x1b[A", DOWN = "\x1b[B", RIGHT = "\x1b[C", LEFT = "\x1b[D", TAB = "\t", ESC = "\x1b", ENTER = "\r", PGUP = "\x1b[5~";
const ctrl = (c) => String.fromCharCode(c.charCodeAt(0) - 96);
const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** A shell in a terminal of the server `s`, with what types into it and what looks at its screen. */
async function shell(s, { rows = 24, cols = 100, env = {} } = {}) {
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
  const run = (args, more = {}) => type(`${Object.entries({ TERM: "xterm-256color", ...env, ...more }).map(([k, v]) => `${k}=${quoted(v)}`).join(" ")} ${quoted(bin)} ${args}; echo "LEFT $?"${ENTER}`);
  return { id, type, size, look, sees, raw, run };
}

const here = (s) => ({ PLEICO_DATA: s.state, PLEICO_PORT: new URL(s.base).port });

/** A server with a project, whose model does what `steps` say; `judge` is the approver. */
async function served(steps, { judge = () => "ask", env = {} } = {}) {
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

test("on the server: a task from its first words to its end", async () => {
  const call = { name: "shell", input: { script: "echo one > made\necho $'\\e[31m' two" } };
  const s = await served((all) => (all.includes("because it is late") ? "I leave it." : all.includes("tool_result") ? "It is done." : { thinking: "I had better look first.", text: "Let me see.", tool: call }));
  const t = await shell(s, { env: here(s) });
  await t.type(`cd ${quoted(s.folder)}${ENTER}`);
  await t.run("tui");
  await t.sees("· New task");
  await t.type("n");
  await t.sees((x) => /Project\s+The shop \(shop\)/.test(x) && /Machine\s+this one/.test(x));
  await t.type("Fix the dööø 日本 thing");
  await t.type(ENTER);
  const asks = await t.sees("Allow shell?");
  assert.match(asks, /Fix the dööø 日本 thing/);
  assert.match(asks, /Let me see\./);
  // Thinking and the call are a line each; the request has the whole script.
  assert.match(asks, /· Thinking: I had better look first\./);
  assert.match(asks, /→ shell echo one > made \(1 more lines\)/);
  assert.match(asks, /script:\n\s+echo one > made\n\s+echo \$'\\e\[31m' two/);
  await t.type(`yes please${ENTER}`);
  await t.sees("It waits for your word on this call");
  await t.type(ctrl("u"));
  await t.type(`n because it is late${ENTER}`);
  await t.sees("I leave it.");
  await t.sees("done");
  const [task] = (await s.get("/api/chats")).filter((x) => x.project === "shop");
  assert.equal(task.state, "done");
  assert.ok((await s.get(`/api/chats/${task.id}/events/0`)).events.some((e) => e.kind === "user" && !e.by && e.text === "Fix the dööø 日本 thing"));
  await t.type(ESC);
  await t.sees(/✓ Fix the .* done · The shop/);
  await t.type("q");
  await t.sees("LEFT 0");
});
