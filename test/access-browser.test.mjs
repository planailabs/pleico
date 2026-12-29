// The login page and the Access dialog in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { start } from "./helpers.mjs";
import { open, skip } from "./cdp.mjs";

test("logging in, making a token, and logging out", { skip }, async () => {
  const s = await start({});
  const page = await open(s.base);
  await page.click("Access");
  await page.see("There is no password");
  await page.click("Close");
  execFileSync(process.env.PLEICO_BIN, ["passwd"], { input: "correct horse", env: { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: path.join(s.root, "state") }, stdio: ["pipe", "ignore", "ignore"] });
  // The open page notices by itself that it needs a session now.
  await page.until("the login page", `!!document.querySelector("[name=password]")`);
  await page.type("[name=password]", "wrong password");
  await page.click("Log in");
  await page.see("This is not the password.");
  await page.type("[name=password]", "correct horse");
  await page.click("Log in");
  await page.until("the page", `!!document.getElementById("log") && document.body.dataset.ready === "1"`);
  assert.equal(await page.js("document.cookie"), "");

  await page.click("Access");
  await page.see("(this one)");
  await page.type("[name=token-name]", "Not A Name");
  await page.click("New token");
  await page.see("a token's name may have");
  await page.type("[name=token-name]", "laptop");
  await page.click("New token");
  await page.see("it won't be shown again");
  const token = await page.js(`document.querySelector("#new-token pre").textContent`);
  const ask = () => fetch(`${s.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: `{"jsonrpc":"2.0","id":1,"method":"ping"}` });
  assert.equal((await ask()).status, 200);
  await page.click("Revoke");
  await page.until("the token to go", `!document.querySelector("[aria-label='Revoke laptop']")`);
  assert.equal((await ask()).status, 401);
  await page.click("Log out");
  await page.until("the login page", `!!document.querySelector("[name=password]")`);
  page.close();
});
