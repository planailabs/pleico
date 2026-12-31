// The goal of a task: rounds until it is reached, by the model's word or a verifier's, and what the user does with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic } from "./helpers.mjs";
import { answers, setup, told, use, wait } from "./services-setup.mjs";

const plan = (...steps) => (body) => steps[answers(body)] ?? anthropic({ text: "more" });
const events = async (s, id) => (await s.get(`/api/chats/${id}/events/0`)).events;
const rounds = (all) => all.filter((e) => e.name === "goal-round").length;
const goal = async (s, id) => (await s.state(id)).goal;
const act = (s, id, action, more = {}) => s.post(`/api/chats/${id}/goal`, { action, ...more });
const say = (text) => anthropic({ text });

test("a task is kept at its goal", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("round after round, until the model says that it is reached", async () => {
      const s = await setup(plan(say("one"), say("two"), use("goal_update", { action: "reached", why: "all there" }), say("CLOSING")));
      const id = await s.task("/goal Ship it");
      await s.ends(id);
      const all = await events(s, id), g = await goal(s, id);
      assert.deepEqual([g.state, g.rounds, g.verified, g.by_user], ["reached", 2, false, true]);
      assert.equal(rounds(all), 2);
      assert.match(s.db("SELECT report FROM tasks WHERE id = ?", id)[0].report, /^Goal reached\.\n\nCLOSING/);
      // It is the user's word, and told to the model as the goal.
      assert.equal(all.find((e) => e.kind === "user" && !e.by).text, "/goal Ship it");
      assert.match(told(s.requests[0].body), /The goal of this task[^]*Ship it[^]*The user has set this goal/);
      // It said so once, and what comes later isn't about the goal.
      await s.post(`/api/chats/${id}/messages`, { text: "thanks" });
      await s.ends(id);
      await wait("the report", () => s.db("SELECT report FROM tasks WHERE id = ?", id)[0].report === "more");
    }),

    t.test("a verified one only by the word of another agent, which doesn't hear the reasons as such", async () => {
      let looked = 0;
      const s = await setup((b) => told(b).includes("Find out whether this is true")
        ? say(`{"decision":"${looked++ ? "allow" : "deny"}","reason":"looked ${looked}"}`)
        : plan(use("goal_update", { action: "reached", why: "trust me" }), use("goal_update", { action: "reached", why: "now really" }), say("CLOSING"))(b));
      const id = await s.task("/goal:verified Ship it");
      await s.ends(id);
      const g = await goal(s, id), r = await s.results(id);
      assert.deepEqual([g.state, g.verified, looked], ["reached", true, 2]);
      assert.match(r[0], /isn't reached yet.*looked 1/s);
      assert.match(r[1], /The goal is reached.*looked 2/s);
      const order = told(s.requests.find((x) => told(x.body).includes("Find out whether")).body);
      assert.match(order, /This goal is reached, all of it:\nShip it[^]*which proves nothing:\ntrust me/);
      assert.match(s.db("SELECT report FROM tasks WHERE id = ?", id)[0].report, /^Goal reached, confirmed by a verifier/);
    }),

    t.test("until its rounds are used up, and the user gives it more", async () => {
      const s = await setup();
      const id = await s.task("hello");
      await s.ends(id);
      assert.equal((await act(s, id, "set", { text: "Never ends", rounds: 2 })).status, 200);
      await wait("the block", async () => (await goal(s, id)).state === "blocked");
      await s.ends(id);
      assert.equal(rounds(await events(s, id)), 2);
      assert.match(s.db("SELECT report FROM tasks WHERE id = ?", id)[0].report, /^Goal not reached: Its 2 rounds are used up/);
      await act(s, id, "resume");
      await wait("four rounds", async () => rounds(await events(s, id)) === 4);
      await s.ends(id);
    }),

    t.test("blocked only if the same is in the way a round later, and resumed only when the user says so", async () => {
      const stuck = () => use("goal_update", { action: "blocked", why: `no key ${Math.random()}` });
      const s = await setup(plan(stuck(), say("tried"), stuck(), say("CLOSING"), use("goal_update", { action: "resume", why: "they said so" }), use("goal_update", { action: "reached", why: "done" }), say("END")));
      const id = await s.task("/goal Ship it");
      await s.ends(id);
      const r = await s.results(id);
      assert.match(r[0], /Try another way first/);
      assert.match(r[1], /The goal is blocked now/);
      assert.equal((await goal(s, id)).state, "blocked");
      await s.post(`/api/chats/${id}/messages`, { text: "go on" });
      await wait("the end", async () => (await goal(s, id)).state === "reached");
    }),

    t.test("the model can set one, but not touch the user's", async () => {
      const s = await setup(plan(use("goal_set", { goal: "Mine", verified: true }), use("goal_set", { goal: "Easier" }), use("goal_update", { action: "drop", why: "no" }), say("END")));
      const id = await s.task("a long thing");
      await s.ends(id);
      assert.equal(await goal(s, id), null);
      const set = (await events(s, id)).filter((e) => e.kind === "goal").map((e) => JSON.parse(e.input || "{}"));
      // What had to be confirmed still has to.
      assert.deepEqual(set.slice(0, 2).map((g) => [g.text, g.verified, g.by_user]), [["Mine", true, false], ["Easier", true, false]]);
      const u = await setup(plan(use("goal_set", { goal: "Easier" }), use("goal_update", { action: "drop", why: "hard" }), use("goal_update", { action: "resume", why: "x" }), use("goal_update", { action: "reached", why: "x" }), say("END")));
      const other = await u.task("/goal Theirs");
      await u.ends(other);
      const r = await u.results(other);
      assert.match(r[0], /the user has set a goal/); assert.match(r[1], /only they can drop it/); assert.match(r[2], /the goal is active/);
    }),

    t.test("what the user says about it isn't a message, and nonsense is refused", async () => {
      const s = await setup(plan(say("first"), use("sleep", { seconds: 60 })));
      const send = (text) => s.post(`/api/chats/${id}/messages`, { text });
      const id = await s.task("/goal Ship it");
      await wait("a round", async () => rounds(await events(s, id)) === 1);
      await send("/goal edit Ship that"); await send("/goal pause");
      let g = await goal(s, id);
      assert.deepEqual([g.text, g.state], ["Ship that", "paused"]);
      assert.equal((await s.state(id)).messages.length, 0);
      for (const bad of ["/goal", "/goal:sure x", "/goal edit"]) assert.match((await send(bad)).error, /write \/goal and what is to be reached/);
      await send("/goal clear");
      assert.equal(await goal(s, id), null);
      assert.match((await send("/goal pause")).error, /no goal/);
      await s.post(`/api/chats/${id}/stop`);
      assert.match((await s.post("/api/chats", { project: "p", prompt: "/goal" })).error, /write \/goal/);
      assert.equal((await s.get("/api/chats")).filter((c) => c.project).length, 1);
    }),

    t.test("a task that waits for its subtasks doesn't use up rounds", async () => {
      const s = await setup((b) => (told(b).includes("KID") && !told(b).includes("PARENT") ? plan(use("sleep", { seconds: 3 }), say("kid done"))(b) : plan(use("task_spawn", { title: "k", prompt: "KID" }), say("waiting"), use("goal_update", { action: "reached", why: "kid did it" }), say("CLOSING"))(b)), { default_action: "allow" });
      const id = await s.task("/goal PARENT does it");
      await s.ends(id);
      assert.equal((await goal(s, id)).state, "active");
      await wait("the goal", async () => (await goal(s, id)).state === "reached");
      assert.equal(rounds(await events(s, id)), 0);
    }),
  ]);
});
