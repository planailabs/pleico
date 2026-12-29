// The page for services, locks and the sweeper, in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { anthropic } from "./helpers.mjs";
import { skip, open } from "./cdp.mjs";
import { age, answers, setup, told, use, wait } from "./services-setup.mjs";

test("the page for services, locks and the sweeper", { skip }, async () => {
  const s = await setup((body) => {
    const all = told(body), n = answers(body);
    if (all.includes("# The old tasks")) {
      const id = (title) => new RegExp(`- (c\\S+) "${title}"`).exec(all)[1];
      return [use("sweep_close", { task: id("STALE"), why: "It is <b>over</b>." }), use("sweep_propose", { items: [{ task: id("OLD"), action: "resume", message: "go on", why: "still of use" }, { task: id("DUSTY"), action: "close", why: "maybe over" }] })][n] ?? anthropic({ text: "swept" });
    }
    if (all.includes("HOLDER")) return n === 0 ? use("lock_acquire", { name: "deploy" }) : n === 1 ? use("shell", { script: "while ! test -e go; do sleep 0.05; done" }) : anthropic({ text: "end" });
    return anthropic({ text: "fine" });
  });
  mkdirSync(s.file(".agents/services/repo"), { recursive: true });
  writeFileSync(s.file(".agents/services/repo/SERVICE.md"), "Just notes, <b>bold</b>.");
  writeFileSync(s.file(".agents/services/repo/run"), "echo SCRIPT-TO-READ > ran; sleep 60\n");
  const old = await s.task("OLD");
  await s.ends(old);
  await s.post(`/api/chats/${old}/stop`);
  age(s, old);
  const [stale, dusty] = await Promise.all(["STALE", "DUSTY"].map(async (name) => { const id = await s.task(name); await s.ends(id); await s.post(`/api/chats/${id}/stop`); age(s, id); return id; }));
  await s.reach("repo", "approval");
  await s.task("HOLDER");
  const page = await open(s.base);
  const press = async (label) => { const b = `[...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)} && b.checkVisibility())`; await page.until(`the button ${label}`, `!!${b}`); await page.js(`${b}.click()`); };
  await page.until("the count", `document.getElementById("waiting").textContent === "1"`);
  await page.see("Let repo run?");
  await page.see("echo SCRIPT-TO-READ > ran");
  await page.see("Just notes, <b>bold</b>.");
  assert.ok(!existsSync(s.file("ran")));
  await press("Allow this script repo in p");
  await wait("it to run", () => s.read("ran"));
  await page.visit("project/p/services");
  await press("Stop repo in p");
  await press("Start repo in p");

  await page.click("New service");
  await page.type("#edit-fields [name=name]", "Bad Name");
  await page.type("#edit-fields [name=script]", "echo hello-out; sleep 60");
  await page.click("Save");
  await page.see("a service's name may have lowercase letters");
  await page.type("#edit-fields [name=name]", "mine");
  await page.click("Save");
  await press("Output mine in p");
  await page.see("hello-out");
  await press("Move to the repository mine in p");
  await press("Move to pleico mine in p");
  await wait("it to come back", () => !existsSync(s.file(".agents/services/mine")));

  await page.visit("project/p/locks");
  await page.see("deploy in p");
  await page.sure("Release the lock deploy in p");
  await page.see("Nobody holds one.");
  await page.click("Settings of the locks");
  await page.type("#edit-fields [name=known]", "deploy: the site: live\nglobal:staging");
  await page.type("#edit-fields [name=merge_locks]", "two words");
  await page.click("Save");
  await page.see("is not a lock");
  await page.type("#edit-fields [name=merge_locks]", "deploy");
  await page.js(`document.querySelector('#edit-fields [name="on_busy.person"]').value = "fail"`);
  await page.click("Save");
  await page.see("the site: live");
  await page.see("staging, for all projects");
  const { locking } = (await s.get("/api/projects"))[0];
  assert.deepEqual([locking.known, locking.merge_locks, locking.on_busy.person], [[{ name: "deploy", about: "the site: live" }, { name: "global:staging", about: "" }], ["deploy"], "fail"]);
  // They are offered to a new task.
  await page.visit("project/p/new");
  await page.click("deploy");
  await page.until("the lock to be asked for", `document.querySelector("#page [name=locks]").value === "deploy" && document.querySelector("#page [name=on_busy]").checkVisibility()`);
  await page.click("global:staging");
  await page.click("deploy");
  await page.type("#page [name=prompt]", "WITH-LOCK");
  await page.js(`document.querySelector("#page [name=on_busy]").value = "skip"`);
  await page.click("Start");
  await page.see("fine");
  writeFileSync(s.file("go"), "");

  await page.visit("settings/sweeper");
  await page.click("Sweep now");
  await page.see(`Resume "OLD"?`);
  await page.type("#page .ask textarea", "go on, but gently");
  await page.see("It is <b>over</b>.");
  const ticks = `JSON.stringify([...document.querySelectorAll("#page .ask input[type=checkbox]")].map((t) => t.checked))`;
  assert.equal(await page.js(ticks), "[true,false]");
  await page.js(`document.activeElement.blur()`);
  await page.click("Do the ticked ones");
  await wait("the message", async () => (await s.get(`/api/chats/${old}/events/0`)).events.some((e) => e.kind === "user" && e.text === "go on, but gently" && !e.by));
  await page.until("only the other to be left", `${ticks} === "[false]"`);
  assert.equal((await s.state(dusty)).state, "paused");
  await press(`Reject Close "DUSTY"`);
  assert.equal((await s.state(stale)).state, "stopped");
  await press(`Bring back "STALE"`);
  await wait("it to come back", async () => (await s.state(stale)).state === "paused");
  await page.until("it to leave the list", `!document.body.innerText.includes("Closed by the last sweep")`);
  await page.click("Settings of the sweeper");
  await page.js(`document.querySelector("#edit-fields [name=close]").value = "no"`);
  await page.js(`document.querySelector("#edit-fields [name=enabled]").value = "yes"`);
  await page.click("Save");
  await page.see("Next: ");
  await page.see("It proposes what to do with them.");
  assert.equal((await s.get("/api/sweeper")).settings.close, false);
  await page.until("the count to go", `document.getElementById("waiting").hidden`);
  page.close();
});
