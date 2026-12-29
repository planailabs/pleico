// Critics on the page: who they are, asking for one, and what became of the findings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { anthropic, fakeProvider, isReview, start, verdict } from "./helpers.mjs";
import { answers, use, wait } from "./services-setup.mjs";
import { open, skip } from "./cdp.mjs";

test("critics on the page", { skip }, async () => {
  const p = await fakeProvider((b) => {
    if (isReview(b)) return verdict("allow");
    if (b.system.some((x) => x.text.includes("You are a critic."))) return anthropic({ text: '```json\n{"findings":[{"severity":"serious","title":"It <b>breaks</b>","where":"a:1","why":"Because"},{"severity":"minor","title":"Small"}]}\n```' });
    const n = answers(b);
    return n === 1 ? use("critic_ask", {}) : n === 2 ? use("critic_answer", { finding: 1, how: "rejected", why: "It is meant so" }) : anthropic({ text: `ok ${n}` });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.configure((c) => { c.profiles.push({ ...c.profiles.find((x) => x.name === "anthropic"), name: "second", model: "claude-sonnet-5-6" }); });
  const page = await open(s.base);
  await page.visit("settings/models");
  await page.type("[name=critics]", "second");
  await page.js(`document.querySelector("[name=critics]").closest("form").requestSubmit()`);
  await wait("the setting", async () => (await s.get("/api/config")).config.critics[0] === "second");
  const { id } = await s.post("/api/chats", { workspace: s.workspace, prompt: "Do it" });
  await wait("the first turn", async () => (await s.get(`/api/chats/${id}/events/0`)).task.state === "done");
  await page.visit(`task/${id}/critics`);
  await page.see("No critic has found anything yet.");
  await page.click("Ask a critic");
  await page.see("It <b>breaks</b>");
  await page.see("Rejected: It is meant so");
  await page.see("Not answered yet");
  if (process.env.SHOTS) writeFileSync(`${process.env.SHOTS}/critics.png`, Buffer.from((await page.send("Page.captureScreenshot", { captureBeyondViewport: true })).data, "base64"));
  await page.visit("quick");
  await page.until("the choice for a new task", `[...(document.querySelector("[name=review_profile]")?.options ?? [])].some((o) => o.value === "second")`);
  assert.equal((await s.get(`/api/chats/${id}/critics`))[0].profile, "second");
});
