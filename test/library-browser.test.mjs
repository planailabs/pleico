// The Library, starting from a template, and the designer's proposal, in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fakeProvider, anthropic, start } from "./helpers.mjs";
import { skip, open } from "./cdp.mjs";

test("the library", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("a template is written, found broken, fixed, started from, and removed", async () => {
      const p = await fakeProvider(() => anthropic({ text: "Understood." }));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.post("/api/projects", { id: "site", name: "My site", folder: s.workspace });
      const page = await open(s.base);
      const label = async (text) => { const b = `document.querySelector('[aria-label="${text}"]')`; await page.until(text, `!!${b} && ${b}.checkVisibility()`); await page.js(`${b}.click()`); };
      await page.visit("settings/templates");
      await page.click("New template");
      await page.type("#edit-dialog [name=name]", "greet");
      await page.type("#edit-dialog [name=text]", "---\nfields: [{name: who, type: radio}]\n---\nx");
      await page.js(`document.querySelector("#edit-dialog [name=project]").value = "site"`);
      await page.click("Save");
      await page.see("unknown type radio");
      await page.type("#edit-dialog [name=text]", "---\ndescription: Greets\nfields: [{name: who, label: Who, required: true}, {name: how, type: select, options: [loud, soft]}, {name: now, type: checkbox, default: yes}]\n---\nGreet {{who}}, {{how}}, {{now}}.");
      await page.click("Save");
      await page.until("it to be kept", `!document.getElementById("edit-dialog").open`);
      await page.visit("project/site/templates");
      await page.see("only for site");
      await label("Start template greet");
      // It is for the project, so that one is chosen.
      await page.until("the form", `document.querySelector("[data-field=who]")?.checkVisibility() && document.querySelector("#page [name=project]")?.value === "site" && document.querySelector("[name=prompt]")?.checkVisibility() === false`);
      await page.click("Start");
      assert.ok((await page.js("location.hash")).startsWith("#/quick"));
      await page.type("[data-field=who]", "<b>Ann</b>");
      await page.click("Start");
      await page.see("Greet <b>Ann</b>, , yes.");
      await page.see("Understood.");
      assert.equal((await s.get("/api/chats"))[0].project, "site");
      // The next new task starts from nothing again.
      await page.click("Quick prompt");
      await page.until("the prompt", `document.querySelector("[name=prompt]")?.checkVisibility() && !document.querySelector("[data-field]")`);
      await page.visit("project/site/templates");
      await page.sure("Remove template greet");
      await page.see("None yet. Keep one here");
      page.close();
    }),

    t.test("a plugin is added and a rule switched off; the docs can be read", async () => {
      const s = await start({});
      const repo = path.join(s.root, "tools");
      mkdirSync(path.join(repo, "rules"), { recursive: true });
      writeFileSync(path.join(repo, "rules/tone.md"), "Be brief.");
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "first"]]) execFileSync("git", args, { cwd: repo });
      const page = await open(s.base);
      await page.click("Settings");
      await page.click("Add a plugin");
      await page.type("#edit-dialog [name=url]", "tools");
      await page.click("Add");
      await page.see("a plugin needs the URL of a git repository");
      await page.type("#edit-dialog [name=url]", repo);
      await page.click("Add");
      await page.see("Rule tone");
      await page.see("first");
      await page.js(`document.querySelector("#page .check input").click()`);
      await page.until("the rule to be off", `fetch("/api/plugins").then((r) => r.json()).then((p) => p[0].rules_off[0] === "tone")`);
      await page.click("Update all");
      await page.see("Nothing new");
      await page.sure("Remove plugin tools");
      await page.until("it to go", `!document.querySelector('[aria-label="Remove plugin tools"]')`);
      await page.click("Docs");
      await page.click("pleico-worktrees");
      await page.see("worktree_start makes a worktree");
      assert.ok(await page.js(`document.querySelectorAll("article code, article li").length > 3`));
      page.close();
    }),

    t.test("the ticked parts of a design are created, as the user changed them", async () => {
      const items = [{ type: "trigger", name: "ci", title: "CI", every: "5m", prompt: "Fix.", script: "echo hi" }, { type: "skill", name: "look-well", description: "Look", text: "Well." }, { type: "task", title: "Daily look", prompt: "Look.", why: "<b>daily</b>" }, { type: "task", title: "Not this", prompt: "No." }];
      const p = await fakeProvider(() => anthropic({ text: "```json\n" + JSON.stringify({ note: "I assumed **much**.", items }) + "\n```" }));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.post("/api/projects", { id: "p", folder: s.workspace });
      const { id } = await s.post("/api/design", { goal: "watch", project: "p" });
      const page = await open(s.base);
      await page.visit(`task/${id}`);
      await page.click("Proposal");
      const press = async (label) => { const b = `document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})`; await page.until(label, `!!${b} && !${b}.disabled`); await page.js(`${b}.click()`); };
      await page.see("I assumed much.");
      await page.see("Why: <b>daily</b>");
      await page.see("echo hi");
      await press("Change ci");
      await page.type("#edit-dialog [name=script]", "echo changed");
      await page.click("Keep the changes");
      await page.see("echo changed");
      await press("Make it a cron entry Daily look");
      await page.type("#edit-dialog [name=expr]", "never");
      await page.click("Keep the changes");
      await page.see("expr: never");
      await press("Create Not this");
      await page.click("Create the ticked ones");
      await page.see("2 created, 1 not.");
      const [{ triggers: [t1], crons }] = await s.get("/api/automation");
      assert.deepEqual([t1.name, t1.def.script, t1.waits, crons.length], ["ci", "echo changed", false, 0]);
      // And back to a task, which is a cron entry again after another change of mind.
      await press("Make it a single task Daily look");
      await press("Make it a cron entry Daily look");
      await page.click("Keep the changes");
      await page.see("expr: 0 7 * * 1-5");
      await page.click("Create the ticked ones");
      await page.see("1 created.");
      assert.equal((await s.get("/api/automation"))[0].crons[0].def.prompt, "Look.");
      // The server knows what was created.
      await page.goto(`${s.base}/#/proposal/${id}`);
      await page.js("location.reload()");
      await page.see("Created: skill look-well");
      await page.until("only the last to be left", `document.querySelectorAll("#page .card").length === 4 && document.querySelectorAll("#page .card input").length === 1`);
      page.close();
    }),

    t.test("a goal is designed, and the proposal started and kept", async () => {
      const p = await fakeProvider((body) => (body.system[0].text.includes("You are the designer") ? [anthropic({ tool: { name: "ask", input: { question: "Which one?", options: ["The page's"] } } }), anthropic({ text: "Here: ```json\n{\"prompt\": \n```" })][body.messages.filter((m) => m.role === "assistant").length] ?? anthropic({ text: "```json\n" + JSON.stringify({ title: "Fix: the \"footer\"", prompt: "Make it blue." }) + "\n```" }) : anthropic({ text: "Working on it." })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(s.base);
      await page.click("Quick prompt");
      await page.type("[name=workspace]", s.workspace);
      await page.click("Design a prompt");
      await page.type("#edit-dialog [name=goal]", "a better footer");
      await page.js(`document.querySelector("#edit-dialog button.main").click()`);
      // It asks first, and its first answer has nothing in it that can be read.
      await page.see("Which one?");
      await page.click("Propose now");
      await page.see("no proposal that can be read");
      await page.click("Ask it to write it again");
      await page.click("Proposal");
      await page.click("Change");
      await page.click("Keep as a template");
      await page.until("it to close", `!document.getElementById("edit-dialog").open`);
      await page.click("Change");
      await page.type("#edit-dialog [name=prompt]", "Make it green.");
      await page.click("Keep the changes");
      await page.click("Create the ticked ones");
      await page.see("Make it green.");
      await page.see("Working on it.");
      const kept = await page.js(`fetch("/api/templates", { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify({ id: "" }) }).then((r) => r.json())`);
      assert.deepEqual(kept.map((t) => [t.name, t.title, t.prompt, t.problem]), [["fix-the-footer", "Fix: the \"footer\"", "Make it blue.", ""]]);
      page.close();
    }),
  ]);
});
