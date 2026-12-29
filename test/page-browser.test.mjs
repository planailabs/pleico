// What the page has in common everywhere, and the smaller things on a task's and a project's pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic, fakeProvider, isReview, start, verdict } from "./helpers.mjs";
import { answers, told, use, wait } from "./services-setup.mjs";
import { open, shot, skip } from "./cdp.mjs";

async function site(answer = () => anthropic({ text: "ok" })) {
  const p = await fakeProvider((b) => (isReview(b) ? verdict("allow") : answer(b, told(b), answers(b))));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.post("/api/projects", { id: "p", name: "My site", folder: s.workspace, devshell: "off", rules: [{ action: "allow", tool: "*", command: "", target: "" }] });
  const page = await open(s.base);
  const task = async (prompt, more) => { const r = await s.post("/api/chats", { project: "p", prompt, ...more }); assert.ok(r.id, r.error); return r.id; };
  const state = async (id) => (await s.get(`/api/chats/${id}/events/0`)).task.state;
  return { ...s, page, task, state, reach: (id, wanted) => wait(`${id} to be ${wanted}`, async () => (await state(id)) === wanted) };
}

test("the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("cancelling a task takes a second thought, also by keyboard", async () => {
      const s = await site((b, all, n) => (n === 0 ? use("shell", { script: "sleep 30" }) : anthropic({ text: "ok" }))), { page } = s;
      const id = await s.task("wait");
      await page.visit(`task/${id}`);
      const cancel = `[...document.querySelectorAll("#task-actions button")].find((b) => b.textContent.startsWith("Cancel"))`;
      await page.until("the button", `!!${cancel}`);
      await page.see("working");
      // Enter held down: its repeats are no second thought.
      await page.js(`${cancel}.focus()`);
      const enter = (autoRepeat) => page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", autoRepeat });
      await enter(false); await enter(true); await enter(true);
      assert.equal(await page.js(`document.activeElement.textContent`), "Cancel for good?");
      assert.equal(await page.js(`document.querySelector("[data-sure] + [role=alert]").textContent`), "Press again within 5 seconds: Cancel");
      // What comes in meanwhile doesn't take the question or the focus away.
      await s.post(`/api/chats/${id}/title`, { text: "Another name" });
      await page.until("the page to have heard of it", `document.title.startsWith("Another name")`);
      assert.equal(await page.js(`document.activeElement.textContent`), "Cancel for good?");
      assert.equal(await s.state(id), "running");
      await shot(page, "sure");
      await enter(false);
      await s.reach(id, "cancelled");
      await page.see("cancelled");
      page.close();
    }),

    t.test("a project's list of tasks follows what happens", async () => {
      const s = await site((b, all) => anthropic({ text: "ok" })), { page } = s;
      await page.visit("project/p/tasks");
      await page.see("No tasks.");
      await page.js(`document.querySelector("#page [name=active]").focus()`);
      const id = await s.task("made elsewhere");
      await page.until("the task", `document.querySelector("#page .task-row .title")?.textContent === "made elsewhere"`);
      assert.equal(await page.js(`document.activeElement.name`), "active");
      await s.reach(id, "done");
      await page.js(`document.querySelector("#page [name=active]").click()`);
      await page.see("No tasks.");
      page.close();
    }),

    t.test("a question that nobody answers goes away, and a double click is one press", async () => {
      const s = await site(), { page } = s;
      { const r = await s.post("/api/secrets", { name: "MY_KEY", value: "valuable" }); assert.equal(r.status, 200, r.error); }
      await page.visit("settings/secrets");
      const b = `document.querySelector('[aria-label="Remove MY_KEY of Every project"]')`;
      await page.until("the button", `!!${b}`);
      const { x, y } = await page.js(`{ const e = ${b}; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); }`);
      for (const clickCount of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
      await page.until("the question", `!!document.querySelector('[aria-label="Remove for good? MY_KEY of Every project"]')`);
      assert.equal((await s.get("/api/secrets")).length, 1);
      await page.until("the button as it was", `!!${b} && !document.querySelector("[data-sure]")`);
      page.close();
    }),
  ]);
});
