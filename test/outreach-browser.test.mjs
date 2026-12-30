// Notifications, secrets and the kinds of MCP servers in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fakePush } from "../claude-service/fakes.mjs";
import { cleanups, sleep, fakeProvider, anthropic, start, startService } from "./helpers.mjs";
import { open, endpoint, skip } from "./cdp.mjs";

/** A DevTools connection to a page or service worker of `base`. `on` gets the events. */
async function attach(type, base, on = () => {}) {
  const { webSocketDebuggerUrl } = (await (await fetch(`http://${endpoint()}/json/list`)).json()).find((x) => x.type === type && x.url.startsWith(`${base}/`));
  const ws = new WebSocket(webSocketDebuggerUrl), waiting = new Map();
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) waiting.get(d.id)(d); else on(d); };
  return {
    close: () => ws.close(),
    send: async (method, params = {}) => {
      const d = await new Promise((r) => { waiting.set(waiting.size + 1, r); ws.send(JSON.stringify({ id: waiting.size, method, params })); });
      assert.equal(d.error ?? d.result.exceptionDetails, undefined);
      return d.result;
    },
  };
}

/** Hands the service worker a push message as the browser would, and returns what it shows. A headless
 *  browser takes notifications down again at once, so they are caught on the way. */
async function deliver(base, data) {
  let found;
  const registration = new Promise((r) => { found = r; });
  const page = await attach("page", base, (d) => { const it = d.method === "ServiceWorker.workerRegistrationUpdated" && d.params.registrations.find((x) => x.scopeURL === `${base}/`); if (it) found(it.registrationId); });
  const worker = await attach("service_worker", base);
  await worker.send("Runtime.evaluate", { expression: "var shown = new Promise((r) => { ServiceWorkerRegistration.prototype.showNotification = async (title, o) => r({ title, ...o }); })" });
  await page.send("ServiceWorker.enable");
  await page.send("ServiceWorker.deliverPushMessage", { origin: base, registrationId: await registration, data: JSON.stringify(data) });
  const { result } = await worker.send("Runtime.evaluate", { expression: "shown", awaitPromise: true, returnByValue: true });
  page.close(); worker.close();
  return result.value;
}

