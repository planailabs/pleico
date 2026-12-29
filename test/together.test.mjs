// Where the parts meet: secrets stay hidden in what services and triggers print, and the user hears
// of what waits for them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { setup, told, wait } from "./services-setup.mjs";

const SECRET = 'hush-"quoted"-4711';
const keep = async (s) => { const r = await s.post("/api/secrets", { project: "p", name: "TOKEN", value: SECRET }); assert.equal(r.status, 200, r.error); };
const news = async (s, kind) => (await s.get("/api/notifications")).history.filter((n) => n.kind === kind);
/** Neither as it is nor as JSON has it. */
const hidden = (value, what) => { const text = typeof value === "string" ? value : JSON.stringify(value); for (const part of ["hush-", "4711"]) assert.ok(!text.includes(part), `${what} shows the secret: ${text}`); };

test("the parts together", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("a service's output and its failing check hide secrets", async () => {
      const s = await setup();
      await keep(s);
      await s.save({ name: "web", script: 'echo "key: $TOKEN"; printf %s "$TOKEN" > got; sleep 60', health: 'echo "refused $TOKEN"; false', ready_timeout: 1, interval: 1 });
      const d = await s.reach("web", "backoff");
      assert.equal(s.read("got"), SECRET);
      assert.match(d.last_error, /refused \*\*\*/);
      const logs = await s.post("/api/services/logs", { project: "p", name: "web" });
      assert.match(logs.text, /key: \*\*\*/);
      hidden(await s.list(), "the list");
      hidden(logs, "the log");
      await s.act("web", "stop");
    }),

    t.test("a trigger's events, errors and log hide secrets, from its tasks too", async () => {
      const s = await setup();
      await keep(s);
      const script = `node -e 'console.log(JSON.stringify({ key: "a", vars: { url: process.env.TOKEN } }))'; echo "oops $TOKEN" >&2; exit 3`;
      const r = await s.post("/api/triggers", { project: "p", name: "t", def: { every: "1h", title: "T {{key}}", prompt: "look at {{vars.url}}", script } });
      assert.equal(r.status, 200, r.error);
      const all = () => s.post("/api/automation/runs", { project: "p", kind: "trigger", name: "t" });
      const run = await wait("the run", async () => { const [x] = Object.values(await all()).filter((x) => x?.ended); return x; });
      assert.match(run.output, /oops \*\*\*/);
      hidden(run, "the run");
      const asked = await wait("the task", () => s.requests.find((q) => told(q.body).includes("The event that started this task")));
      assert.match(told(asked.body), /\{\{vars\.url\}\}: \*\*\*/);
      hidden(asked.body, "the request");
    }),

    t.test("the user hears once of what a repository wants to run", async () => {
      const s = await setup();
      for (const [dir, about] of [["services/web", "SERVICE.md"], ["triggers/look", "TRIGGER.md"]]) {
        mkdirSync(s.file(`.agents/${dir}`), { recursive: true });
        writeFileSync(s.file(`.agents/${dir}/run`), "touch ran");
        writeFileSync(s.file(`.agents/${dir}/${about}`), about === "SERVICE.md" ? "---\ndescription: a server\n---\n" : "---\nevery: 1h\ntitle: T\n---\nLook.");
      }
      await wait("both", async () => (await news(s, "service")).length && (await news(s, "trigger")).length);
      await new Promise((r) => setTimeout(r, 1500));
      assert.deepEqual((await news(s, "service")).map((n) => n.title), ["The service web waits for you"]);
      assert.deepEqual((await news(s, "trigger")).map((n) => n.title), ["The trigger look waits for you"]);
      assert.equal(s.read("ran"), "");
    }),
  ]);
});
