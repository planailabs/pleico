// State machines on the page: writing and trying them, allowing a task's, and a task that goes by one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic, fakeProvider, isReview, start, startService, verdict } from "./helpers.mjs";
import { told, use, wait } from "./services-setup.mjs";
import { open, skip } from "./cdp.mjs";

/** Fixes, has it reviewed in another context, asks the user, and does it all once more. */
const LOOP = `export default function next({ state, context }) {
  const done = context.last.finished;
  switch (state.name) {
    case "start": return { name: "fix", system: "You fix.", input: state.json.goal };
    case "fix": return done ? { name: "review", context: "critic", system: "You review.", tools: ["read_*"], input: context.last.text } : state;
    case "review":
      if (!done) return state;
      if (state.json.again) { state.json.over = true; return { done: true, report: "Fixed twice" }; }
      return { name: "judge", ask: { question: "Once more?", options: ["yes"] } };
    case "judge":
      state.json.again = true;
      return { name: "fix", context: "main", input: "<b>Again</b>" };
  }
}`;

const system = (b) => b.system.map((x) => x.text).join("\n");

async function site(answer) {
  const p = await fakeProvider((b) => (isReview(b) ? verdict("allow") : answer(b)));
  const s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: p.url }), page = await open(s.base);
  await s.post("/api/projects", { id: "site", name: "My site", folder: s.workspace });
  const label = async (text) => { const b = `document.querySelector('[aria-label="${text}"]')`; await page.until(text, `!!${b} && ${b}.checkVisibility()`); await page.js(`${b}.click()`); };
  const has = (selector, text) => page.until(`"${text}" in ${selector}`, `[...document.querySelectorAll(${JSON.stringify(selector)})].some((e) => e.checkVisibility() && e.innerText.includes(${JSON.stringify(text)}))`);
  const lacks = async (selector, text) => assert.ok(!(await page.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.innerText).join("\\n")`)).includes(text), `"${text}" is in ${selector}`);
  return { ...s, page, label, has, lacks };
}

test("state machines on the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("one is written, tried before it is saved, chosen for a kind of work, and goes by its contexts", async () => {
      const { page, label, has, lacks, ...s } = await site((b) => (system(b).includes("You review.") ? anthropic({ text: "still <i>wrong</i>", tokens: 2000 }) : anthropic({ text: "fixed it", tokens: 40000 })));
      const old = (await s.post("/api/chats", { workspace: s.workspace, prompt: "An old one" })).id;
      await wait("the old task", async () => (await s.get(`/api/chats/${old}/events/0`)).task.state === "done");

      await page.click("State machines");
      await page.see("None yet.");
      await page.click("New state machine");
      // It begins with the example, which the server takes.
      await page.until("the example", `document.querySelector("[name=script]")?.value.includes('context: "critic"')`);
      await page.see("Saving allows the script");
      await page.click("Try the script");
      await has(".steps", "start → fix");
      await page.see("It would still be in review.");
      await has(".steps", "fix → review");
      await has(".steps", "in the context critic");
      await has(".steps pre", "fixed it");
      await page.type("[name=script]", 'export default ({ state }) => { console.log("<b>hm</b>"); return state.name === "start" ? { name: "a", calls: [{ tool: "shell", input: { script: "make" } }] } : fetch("https://x.example"); }');
      await page.click("Try the script");
      await has(".steps", "It would have called shell");
      await has(".steps", "a mistake");
      await has(".steps .bad", "there is no fetch while a script is only tried");
      await has(".trial", "<b>hm</b>");
      assert.deepEqual(await s.get("/api/state-machines"), []);
      // Tab leaves the script like any other field.
      await page.js(`document.querySelector("[name=script]").focus()`);
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      assert.equal(await page.js(`document.activeElement.textContent`), "Save and allow");

      await page.type("[name=name]", "loop");
      await page.type("[name=description]", "Fix and review");
      await page.type("[name=script]", "export default () => {");
      await page.click("Save and allow");
      await has("[role=alert]", "this can't be used: SyntaxError");
      await page.type("[name=script]", LOOP);
      await page.click("Save and allow");
      await page.see("State machine loop");
      const [m] = await s.get("/api/state-machines");
      assert.deepEqual([m.name, m.waits, m.allowed], ["loop", false, LOOP]);
      await page.type("[name=description]", "Fixes and reviews");
      await page.click("Save and allow");
      await page.see("Saved and allowed.");
      await page.click("Try the script");
      await has(".steps", "start → fix");

      await page.visit("settings/models");
      await page.click("New kind");
      await page.type("#edit-dialog [name=name]", "looped");
      await page.js(`document.querySelector("#edit-dialog [name=state_machine]").value = "loop"`);
      await page.click("Save");
      await page.see("by the state machine loop");
      await page.visit("state-machines");
      await page.see("The kind looped goes by it");
      await page.sure("Remove loop");
      await has("[role=alert]", "give it another one first");

      // state.json can be given where there is use for it.
      await page.visit("quick");
      const field = `document.querySelector("[name=state_json]")`, kind = (k) => page.js(`{ const e = document.querySelector("#page [name=kind]"); e.value = "${k}"; e.onchange(); }`);
      await page.until("the form", `!!${field}`);
      assert.equal(await page.js(`${field}.checkVisibility()`), false);
      await kind("looped");
      await page.type("[name=workspace]", s.workspace);
      await page.type("[name=prompt]", "Make it work");
      await page.type("[name=state_json]", "{goal: 1}");
      await page.click("Start");
      await has("[role=alert]", "state.json isn't JSON");
      await page.type("[name=state_json]", "[1]");
      await page.click("Start");
      await has("[role=alert]", "state.json has to be a JSON object");
      await page.type("[name=state_json]", '{"goal": "GOAL"}');
      await page.click("Start");

      // It asks, in the context of the critic. What had come until then is in its contexts.
      await has("#pinned", "Once more?");
      await has("#facts", "in the state judge, context critic · 2k of");
      await has("#log .state", "State review in the context critic");
      await has("#log .state .from", "GOAL");
      const contexts = () => page.js(`[...document.querySelectorAll("#contexts button")].map((b) => b.textContent + (b.getAttribute("aria-pressed") === "true" ? "*" : "")).join()`);
      assert.equal(await contexts(), "All*,main,critic");
      await page.click("main");
      assert.equal(await contexts(), "All,main*,critic");
      await lacks("#log", "still <i>wrong</i>");
      await has("#log", "Make it work");
      // Answered while another context is shown, the question goes where it belongs; what follows as well.
      await page.click("yes");
      await has("#log .state .from", "<b>Again</b>");
      await has("#facts", "done");
      await has("#facts", "in the state review, context critic · 2k of");
      await lacks("#log", "Once more?");
      await lacks("#log", "State review");
      await page.click("critic");
      await has("#log", "Once more?");
      await has("#log", "Result for the state machine: ask");
      await lacks("#log", "Make it work");
      await page.click("All");
      await has("#log", "The state machine stored something");
      await has("#reports", "Fixed twice");
      assert.deepEqual(await page.js(`[...document.querySelectorAll("#log .state strong")].map((e) => e.textContent)`), ["fix", "review", "judge", "fix", "review"]);
      // Another tab has no contexts, and a task without a state machine nothing of all this.
      await page.click("Jobs");
      await page.until("the choice to go", `document.getElementById("contexts")?.checkVisibility() === false`);
      await page.visit(`task/${old}`);
      await has("#log", "fixed it");
      await page.until("its tokens", `document.getElementById("facts").textContent.includes("40k of")`);
      assert.equal(await page.js(`document.querySelectorAll("#contexts button, #log .state").length`), 0);
      await lacks("#facts", "context");
      page.close();
    }),

    t.test("a task's script is shown with its changes, and allowed as it was shown", async () => {
      const script = (n) => `export default ({ state }) => {\n  // one\n  // two\n  // three\n  // four\n  // five\n  return state; // ${n}\n}`;
      const { page, has, lacks, ...s } = await site((b) => {
        const n = /WRITE (\w+)/.exec(told(b))?.[1];
        return n && !JSON.stringify(b.messages).includes("tool_result") ? use("state_machine_save", { name: "loop", description: "<b>Better</b>", script: script(n) }) : anthropic({ text: "ok" });
      });
      const write = async (n) => { await s.post("/api/chats", { workspace: s.workspace, prompt: `WRITE ${n}` }); await wait(n, async () => (await s.get("/api/state-machines"))[0]?.script === script(n)); };
      const allowed = async () => (await s.get("/api/state-machines"))[0].allowed;
      await write("first");
      await has(".ask", "It doesn't run before you allow it.");
      await has(".ask pre", "// first");
      await has(".ask", "<b>Better</b>");
      await page.click("Allow exactly this");
      await page.see("Nothing waits for you.");
      assert.equal(await allowed(), script("first"));

      await write("second");
      await has(".ask .diff .add", "+  return state; // second");
      await has(".ask .diff .del", "-  return state; // first");
      await lacks(".ask .diff", "// one");
      // It changes while it is read, and the page doesn't look again by itself.
      await page.js(`Object.defineProperty(document, "hidden", { value: true, configurable: true })`);
      await write("third");
      await page.click("Allow exactly this");
      await has("[role=alert]", "has changed since you read it");
      await has(".ask .diff .add", "// third");
      assert.equal(await allowed(), script("first"));
      await page.visit("state-machines/edit/loop");
      await has(".warning", "Saving allows it");
      await page.visit("state-machines");
      await page.sure("Keep the one before");
      await page.until("the question to go", `!document.querySelector(".ask")`);
      const [m] = await s.get("/api/state-machines");
      assert.deepEqual([m.script, m.waits], [script("first"), false]);
      page.close();
    }),

    t.test("a cron entry and a trigger with a state.json", async () => {
      const { page, label, has, ...s } = await site(() => anthropic({ text: "ok" }));
      const field = (name) => `#edit-dialog [name="${name}"]`, state = async () => (await s.get("/api/automation"))[0];
      for (const [tab, add, more] of [["cron", "New cron entry", {}], ["triggers", "New trigger", { name: "t", script: "true" }]]) {
        await page.visit(`project/site/${tab}`);
        await page.click(add);
        for (const [k, v] of Object.entries({ title: "T", prompt: "P", tz: "UTC", state_json: "{nope", ...more })) await page.type(field(k), v);
        await page.click("Save");
        await has("#edit-dialog [role=alert]", "isn't JSON");
        await page.type(field("state_json"), '{"n": [1]}');
        await page.click("Save");
        await page.until("it to be kept", `!document.getElementById("edit-dialog").open`);
        const def = async () => { const p = await state(); return (tab === "cron" ? p.crons : p.triggers)[0].def; };
        assert.deepEqual((await def()).state_json, { n: [1] });
        await label(tab === "cron" ? "Edit T" : "Edit t");
        await page.until("what was kept", `JSON.stringify(JSON.parse(document.querySelector('${field("state_json")}').value || "0")) === '{"n":[1]}'`);
        await page.js(`document.querySelector('${field("state_json")}').value = ""`);
        await page.click("Save");
        await page.until("it to be kept", `!document.getElementById("edit-dialog").open`);
        assert.ok(!("state_json" in (await def())));
      }
      page.close();
    }),
  ]);
});
