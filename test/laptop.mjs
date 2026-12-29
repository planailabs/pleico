// Another of the user's machines for a test: a second pleico with a home and a state folder of its own,
// which connects to the first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { anthropic, bin, cleanups, endAll, fakeProvider, isReview, pleico, sleep, start, verdict } from "./helpers.mjs";
import { answers, use } from "./services-setup.mjs";

export const lastResult = (b) => b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").at(-1)?.content ?? "";

/** A server, and a machine called laptop with a folder for the project p. `steps`: what the model does. */
export async function laptop(steps, { judge = () => "allow", project = {}, env: more = {} } = {}) {
  const judged = [], results = [], asked = [];
  const p = await fakeProvider((b) => {
    if (isReview(b)) { judged.push(JSON.stringify(b.messages)); return verdict(judge(JSON.stringify(b.messages))); }
    const n = answers(b);
    asked.push(b); results[n] = lastResult(b);
    const step = typeof steps === "function" ? steps(b, n) : steps[n] ?? "The end.";
    return typeof step === "string" ? anthropic({ text: step }) : typeof step[0] === "string" ? use(step[0], step[1] ?? {}) : step;
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...more });
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", ...project })).status, 200);
  const home = path.join(s.root, "far home"), folder = path.join(home, "code/x"), env = { HOME: home, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", PLEICO_DATA: "", TMPDIR: path.join(home, "tmp") };
  for (const d of [folder, path.join(home, "code/other"), path.join(home, "tmp"), path.join(home, ".ssh")]) mkdirSync(d, { recursive: true });
  const local = (args, input = "") => pleico(s.state, ["local", ...args], { input, env });
  const added = await pleico(s.state, ["machine", "add", "laptop"]);
  assert.equal(added.code, 0, added.err);
  const token = added.out.trim(), config = path.join(home, ".config/pleico-local/config.json"), far = path.join(home, ".local/state/pleico-local");
  let child;
  const serve = async () => {
    child = spawn(bin, ["local", "serve"], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", (d) => { said += d; });
    const mine = child;
    for (let i = 0; i < 200 && !said.includes("Connected"); i++) { if (mine.exitCode !== null) break; await sleep(25); }
    return { said: () => said, code: () => mine.exitCode };
  };
  const down = () => new Promise((r) => { if (!child || child.exitCode !== null) return r(); child.once("exit", r); child.kill("SIGKILL"); });
  cleanups.push(() => { child?.kill("SIGKILL"); endAll(far); });
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(far, "pleico.db")); try { d.exec("PRAGMA busy_timeout = 10000"); return d.prepare(sql).all(...args); } finally { d.close(); } };
  const serverDb = (sql, ...args) => { const d = new DatabaseSync(path.join(s.state, "pleico.db")); try { d.exec("PRAGMA busy_timeout = 10000"); return d.prepare(sql).all(...args); } finally { d.close(); } };
  const login = async () => {
    const r = await local(["login", s.base], token);
    assert.equal(r.code, 0, r.err);
    const a = await local(["add", folder, "--project", "p"]);
    assert.equal(a.code, 0, a.err);
  };
  const task = async (prompt, more = {}) => { const r = await s.post("/api/chats", { project: "p", machine: "laptop", prompt, ...more }); assert.equal(r.status, 201, r.error); return r.id; };
  const look = (id) => s.get(`/api/chats/${id}/events/0`);
  const until = async (id, what, ok) => { for (let i = 0, n = 0; i < 400; i++) { const r = await look(id); if (ok(r)) return r; if (r.events?.length !== n) { n = r.events?.length; i = 0; } await sleep(50); } assert.fail(`timed out waiting for ${what}: ${JSON.stringify((await look(id)).events.map((e) => [e.kind, e.name, (e.text ?? "").slice(0, 300)]), null, 1)}`); };
  const ends = (id, state = "done") => until(id, state, (r) => r.task.state === state);
  return { ...s, env, p, judged, results, asked, home, folder, local, token, config, far, serve, down, db, serverDb, login, task, look, until, ends };
}
