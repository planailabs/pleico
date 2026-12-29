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
    if (all.includes("# The old tasks")) return n ? anthropic({ text: "swept" }) : use("sweep_propose", { items: [{ task: /- (c\S+) /.exec(all.split("# The old tasks")[1])[1], action: "resume", message: "go on", why: "still of use" }] });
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

  await page.visit("project/p/locks");
  await page.see("deploy in p");
  await press("Release the lock deploy in p");
  await page.see("Nobody holds one.");
  writeFileSync(s.file("go"), "");

  await page.visit("settings/sweeper");
  await page.click("Sweep now");
  await page.see(`Resume "OLD"?`);
  await page.type("#page .ask textarea", "go on, but gently");
  await press(`Do it Resume "OLD"`);
  await wait("the message", async () => (await s.get(`/api/chats/${old}/events/0`)).events.some((e) => e.kind === "user" && e.text === "go on, but gently" && !e.by));
  await page.click("Settings of the sweeper");
  await page.js(`document.querySelector("#edit-fields [name=enabled]").value = "yes"`);
  await page.click("Save");
  await page.see("Next: ");
  await page.until("the count to go", `document.getElementById("waiting").hidden`);
  page.close();
});
