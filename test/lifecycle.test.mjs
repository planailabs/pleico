// The states of a task, and what a turn does when a model stops early, is full, or has reached a limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { anthropic, fakeProvider, isReview, sleep, start, startService, verdict } from "./helpers.mjs";

const said = (body) => JSON.stringify(body.messages);
const isSummary = (body) => said(body).includes("about to be compacted");
async function setup(script, change) {
  const p = await fakeProvider((body, n) => (isReview(body) ? verdict("allow") : script(body, n)));
  const s = await start({ ANTHROPIC_BASE_URL: p.url }, change);
  const task = async (id) => (await s.get(`/api/chats/${id}/events/0`));
  const until = async (id, state) => { for (let i = 0; i < 400; i++) { const r = await task(id); if (r.task.state === state) return r; await sleep(50); } assert.fail(`${id} never was ${state}: ${JSON.stringify((await task(id)).task)}`); };
  const go = async (prompt = "go", more = {}) => (await s.post("/api/chats", { workspace: s.workspace, prompt, ...more })).id;
  const list = async (id) => (await s.get("/api/chats")).find((c) => c.id === id);
  const db = (sql, ...values) => { const d = new DatabaseSync(path.join(s.state, "pleico.db"), { timeout: 5000 }); try { return d.prepare(sql).all(...values); } finally { d.close(); } };
  return { ...s, p, task, until, go, list, db };
}

