// What the tests of services, locks and the sweeper share.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { sleep, fakeProvider, anthropic, verdict, isReview, start } from "./helpers.mjs";

/** What a task was told, without the results of its tools, which name other tasks. */
export const told = (body) => body.messages.flatMap((m) => (typeof m.content === "string" ? [m.content] : m.content.filter((c) => c.type === "text").map((c) => c.text))).join("\n");
export const answers = (body) => body.messages.filter((m) => m.role === "assistant").length;
export const use = (name, input) => anthropic({ tool: { id: `t${Math.random().toString(36).slice(2)}`, name, input } });

export async function wait(what, f, tries = 200) {
  for (let i = 0; i < tries; i++) { const r = await f(); if (r) return r; await sleep(60); }
  assert.fail(`timed out waiting for ${what}`);
}

export async function setup(script = () => anthropic({ text: "ok" }), project = {}) {
  const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : script(body)));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", ...project })).status, 200);
  const db = (sql, ...args) => { const d = new DatabaseSync(path.join(s.root, "state/pleico.db")); try { d.exec("PRAGMA busy_timeout = 10000"); return d.prepare(sql).all(...args); } finally { d.close(); } };
  const list = () => s.get("/api/services");
  const service = async (name) => { const x = (await list()).services.find((x) => x.service.name === name); return x && { ...x.service, digest: x.digest }; };
  const reach = (name, status) => wait(`${name} to be ${status}`, async () => { const d = await service(name); return d?.status === status && d; });
  const act = (name, action, digest) => s.post("/api/services/action", { project: "p", name, action, digest });
  const save = async (service) => { const r = await s.post("/api/services", { project: "p", service }); assert.equal(r.status, 200, r.error); };
  const file = (name) => path.join(s.workspace, name);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
  const task = async (prompt, more = {}) => { const r = await s.post("/api/chats", { project: "p", prompt, ...more }); assert.equal(r.status, 201, r.error); return r.id; };
  const state = async (id) => (await s.get(`/api/chats/${id}/events/0`)).task;
  const ends = (id, wanted = "done") => wait(`${id} to be ${wanted}`, async () => (await state(id)).state === wanted);
  const results = async (id) => (await s.get(`/api/chats/${id}/events/0`)).events.filter((e) => e.kind === "tool_result").map((e) => e.text);
  return { ...s, requests: p.requests, db, list, service, reach, act, save, file, read, task, state, ends, results };
}

/** Makes a task look untouched for ten days. */
export function age(s, id) {
  const then = Date.now() - 10 * 86400000;
  s.db("UPDATE tasks SET created = ? WHERE id = ?", then, id);
  s.db("UPDATE events SET at = ? WHERE task = ?", then, id);
}
