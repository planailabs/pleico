// The login page, sessions and tokens in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { cleanups, fakeProvider, anthropic, freePort, start } from "./helpers.mjs";
import { open, skip } from "./cdp.mjs";

test("logging in, making a token, and logging out", { skip }, async () => {
  const s = await start({});
  const page = await open(s.base);
  await page.click("Settings");
  await page.see("There is no password");
  execFileSync(process.env.PLEICO_BIN, ["passwd"], { input: "correct horse", env: { PATH: process.env.PATH, HOME: s.root, PLEICO_DATA: path.join(s.root, "state") }, stdio: ["pipe", "ignore", "ignore"] });
  // The open page notices by itself that it needs a session now.
  await page.until("the login page", `!!document.querySelector("[name=password]")`);
  await page.type("[name=password]", "wrong password");
  await page.click("Log in");
  await page.see("This is not the password.");
  await page.type("[name=password]", "correct horse");
  await page.click("Log in");
  await page.until("the page", `!!document.getElementById("nav") && document.body.dataset.ready === "1"`);
  assert.equal(await page.js("document.cookie"), "");

  // The page one was on comes back.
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
  await page.type("[name=token-name]", "sofa");
  await page.js(`document.querySelector("[name=token-terminal]").click()`);
  await page.click("New token");
  await page.until("the terminal's token", `document.querySelector("#new-token pre")?.textContent.startsWith("terminal_")`);
  await page.see("Only for the terminal interface. Made");
  await page.js(`document.querySelector("[aria-label='Revoke sofa']").click()`);
  await page.until("that token to go", `!document.querySelector("[aria-label='Revoke sofa']")`);
  await page.click("Revoke");
  await page.until("the token to go", `!document.querySelector("[aria-label='Revoke laptop']")`);
  assert.equal((await ask()).status, 401);
  await page.click("Log out");
  await page.until("the login page", `!!document.querySelector("[name=password]")`);
  page.close();
});

test("from elsewhere, through a reverse proxy with TLS", { skip }, async () => {
  const p = await fakeProvider(() => anthropic({ text: "Hello from afar." }));
  const front = await freePort(), origin = `https://pleico.example:${front}`, data = {};
  // The password has to be there first, or pleico refuses that host name.
  const first = await start({});
  const env = { PATH: process.env.PATH, HOME: first.root, PLEICO_DATA: path.join(first.root, "state") };
  execFileSync(process.env.PLEICO_BIN, ["passwd"], { input: "correct horse", env, stdio: ["pipe", "ignore", "ignore"] });
  first.child.kill("SIGKILL");
  const s = await start({ PLEICO_DATA: env.PLEICO_DATA, PLEICO_HOST: "pleico.example", PLEICO_PROXY: "127.0.0.1", ANTHROPIC_BASE_URL: p.url, HOME: first.root }, undefined, true);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "key", "-out", "cert", "-days", "2", "-subj", "/CN=pleico.example"], { cwd: first.root, stdio: "ignore" });
  for (const f of ["key", "cert"]) data[f] = readFileSync(path.join(first.root, f));
  const proxy = https.createServer(data, (req, res) => {
    const to = http.request(`${s.base}${req.url}`, { method: req.method, headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-for": req.socket.remoteAddress } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    to.on("error", () => res.destroy());
    req.pipe(to);
  });
  await new Promise((r) => proxy.listen(front, "127.0.0.1", r));
  cleanups.push(() => { proxy.closeAllConnections(); proxy.close(); });

  const page = await open(`${origin}/`);
  await page.type("[name=password]", "correct horse");
  await page.click("Log in");
  await page.see("Nothing waits for you.");
  const { cookies } = await page.send("Network.getCookies");
  assert.deepEqual(cookies.map((c) => [c.name, c.secure, c.httpOnly, c.sameSite]), [["pleico_session", true, true, "Strict"]]);
  await page.click("Quick prompt");
  await page.type("[name=workspace]", first.root);
  await page.type("[name=prompt]", "hi");
  await page.click("Start");
  await page.see("Hello from afar.");
  // Here the browser can subscribe to notifications, which it can't over plain HTTP.
  await page.click("Settings");
  await page.see("Notify this browser");
  await page.see(`${origin}/mcp`);
  page.close();
});