test("what something is doing is written only by its state machine", () => {
  const src = path.resolve(import.meta.dirname, "../src");
  // The columns that a state is made of, the function that writes them, and helpers that write any column.
  const machines = [
    ["tasks", "set_task", "lifecycle.blood", "advance", "active|waiting|wake|start_now|queued|holds|crashes|pause_after|state|outcome"],
    ["machine_calls", "", "machines.blood", "advance_call", "state|answer"],
    ["goals", "", "goals.blood", "advance_goal", "state|reason|tries|checked|checked_at"],
    ["aims", "", "aim.blood", "advance_aim", "state|reason|rounds|stuck|told|revision|text|verified|most"],
    ["jobs", "set_job", "job.blood", "advance_job", "background|seen|ended"],
    ["automation_runs", "", "automation_run.blood", "advance_run", "started|ended|waits|waits_since|error"],
    ["triggers", "set_trigger", "automation_trigger.blood", "advance_trigger", "enabled|waits|approved|failures|ends"],
    ["syncs", "", "automation_sync.blood", "advance_sync", "status|fixer|last_run|last_ok|told"],
    ["services", "set_daemon", "services_run.blood", "advance_service", "status|run|enabled|restart|failures|next_start"],
  ];
  for (const f of readdirSync(src).filter((f) => f.endsWith(".blood") && f !== "schema.blood")) {
    // Tests may put things into any state.
    const code = readFileSync(path.join(src, f), "utf8").replace(/^(?:priv fn|test ")[^]*?^}/gm, "");
    for (const [table, setter, home, advance, columns] of machines) {
      const body = f === home ? code.replace(new RegExp(`^(?:pub )?fn ${advance}\\([^]*?^}`, "m"), "") : code;
      assert.ok(f !== home || body !== code, `${advance} is not in ${home}`);
      const writes = new RegExp(`(?:UPDATE ${table} SET${setter && `|\\b${setter}\\(`})[^\n]*`, "g");
      for (const [text] of body.matchAll(writes)) assert.doesNotMatch(text.split(" WHERE ")[0], new RegExp(`\\b(?:${columns}) = `), `${f}: ${text}`);
    }
  }
});

test("a turn goes on where a model stops early", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a reply that hits the output limit is finished, and the report is whole", async () => {
      const s = await setup((body) => [anthropic({ text: "The answer ", stop: "max_tokens" }), anthropic({ thinking: "hm", unsigned: true, stop: "max_tokens" }), anthropic({ text: "is 42." })][body.messages.filter((m) => m.role === "user" && JSON.stringify(m).includes("cut off")).flatMap((m) => m.content).filter((c) => c.text?.includes("cut off")).length]);
      const id = await s.go(), r = await s.until(id, "done");
      assert.equal((await s.db("SELECT report FROM tasks WHERE id = ?", id))[0].report, "The answer is 42.");
      assert.equal(r.events.filter((e) => e.name === "cut").length, 2);
      // A thought without its signature would be refused.
      assert.doesNotMatch(said(s.p.requests.at(-1).body), /"thinking"/);
    }),

    t.test("but not for ever", async () => {
      const s = await setup(() => anthropic({ text: "la ", stop: "max_tokens" }));
      const r = await s.until(await s.go(), "failed");
      assert.match(r.events.at(-1).text, /output limit 4 times in a row/);
      assert.equal(s.p.requests.length, 4);
    }),

    t.test("a conversation that doesn't fit is compacted, once", async () => {
      let small = false;
      const s = await setup((body) => {
        if (isSummary(body)) { small = !said(body).includes("PADDING".repeat(3000)); return anthropic({ text: "SHORT" }); }
        return said(body).includes("SHORT") ? anthropic({ text: "fine now" }) : { status: 400, error: { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } } };
      }, (c) => { for (const p of c.profiles) { p.context_window = 30000; p.max_output = 5000; } });
      const id = await s.go(`Paint the shed. ${"PADDING".repeat(6000)}`), r = await s.until(id, "done");
      assert.deepEqual([small, r.events.filter((e) => e.kind === "compact").length, r.events.at(-1).text], [true, 1, "fine now"]);
      const hopeless = await setup((body) => (isSummary(body) ? anthropic({ text: "SHORT" }) : { status: 413, error: {} }));
      assert.match((await hopeless.until(await hopeless.go(), "failed")).events.at(-1).text, /not even compacted/);
    }),

    t.test("a limit is waited for, without a place in the queue", async () => {
      let limited = true;
      const s = await setup((body) => (limited && said(body).includes("FIRST") ? { status: 429, headers: { "retry-after": "7200" }, error: { error: { type: "rate_limit_error", message: "slow down" } } } : anthropic({ text: "ok" })), (c) => { c.max_tasks = 1; });
      const id = await s.go("FIRST"), r = await s.until(id, "queued");
      assert.match(r.task.why, /has reached a limit\. The task goes on by itself at 20/);
      assert.match(r.events.at(-1).text, /slow down/);
      const [{ held_until, holds, active }] = s.db("SELECT held_until, holds, active FROM tasks WHERE id = ?", id);
      assert.ok(Math.abs(held_until - Date.now() - 7205000) < 20000 && holds === 1 && active === 0);
      assert.equal(s.p.requests.length, 1);
      // Another one can use its place.
      await s.until(await s.go("SECOND"), "done");
      assert.equal((await s.list(id)).state, "queued");
      limited = false;
      s.db("UPDATE tasks SET held_until = 1 WHERE id = ?", id);
      assert.equal((await s.until(id, "done")).events.at(-1).text, "ok");
      assert.equal(s.db("SELECT holds FROM tasks WHERE id = ?", id)[0].holds, 0);
    }),

    t.test("the user can start it at once; a used-up balance is no limit to wait for", async () => {
      let answer = { status: 429, headers: { "retry-after": "7200" }, error: {} };
      const s = await setup(() => answer), id = await s.go();
      await s.until(id, "queued");
      answer = anthropic({ text: "ok" });
      await s.post(`/api/chats/${id}/retry`);
      await s.until(id, "done");
      answer = { status: 429, error: { error: { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } } } };
      await s.until(await s.go(), "failed");
    }),

    t.test("the subscription's limit says itself when it ends", async () => {
      const at = Math.round(Date.now() / 1000) + 3600;
      const query = async function* () { yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: at } }; yield { type: "result", subtype: "success", is_error: true, result: "You've hit your limit" }; };
      const s = await start(await startService(query), (c) => { c.default_profile = "claude"; });
      await s.say("go");
      const r = { task: (await s.until("the wait", (r) => r.events.at(-1)?.name === "limit"), await sleep(100), await s.get(`/api/chats/${s.id}/events/0`)).task };
      assert.ok(r.task.why.includes(new Date((at + 5) * 1000).toISOString().slice(0, 16)), r.task.why);
    }),
  ]);
});

test("moves that make no sense are refused", async () => {
  const s = await setup((body) => (said(body).includes("SLOW") && body.messages.length === 1 ? anthropic({ tool: { name: "shell", input: { script: "sleep 30" } } }) : anthropic({ text: "ok" })), (c) => { c.max_tasks = 1; });
  const over = await s.go();
  await s.until(over, "done");
  // What is over keeps its outcome, also if the user doesn't want it to go on.
  await s.post(`/api/chats/${over}/stop`);
  assert.deepEqual({ ...s.db("SELECT phase, outcome, report FROM tasks WHERE id = ?", over)[0] }, { phase: "paused", outcome: "done", report: "ok" });
  // Cancelled is for good.
  await s.post(`/api/chats/${over}/cancel`);
  for (const what of ["pause", "retry"]) assert.ok((await s.post(`/api/chats/${over}/${what}`)).status >= 400, what);
  assert.equal((await s.list(over)).state, "cancelled");
  // Without its only message, a task in the queue has nothing to do.
  const slow = await s.go("SLOW"), waits = await s.go();
  await s.until(slow, "running");
  const r = await s.until(waits, "queued");
  await s.post(`/api/chats/${waits}/unsend`, { id: r.task.messages[0].id });
  await s.until(waits, "new");
  await s.post(`/api/chats/${slow}/stop`);
  await s.until(slow, "paused");
});