test("the page of the outreach part", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("this browser subscribes, gets a notification and opens its task; the history shows it", async () => {
      const push = await fakePush();
      cleanups.push(push.close);
      const p = await fakeProvider(() => anthropic({ text: "All <b>done</b>." }));
      const s = await start({ ...(await startService()), ANTHROPIC_BASE_URL: p.url });
      const page = await open(s.base);
      await page.send("Browser.grantPermissions", { permissions: ["notifications"], origin: s.base });
      // A headless browser has no push service to subscribe with; everything else is real.
      await page.js(`{ let now = null; const sub = { ...${JSON.stringify(push.subscription)} };
        PushManager.prototype.getSubscription = async () => now;
        PushManager.prototype.subscribe = async (o) => { window.usedKey = o.applicationServerKey; return now = { endpoint: sub.endpoint, toJSON: () => sub, unsubscribe: async () => { now = null; return true; } }; }; }`);
      await page.click("Settings");
      await page.see("Nothing yet.");
      await page.click("Notify this browser");
      await page.see("This browser gets notifications");
      assert.equal(await page.js("usedKey"), (await s.get("/api/notifications/key")).key);
      await page.click("Test");
      for (let i = 0; i < 100 && !push.got.length; i++) await sleep(50);
      assert.equal(push.got[0].message.title, "A test from pleico");
      await s.say("work");
      await s.idle();
      for (let i = 0; i < 100 && push.got.length < 2; i++) await sleep(50);
      const shown = await deliver(s.base, push.got[1].message);
      assert.deepEqual([shown.title, shown.body, shown.data.task], ["Done: work", "All <b>done</b>.", s.id]);
      const asks = await deliver(s.base, { id: 9, title: "work waits", body: "ls", task: s.id, buttons: [{ title: "Allow once", token: "a" }, { title: "Deny", token: "b" }] });
      assert.deepEqual([asks.actions.map((x) => x.title), asks.data.tokens], [["Allow once", "Deny"], ["a", "b"]]);
      // A real worker gets through to the route; what a good token does is in buttons.test.mjs.
      const worker = await attach("service_worker", s.base);
      const { result } = await worker.send("Runtime.evaluate", { expression: `press("a")`, awaitPromise: true, returnByValue: true });
      worker.close();
      assert.match(result.value.join(": "), /^Nothing was decided: This button no longer works/);
      // What a click tells the open page. The click itself can't be made from here.
      const other = (await s.post("/api/chats", { workspace: s.workspace, title: "Another" })).id;
      await page.js(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { open: ${JSON.stringify(other)} } }))`);
      await page.until("the task", `document.getElementById("title")?.textContent === "Another"`);
      // It is news in the inbox until it is seen.
      await page.click("Inbox");
      await page.until("the news", `document.querySelector(".news summary")?.textContent.includes("Done: work")`);
      assert.equal(await page.js(`document.querySelectorAll(".news b").length`), 0);
      await page.click("Mark all as seen");
      await page.see("Nothing new.");
      await page.visit("settings/notifications");
      await page.until("the history", `[...document.querySelectorAll("#page details")].some((d) => d.textContent.includes("Done: work") && d.textContent.includes("Sent to Browser on"))`);
      assert.equal(await page.js(`document.querySelectorAll("#page details b").length`), 0);
      await page.js(`[...document.querySelectorAll("#page details")].forEach((d) => { d.open = true; })`);
      await page.click("Open the task");
      await page.until("the task", `location.hash === "#/task/${s.id}"`);
      await page.visit("settings/notifications");
      await page.click("Add an apprise channel");
      await page.type("#edit-dialog [name=name]", "Phone");
      await page.type("#edit-dialog [name=target]", "not a url");
      await page.click("Save");
      await page.see("that is not a URL for apprise");
      await page.type("#edit-dialog [name=target]", "ntfy://my-topic");
      const tick = (kind) => page.js(`document.querySelector('#edit-dialog [name=kinds][value=${kind}]').click()`);
      await tick("failed");
      await tick("waiting");
      await page.click("Save");
      await page.see("ntfy://*** · failed, waiting");
      await page.js(`document.querySelector('[aria-label="Turn off Phone"]').click()`);
      await page.see("failed, waiting · off");
      // The boxes show what is chosen, and none of them stands for everything.
      await page.js(`document.querySelector('[aria-label="Edit Phone"]').click()`);
      assert.deepEqual(await page.js(`[...document.querySelectorAll("#edit-dialog [name=kinds]:checked")].map((i) => i.value)`), ["failed", "waiting"]);
      await tick("failed");
      await tick("waiting");
      await page.click("Save");
      await page.see("ntfy://*** · all kinds · off");
      assert.deepEqual((await s.get("/api/notifications")).channels.find((c) => c.name === "Phone").kinds, []);
      page.close();
    }),

    t.test("a secret is entered, shown on request, replaced and removed", async () => {
      const s = await start({});
      const page = await open(s.base);
      const press = async (label) => { const b = `document.querySelector('[aria-label="${label}"]')`; await page.until(label, `!!${b}`); await page.js(`${b}.click()`); };
      await page.visit("settings/secrets");
      await page.click("New secret");
      await page.type("#edit-dialog [name=name]", "MY-KEY");
      await page.type("#edit-dialog [name=value]", "hidden-value");
      await page.click("Save");
      await page.see("name is that of an environment variable");
      await page.type("#edit-dialog [name=name]", "MY_KEY");
      await page.click("Save");
      await page.see("Every project · changed");
      assert.ok(!(await page.js("document.documentElement.outerHTML")).includes("hidden-value"));
      await press("Show MY_KEY of Every project");
      await page.see("hidden-value");
      await press("Replace MY_KEY of Every project");
      await page.type("#edit-dialog [name=value]", "second-value");
      await page.click("Save");
      await page.until("the old one to go", `!document.body.innerText.includes("hidden-value") && !document.getElementById("edit-dialog").open`);
      assert.equal((await s.post("/api/secrets/show", { name: "MY_KEY" })).value, "second-value");
      await press("Show MY_KEY of Every project");
      await page.see("second-value");
      await page.click("Inbox");
      await page.until("the value to go", `!document.documentElement.outerHTML.includes("second-value")`);
      await page.visit("settings/secrets");
      await page.sure("Remove MY_KEY of Every project");
      await page.until("it to go", `!document.body.innerText.includes("MY_KEY")`);
      assert.deepEqual(await s.get("/api/secrets"), []);
      page.close();
    }),

    t.test("a program as the MCP server of one project", async () => {
      const s = await start(await startService());
      await s.post("/api/projects", { id: "site", name: "My site", folder: s.workspace });
      await s.post("/api/secrets", { name: "API_KEY", value: "sesame-street" });
      const page = await open(s.base);
      await page.click("MCP");
      const kind = (v) => page.js(`{ const e = document.querySelector("#mcp-form [name=auth]"); e.value = "${v}"; e.dispatchEvent(new Event("change")); }`);
      const visible = () => page.js(`[...document.querySelectorAll("#mcp-form [name]")].filter((e) => e.checkVisibility()).map((e) => e.name)`);
      await kind("header");
      assert.deepEqual(await visible(), ["name", "project", "description", "auth", "offer", "url", "header", "header_value"]);
      await kind("command");
      assert.deepEqual(await visible(), ["name", "project", "description", "auth", "offer", "command", "args", "env"]);
      await page.type("#mcp-form [name=name]", "local");
      await page.type("#mcp-form [name=description]", "Knows itself");
      await page.js(`document.querySelector("#mcp-form [name=project]").value = "site"`);
      await page.type("#mcp-form [name=command]", process.execPath);
      await page.type("#mcp-form [name=args]", path.resolve(import.meta.dirname, "../claude-service/fakes.mjs"));
      await page.type("#mcp-form [name=env]", "nonsense");
      await page.click("Add");
      await page.see("Not a NAME=value line: nonsense");
      await page.type("#mcp-form [name=env]", "KEY=$API_KEY");
      await page.click("Add");
      await page.see("1 tools: about");
      await page.see("Only for My site · Knows itself");
      await page.see("sets KEY");
      await page.js(`document.querySelector('[aria-label="Turn off local"]').click()`);
      await page.see("Switched off.");
      page.close();
    }),
  ]);
});
