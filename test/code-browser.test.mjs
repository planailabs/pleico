// A script's calls on the page: below the script, with one question about several.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic, fakeProvider, start, startService } from "./helpers.mjs";
import { answers, use, wait } from "./services-setup.mjs";
import { open, shot, skip } from "./cdp.mjs";

test("a script's calls on the page", { skip }, async () => {
  const p = await fakeProvider((b) => (answers(b) ? anthropic({ text: "END" }) : use("code_run", { code: 'const r = await Promise.all(["<b>a</b>", "b"].map((x) => shell({ script: `echo "${x}"` })));\nreturn r.map((x) => x.output)', why: "Say two things" })));
  const s = await start({ ANTHROPIC_BASE_URL: p.url, ...(await startService()) });
  assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, devshell: "off", default_action: "ask" })).status, 200);
  const { id } = await s.post("/api/chats", { project: "p", prompt: "Do it" });
  await wait("the question", async () => (await s.get(`/api/chats/${id}/events/0`)).task.state === "waiting");
  const page = await open(s.base);
  await page.visit(`task/${id}`);
  await page.see("Allow several calls?");
  await page.see("A script wants to make 2 calls at once.");
  assert.equal(await page.js(`[...document.querySelectorAll(".ask button")].map((b) => b.textContent).join()`), "Allow,Deny");
  assert.match(await page.js(`document.querySelector(".ask pre").textContent`), /1\. shell: .*<b>a<\/b>.*\n2\. shell: /);
  await shot(page, "code-ask");
  await page.click("Allow");
  await page.see("END");
  assert.deepEqual(JSON.parse(await page.js(`JSON.stringify([...document.querySelectorAll(".coded > summary")].map((x) => x.textContent))`)), ['shell script: echo "<b>a</b>"', 'shell script: echo "b"', "Result: shell", "Result: shell"]);
  assert.ok(await page.js(`document.querySelector(".coded").getBoundingClientRect().left > document.querySelector(".call:not(.coded)").getBoundingClientRect().left + 10`));
  await shot(page, "code");
});
