// A real browser, spoken to over the DevTools protocol, for the tests of the page. Uses
// PLEICO_CHROMIUM, or a Chromium or Chrome on PATH.
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sleep } from "./helpers.mjs";

function findBrowser() {
  if (process.env.PLEICO_CHROMIUM) return process.env.PLEICO_CHROMIUM;
  for (const dir of process.env.PATH.split(path.delimiter))
    for (const name of ["chromium", "google-chrome-stable", "google-chrome"])
      try { accessSync(path.join(dir, name), constants.X_OK); return path.join(dir, name); } catch {}
}

// More arguments, one per line. The browser starts as soon as this file is loaded, so a test that needs
// some sets them first and then imports it with `await import`.
const more = (process.env.PLEICO_BROWSER_FLAGS ?? "").split("\n").filter(Boolean);
const browserPath = findBrowser();
export const skip = browserPath ? false : "no Chromium found; set PLEICO_CHROMIUM";
let browser, profile, address;
/** Where the browser listens, once it runs. */
export const endpoint = () => address;

before(async () => {
  if (skip) return;
  profile = mkdtempSync(path.join(tmpdir(), "pleico-browser-"));
  // Its own sandbox can't start inside Nix's; the only page it opens is ours.
  browser = spawn(browserPath, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--host-resolver-rules=MAP pleico.example 127.0.0.1", "--ignore-certificate-errors", ...more, "about:blank"], { env: { ...process.env, HOME: profile }, stdio: ["ignore", "ignore", "pipe"], detached: true });
  let err = "";
  browser.stderr.on("data", (d) => { err += d; address ??= /ws:\/\/([^/]+)\//.exec(err)?.[1]; });
  for (let i = 0; i < 200 && !address; i++) await sleep(100);
  assert.ok(address, `the browser did not start: ${err}`);
});

after(async () => {
  if (!browser) return;
  const gone = new Promise((r) => browser.once("exit", r));
  // The whole group: its helper processes write to the profile too.
  process.kill(-browser.pid, "SIGKILL");
  await gone;
  rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** Pictures of the page, wide and narrow, if SHOTS names a folder for them. */
export const shot = async (page, name) => {
  if (process.env.SHOTS) for (const width of [1200, 390]) {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    writeFileSync(`${process.env.SHOTS}/${name}-${width}.png`, Buffer.from((await page.send("Page.captureScreenshot", { captureBeyondViewport: true })).data, "base64"));
  }
  await page.send("Emulation.clearDeviceMetricsOverride");
};

/** Opens a tab. Its helpers fail loudly when an element is missing or the page throws. */
export async function open(url) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://${address}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const waiting = new Map(), problems = [];
  let last = 0;
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) { waiting.get(d.id)(d); waiting.delete(d.id); }
    else if (d.method === "Runtime.exceptionThrown") problems.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++last, (d) => (d.error ? reject(new Error(`${method}: ${d.error.message}`)) : resolve(d.result)));
    ws.send(JSON.stringify({ id: last, method, params }));
  });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  // Every tab counts as the one in front, or pages would rest as they do in the background.
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const until = async (what, expression) => {
    for (let i = 0; i < 120; i++) { if (await js(expression)) return; await sleep(60); }
    assert.fail(`timed out waiting for ${what}; the page shows:\n${await js("document.body.innerText")}`);
  };
  // Shown, enabled buttons and links only: what a person could click, so nothing behind
  // an open dialog.
  const button = (label) => `[...([...document.querySelectorAll("dialog[open]")].at(-1) ?? document).querySelectorAll("button, a")].find((b) => b.textContent === ${JSON.stringify(label)} && b.checkVisibility() && !b.disabled)`;
  const page = {
    js, until, send, problems,
    // While a page loads, as after a login, there is no body for a moment.
    see: (text) => until(JSON.stringify(text), `document.body?.innerText.includes(${JSON.stringify(text)})`),
    click: async (label) => { await until(`a button or link "${label}"`, `!!${button(label)}`); await js(`${button(label)}.click()`); },
    /** Something that can't be undone: presses the button with this name, checks that it asks, and presses it again. */
    sure: async (name) => {
      const b = `[...([...document.querySelectorAll("dialog[open]")].at(-1) ?? document).querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === ${JSON.stringify(name)} && b.checkVisibility() && !b.disabled)`;
      await until(`the button "${name}"`, `!!${b}`);
      await js(`${b}.click()`);
      await until("the question", `!!document.querySelector("[data-sure] + [role=alert]")`);
      await js(`document.querySelector("[data-sure]").click()`);
    },
    type: async (selector, text) => {
      const field = `document.querySelector(${JSON.stringify(selector)})`;
      await until(selector, `!!${field} && ${field}.checkVisibility() && !${field}.disabled`);
      await js(`{ const e = ${field}; e.focus(); e.select(); }`);
      await send("Input.insertText", { text });
    },
    /** Goes to a page of pleico, such as project/ID/cron. */
    visit: async (path) => { await js(`location.hash = ${JSON.stringify(`/${path}`)}`); await until(path, `!!document.querySelector("#page > .page")?.childNodes.length && location.hash === ${JSON.stringify(`#/${path}`)}`); },
    enter: () => send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }),
    goto: async (to) => { await send("Page.navigate", { url: to }); await until("the page", `document.readyState === "complete" && location.href.startsWith(${JSON.stringify(to.split("#")[0])}) && document.body.dataset.ready === "1"`); },
    close: () => { ws.close(); assert.deepEqual(problems, []); },
  };
  await page.goto(url);
  return page;
}
