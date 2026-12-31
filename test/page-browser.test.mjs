// What the page has in common everywhere, and the smaller things on a task's and a project's pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sleep, anthropic, fakeProvider, isReview, start, verdict } from "./helpers.mjs";
import { answers, told, use, wait } from "./services-setup.mjs";
import { open, shot, skip } from "./cdp.mjs";

async function site(answer = () => anthropic({ text: "ok" }), project = {}, review = () => verdict("allow")) {
  const p = await fakeProvider((b) => (isReview(b) ? review(b) : answer(b, told(b), answers(b))));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.post("/api/projects", { id: "p", name: "My site", folder: s.workspace, devshell: "off", rules: [{ action: "allow", tool: "*", command: "", target: "" }], ...project });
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
      const place = () => page.js(`{ const e = ${b}; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); ({ x: r.x + r.width / 2, y: r.y + r.height / 2 + scrollY, at: scrollY }); }`);
      // Panels above it may still be loading and move it away from under the pointer.
      let now = await place(), still = 0;
      for (let i = 0; i < 100 && still < 5; i++) { await sleep(60); const next = await place(); still = next.y === now.y && next.at === now.at ? still + 1 : 0; now = next; }
      const x = now.x, y = now.y - now.at;
      for (const clickCount of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
      await page.until("the question", `!!document.querySelector('[aria-label="Remove for good? MY_KEY of Every project"]')`);
      assert.equal((await s.get("/api/secrets")).length, 1);
      await page.until("the button as it was", `!!${b} && !document.querySelector("[data-sure]")`);
      page.close();
    }),

    t.test("a task over its budget waits for more, in the inbox and on its page", async () => {
      const s = await site((b, all, n) => (n < 2 ? anthropic({ tool: { id: `t${n}`, name: "shell", input: { script: "true" } }, tokens: 100 }) : anthropic({ text: "All done.", tokens: 10 })), { budget: { tokens: 50, cost: 0, minutes: 0 } }), { page } = s;
      const id = await s.task("dear");
      await s.reach(id, "paused");
      await page.until("the count", `document.getElementById("waiting").textContent === "1"`);
      await page.until("it to wait", `[...document.querySelectorAll("#page section")].find((x) => x.innerText.startsWith("Waiting for you")).innerText.includes("over its budget: it used 105 of 50 tokens")`);
      await page.visit(`task/${id}`);
      await page.see("Its budget is used up: 105 of 50 tokens.");
      await page.type("[name=more-tokens]", "20");
      await shot(page, "budget");
      // What is typed stays, whatever else is drawn.
      await s.post(`/api/chats/${id}/title`, { text: "Another" });
      await page.until("the title", `document.getElementById("title").textContent === "Another"`);
      assert.equal(await page.js(`document.querySelector("[name=more-tokens]").value`), "20");
      await page.click("Raise it and go on");
      // 125 are enough for one more step, and then it asks again.
      await page.see("Its budget is used up: 210 of 125 tokens.");
      await page.type("[name=more-tokens]", "500");
      await page.click("Raise it and go on");
      await page.see("All done.");
      await page.until("nothing to wait for", `document.getElementById("pinned").hidden && document.getElementById("waiting").hidden`);
      page.close();
    }),

    t.test("the command that a task waits for, with its output, and what was judged", async () => {
      const script = "echo first-line; # a long one, so that its name can't be all of it, with an END-OF-IT\nwhile ! test -e go; do sleep 0.05; done";
      const s = await site((b, all, n) => [use("shell", { script: "touch nothing-here" }), use("shell", { script: `echo KEY=$KEY; ${script}` })][n] ?? anthropic({ text: "**Bold** end" }), { rules: [] }, (b) => (JSON.stringify(b).includes("touch nothing-here") ? verdict("deny", "it <b>removes</b>") : verdict("allow", "it only waits")));
      await s.post("/api/secrets", { project: "p", name: "KEY", value: "hunter2-secret" });
      const { page } = s, id = await s.task("# Look\nat *this* <i>x</i>\nand that");
      await page.visit(`task/${id}`);
      await page.see("The task waits for a command");
      await page.until("its output", `document.querySelector("#command .output")?.innerText.includes("KEY=***\\nfirst-line")`);
      await page.until("the time", `/running for [2-9] s/.test(document.querySelector("#command .time").textContent)`);
      assert.ok(await page.js(`document.querySelector("#command > pre").textContent.includes("END-OF-IT")`));
      // One's own words are markdown, with lines as they were written.
      assert.deepEqual(await page.js(`[document.querySelector("#log .user h1").textContent, document.querySelector("#log .user em").textContent, document.querySelector("#log .user i"), document.querySelectorAll("#log .user br").length]`), ["Look", "this", null, 1]);
      assert.equal(await page.js(`document.querySelector("#judged summary").textContent`), "2 calls judged: 1 refused");
      await page.js(`document.querySelector("#judged").open = true`);
      await page.see("Refused shell · it <b>removes</b>");
      await shot(page, "command");
      await page.click("Jobs");
      await page.until("the command in the list", `document.querySelector("#jobs-body details pre")?.textContent.includes("END-OF-IT")`);
      // Several messages that wait are taken back at once.
      for (const text of ["one", "two"]) await s.post(`/api/chats/${id}/messages`, { text });
      await page.sure("Take all of them back");
      await wait("them to go", async () => (await s.get(`/api/chats/${id}/events/0`)).task.messages.length === 0);
      await page.click("Transcript");
      await page.until("the command again", `[...document.querySelectorAll("#command button")].some((b) => b.textContent === "Move to background")`);
      await page.js(`[...document.querySelectorAll("#command button")].find((b) => b.textContent === "Move to background").click()`);
      await page.until("it to go", `document.getElementById("command").hidden`);
      await s.reach(id, "done");
      writeFileSync(path.join(s.workspace, "go"), "");
      page.close();
    }),

    t.test("rules are put in order, and a new one comes first", async () => {
      const rules = ["a", "b"].map((command) => ({ action: "allow", tool: "shell", command, target: "" })), s = await site(undefined, { rules }), { page } = s;
      await page.visit("project/p/policy");
      const order = () => page.js(`[...document.querySelectorAll(".rule [name=command]")].map((i) => i.value).join()`), press = (n, label) => page.js(`{ const b = document.querySelectorAll('[aria-label="${label}"]')[${n}]; b.focus(); b.click(); }`);
      await page.until("the rules", `document.querySelectorAll(".rule").length === 2`);
      await press(1, "Move this rule up");
      assert.equal(await order(), "b,a");
      assert.equal(await page.js(`document.activeElement.getAttribute("aria-label")`), "Move this rule up");
      await press(0, "Move this rule up");
      await press(1, "Move this rule down");
      assert.equal(await order(), "b,a");
      await press(0, "Move this rule down");
      await page.click("Add a rule");
      await page.js(`document.querySelector(".rule [name=command]").value = "new"`);
      assert.equal(await order(), "new,a,b");
      await shot(page, "rules");
      await page.click("Save");
      await page.see("Saved.");
      assert.deepEqual((await s.get("/api/projects"))[0].rules.map((r) => r.command), ["new", "a", "b"]);
      page.close();
    }),

    t.test("a template fills the form, which can be changed, and shows its prompt", async () => {
      const s = await site(undefined, { locking: { known: [{ name: "deploy", about: "" }] } }), { page } = s;
      mkdirSync(path.join(s.workspace, ".agents/skills/tidy/docs"), { recursive: true });
      writeFileSync(path.join(s.workspace, ".agents/skills/tidy/SKILL.md"), "---\nname: tidy\ndescription: Tidies\n---\nTidy up.");
      writeFileSync(path.join(s.workspace, ".agents/skills/tidy/docs/how.txt"), "x");
      const text = "---\ndescription: Fixes\ntitle: Fix {{job}}\nskills: [tidy]\nlocks: [deploy]\nkind: explore\nprofile: openai\nbudget: { tokens: 700 }\nfields: [{name: job, required: true}, {name: how, default: well}, {name: now, type: checkbox}]\n---\nFix {{job}} {{how}}, {{now}}; {{other}}.";
      assert.equal((await s.post("/api/templates/save", { id: 0, project: "p", name: "fix", text })).status, 200);
      assert.equal((await s.post("/api/templates/save", { id: 0, project: "p", name: "plain", text: "---\ndescription: Plain\n---\nJust do it." })).status, 200);
      await page.visit("project/p/new");
      const pick = async (name) => { await page.until(name, `[...document.querySelectorAll("#page [name=template] option")].some((o) => o.textContent.startsWith("${name}"))`); await page.js(`{ const e = document.querySelector("#page [name=template]"); e.value = [...e.options].find((o) => o.textContent.startsWith("${name}")).value; e.onchange(); }`); };
      const now = () => page.js(`((f) => ({ kind: f.kind.value, profile: f.profile.value, locks: f.locks.value, tokens: f.tokens.value, title: f.title.placeholder, skills: [...document.querySelectorAll(".chips button[aria-label]")].map((b) => b.textContent) }))(document.querySelector("#page form").elements)`);
      await page.until("the form", `!!document.querySelector("#page form")`);
      const before = await now();
      await pick("fix");
      await page.type("[data-field=job]", "<b>ci</b>");
      await page.until("the prompt", `document.querySelector("#page form details pre").textContent === "Fix <b>ci</b> well, no; {{other}}."`);
      assert.deepEqual(await now(), { kind: "explore", profile: "openai", locks: "deploy", tokens: "700", title: "Empty: Fix <b>ci</b>", skills: ["tidy ×"] });
      await shot(page, "template");
      await pick("plain");
      assert.deepEqual(await now(), before);
      await pick("fix");
      await page.type("[data-field=job]", "ci");
      // What is taken out of the form doesn't come back by the template.
      await page.js(`document.querySelector(".chips button[aria-label]").click()`);
      await page.js(`{ const f = document.querySelector("#page form").elements; f.profile.value = ""; f.kind.value = "-"; f.locks.value = ""; }`);
      await page.click("Start");
      await page.until("its page", `location.hash.startsWith("#/task/")`);
      const [t] = (await s.get("/api/chats")).filter((x) => x.title === "Fix ci"), { task, events } = await s.get(`/api/chats/${t.id}/events/0`);
      assert.deepEqual([t.kind, t.profile, task.budget.tokens], ["", "", 700]);
      await s.reach(t.id, "done");
      const said = (await s.get(`/api/chats/${t.id}/events/0`)).events.filter((e) => e.kind === "user").map((e) => e.text);
      assert.deepEqual(said, ["Fix ci well, no; {{other}}."]);

      // What the agent knows here can be read.
      mkdirSync(path.join(s.workspace, ".agents/rules"), { recursive: true });
      writeFileSync(path.join(s.workspace, ".agents/rules/tone.md"), "Be <b>brief</b>.");
      await page.visit("project/p/skills");
      await page.see("Read tone");
      await page.js(`document.querySelectorAll("#page details").forEach((d) => { d.open = true; })`);
      await page.see("Be <b>brief</b>.");
      await page.see("docs/how.txt");
      assert.equal((await s.post("/api/memory/write", { project: "p", file: "topics/build.md", about: "How to build", text: "make" })).status, 200);
      await page.visit("project/p/memory");
      await page.see("How to build");
      await page.see("memory/projects/p");
      await page.js(`document.querySelector('[aria-label="Open topics/build.md"]').click()`);
      await page.until("its line", `document.querySelector("#edit-dialog [name=about]")?.value === "How to build"`);
      await page.type("#edit-dialog [name=about]", "How to build it");
      await page.click("Save");
      await page.see("How to build it");
      await shot(page, "memory");
      page.close();
    }),

    t.test("a task as a chat and as reagent showed it", async () => {
      const s = await site((b, all, n) => (n === 0 ? use("shell", { script: "seq 60; echo LAST-LINE" }) : anthropic({ text: Array(80).fill("line").join("\n\n") }))), { page } = s;
      const id = await s.task("count");
      await s.reach(id, "done");
      const open = () => page.js(`[...document.querySelectorAll("#log .call")].map((d) => d.open)`), order = () => page.js(`!!(document.getElementById("compose").compareDocumentPosition(document.getElementById("log")) & Node.DOCUMENT_POSITION_FOLLOWING)`);
      const box = () => page.js(`(({ top, bottom }) => [top, innerHeight - bottom])(document.getElementById("compose").getBoundingClientRect())`), width = () => page.js(`document.getElementById("log").offsetWidth`);
      const pressed = () => page.js(`document.getElementById("to-bottom").getAttribute("aria-pressed")`);
      const choose = (as) => page.js(`{ const v = document.getElementById("view-as"); v.value = "${as}"; v.dispatchEvent(new Event("change")); }`);
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
      await page.visit(`task/${id}`);
      // It opens at its end, with the box there.
      await page.until("the end", `document.documentElement.scrollHeight > innerHeight + 1000 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2`);
      assert.deepEqual([await open(), await order(), await pressed()], [[false, false], false, "true"]);
      assert.ok(Math.abs((await box())[1]) < 1);
      const narrow = await width();
      await shot(page, "as-chat");
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
      // Also from the top, where one can type while reading.
      await page.js(`document.getElementById("to-top").click()`);
      await page.until("the top", `scrollY === 0`);
      assert.equal(await pressed(), "false");
      assert.ok(Math.abs((await box())[1]) < 1);

      await page.type("#text", "half a thought");
      await choose("reagent");
      assert.deepEqual([await open(), await order(), await page.js(`document.getElementById("text").value`)], [[true, true], true, "half a thought"]);
      assert.ok(await width() > 1500 && narrow < 1080);
      await page.see("LAST-LINE");
      // However long the report is.
      assert.ok((await page.js(`document.getElementById("compose").offsetTop`)) < 400);
      await shot(page, "as-reagent");
      // The browser keeps the choice, and what comes later is unfolded as well.
      await page.js(`location.reload()`);
      await page.until("the calls", `document.querySelector(".as-reagent") && document.querySelectorAll("#log .call[open]").length === 2`);
      assert.equal(await pressed(), "false");
      await page.js(`document.getElementById("to-bottom").click()`);
      await page.js(`document.getElementById("to-bottom").click()`);
      assert.equal(await pressed(), "true");
      await choose("chat");
      assert.deepEqual(await open(), [false, false]);
      page.close();
    }),

    t.test("following the end of the page, until one goes up; and how many tasks there are beside the limit", async () => {
      const s = await site((b, all, n) => (all.includes("LONG") ? anthropic({ text: Array(200).fill("line").join("\n\n") }) : n === 0 ? use("shell", { script: "while ! test -e go; do sleep 0.05; done" }) : anthropic({ text: "ok" }))), { page } = s;
      const id = await s.task("LONG");
      await s.reach(id, "done");
      await page.visit(`task/${id}`);
      await page.until("a long page", `document.documentElement.scrollHeight > innerHeight + 2000`);
      const pressed = () => page.js(`document.getElementById("to-bottom").getAttribute("aria-pressed")`), frames = () => page.js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))`);
      await page.js(`document.getElementById("to-bottom").click()`);
      await frames();
      // Growing and shrinking is no going up.
      await page.js(`{ const d = document.createElement("div"); d.id = "more"; d.style.height = "900px"; document.getElementById("page").append(d); }`);
      await page.until("the end again", `scrollY + innerHeight >= document.documentElement.scrollHeight - 2`);
      await page.js(`document.getElementById("more").remove()`);
      await frames(); await frames();
      assert.equal(await pressed(), "true");
      // As by the scrollbar, which makes no other event.
      await page.js(`scrollBy(0, -300)`);
      await page.until("it to stop", `document.getElementById("to-bottom").getAttribute("aria-pressed") === "false"`);

      const busy = await s.task("wait");
      await s.reach(busy, "running");
      await page.visit("settings/tasks");
      await page.see("Now 1 at work, 0 in the queue");
      writeFileSync(path.join(s.workspace, "go"), "");
      await page.see("Now 0 at work, 0 in the queue");
      assert.ok(await page.js(`[...document.querySelector("#page select").options].some((o) => /^\\S+ \\(.+\\)$/.test(o.textContent))`));
      page.close();
    }),
  ]);
});
