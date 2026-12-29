// Cron entries, triggers and git sync in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fakeProvider, anthropic, start } from "./helpers.mjs";
import { open, shot, skip } from "./cdp.mjs";

test("the pages of automation", { concurrency: true, skip }, async (t) => {
  async function site() {
    const p = await fakeProvider(() => anthropic({ text: "ok" }));
    const s = await start({ ANTHROPIC_BASE_URL: p.url });
    await s.post("/api/projects", { id: "site", name: "My site", folder: s.workspace, locking: { known: [{ name: "deploy", about: "the live site" }] } });
    return s;
  }
  const field = (name) => `#edit-dialog [name="${name}"]`;
  const label = async (page, text) => { const b = `document.querySelector('[aria-label="${text}"]')`; await page.until(`the button "${text}"`, `!!${b}`); await page.js(`${b}.click()`); };
  const choose = (page, name, value) => page.js(`document.querySelector('${field(name)}').value = ${JSON.stringify(value)}`);

  await Promise.all([
    t.test("a cron entry: refused, made, run, switched off, removed", async () => {
      const s = await site();
      const page = await open(s.base);
      await page.visit("project/site/cron");
      await page.click("New cron entry");
      await page.type(field("title"), "Morning round");
      await page.type(field("prompt"), "Look at the open issues");
      await page.type(field("expr"), "often");
      await page.type(field("tz"), "UTC");
      await page.click("Save");
      await page.see("not a cron expression");
      await page.type(field("expr"), "30 6 * * *");
      await page.click("Save");
      await page.see("30 6 * * * (UTC) · next");
      await label(page, "Run now Morning round");
      await page.see("last task");
      await label(page, "Switch off Morning round");
      await page.see("switched off");
      await page.js(`[...document.querySelectorAll("#page a")].find((a) => a.textContent === "last task").click()`);
      await page.see("Look at the open issues");
      await page.visit("project/site/cron");
      await page.sure("Remove Morning round");
      await page.until("it to go", `!document.querySelector('[aria-label="Remove Morning round"]')`);
      page.close();
    }),

    t.test("a trigger from the repository is shown and allowed; one's own; a webhook's secret", async () => {
      const s = await site();
      const dir = path.join(s.workspace, ".agents/triggers/watch");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "TRIGGER.md"), "---\nevery: 1h\ntitle: Watched\n---\nTHE PROMPT");
      writeFileSync(path.join(dir, "run"), "echo '<b>markup</b>'; touch ran");
      const page = await open(s.base);
      // It waits in the inbox, and is counted on every page.
      await page.until("the count", `document.getElementById("waiting").textContent === "1"`);
      await page.see("echo '<b>markup</b>'; touch ran");
      await page.see("THE PROMPT");
      assert.equal(existsSync(path.join(s.workspace, "ran")), false);
      await page.click("Allow exactly this");
      await page.see("Nothing waits for you.");
      await page.visit("project/site/triggers");
      await page.see("next");
      for (let i = 0; i < 100 && !existsSync(path.join(s.workspace, "ran")); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(path.join(s.workspace, "ran")));
      await label(page, "Runs watch");
      await page.see("<b>markup</b>");
      // It is in the repository, and what is changed here is written there.
      await label(page, "Edit watch");
      await page.see("saving writes .agents/triggers/watch");
      await page.type(field("title"), "Watched closely");
      await page.click("Save");
      await page.until("the end of the form", `!document.querySelector("dialog[open]")`);
      assert.match(readFileSync(path.join(dir, "TRIGGER.md"), "utf8"), /title: "Watched closely"/);
      await page.see("<b>markup</b>");
      // What happens is shown by itself, and whoever has the keyboard on something keeps it.
      await page.js(`document.querySelector('[aria-label="Edit watch"]').focus()`);
      writeFileSync(path.join(dir, "run"), "echo another");
      await page.see("Allow watch to run?");
      assert.equal(await page.js(`document.activeElement.getAttribute("aria-label")`), "Edit watch");
      await shot(page, "triggers");
      await page.sure("Remove watch");
      await page.until("it to go", `!document.querySelector('[aria-label="Edit watch"]')`);
      assert.equal(existsSync(dir), false);
      await page.click("New trigger");
      await page.type(field("name"), "ci");
      await page.type(field("title"), "Build {{key}}");
      await page.type(field("prompt"), "Look at it");
      await choose(page, "mode", "webhook");
      await page.click("Save");
      await page.see("so it has no times");
      await page.js(`document.querySelector('${field("every")}').value = ""`);
      await page.click("Save");
      await label(page, "Address and secret ci");
      await page.see(`${s.base}/hook/site/ci`);
      const secret = (await s.post("/api/triggers/action", { project: "site", name: "ci", action: "secret" })).secret;
      await page.see(secret);
      await page.sure("New secret");
      await page.until("another secret", `!document.body.innerText.includes("${secret}")`);
      await page.type(".secret input", "sender-has-it");
      await page.click("Use this");
      await page.see("/hook/site/ci\nsender-has-it");
      // Between pleico and the repository, there and back.
      await label(page, "Move to the repository ci");
      await label(page, "Move to pleico ci");
      await label(page, "Move to the repository ci");
      await page.see("webhook · from the repository");
      assert.ok(existsSync(path.join(s.workspace, ".agents/triggers/ci/TRIGGER.md")));
      // One that watches, with a lock for its tasks.
      await page.click("New trigger");
      await page.see("Known here: deploy (the live site)");
      await page.type(field("name"), "feed");
      await page.type(field("title"), "News");
      await page.type(field("prompt"), "Look at it");
      await page.type(field("script"), "echo listening; sleep 60");
      await page.type(field("locks"), "deploy");
      await choose(page, "mode", "watch");
      await choose(page, "on_busy", "wait");
      await page.click("Save");
      await page.see("watches all the time · on");
      await label(page, "Runs feed");
      await page.see("listening");
      const { def } = (await s.get("/api/automation"))[0].triggers.find((t) => t.name === "feed");
      assert.deepEqual([def.mode, def.locks, def.on_busy], ["watch", ["deploy"], "wait"]);
      await label(page, "Edit feed");
      await page.until("its lock", `document.querySelector('${field("locks")}').value === "deploy"`);
      page.close();
    }),

    t.test("git sync, switched on", async () => {
      const s = await site();
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main", ...args], { cwd: s.workspace, stdio: "ignore" });
      git("init");
      git("commit", "--allow-empty", "-m", "one");
      const page = await open(s.base);
      await page.visit("project/site/sync");
      await page.see("main · not synced");
      await label(page, "Edit Folder");
      await choose(page, "enabled", "yes");
      await page.click("Save");
      await page.see("every 15m, rebase");
      // The page is drawn anew after each action, so ask until the round is over.
      for (let i = 0; i < 100 && (await s.get("/api/automation"))[0].syncs[0].settings.status !== "error"; i++) await new Promise((r) => setTimeout(r, 50));
      await label(page, "Runs Folder");
      await page.see("there is no remote called origin");
      // What the repository says goes first, and is told apart, also in the form.
      mkdirSync(path.join(s.workspace, ".agents"));
      writeFileSync(path.join(s.workspace, ".agents/sync.md"), "---\nstrategy: merge\nevery: 2h\n---\nAsk Ann.");
      await page.see("It sets every to 2h, the strategy to merge, more notes for the task");
      await page.see("every 2h, merge");
      await label(page, "Edit Folder");
      await page.see(".agents/sync.md goes first and sets this to: merge");
      assert.equal(await page.js(`document.querySelector('${field("strategy")}').value`), "rebase");
      await shot(page, "sync");
      page.close();
    }),
  ]);
});
