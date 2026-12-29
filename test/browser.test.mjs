// The page in a real browser, spoken to over the DevTools protocol. Uses PLEICO_CHROMIUM, or a
// Chromium or Chrome on PATH. `nix flake check` always runs it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sleep, fakeProvider, anthropic, verdict, isReview, start, startService } from "./helpers.mjs";
import { fakeMcp } from "../claude-service/fakes.mjs";

function findBrowser() {
  if (process.env.PLEICO_CHROMIUM) return process.env.PLEICO_CHROMIUM;
  for (const dir of process.env.PATH.split(path.delimiter))
    for (const name of ["chromium", "google-chrome-stable", "google-chrome"])
      try { accessSync(path.join(dir, name), constants.X_OK); return path.join(dir, name); } catch {}
}

const browserPath = findBrowser();
const skip = browserPath ? false : "no Chromium found; set PLEICO_CHROMIUM";
let browser, profile, endpoint;

before(async () => {
  if (skip) return;
  profile = mkdtempSync(path.join(tmpdir(), "pleico-browser-"));
  // Its own sandbox can't start inside Nix's; the only page it opens is ours.
  browser = spawn(browserPath, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { env: { ...process.env, HOME: profile }, stdio: ["ignore", "ignore", "pipe"], detached: true });
  let err = "";
  browser.stderr.on("data", (d) => { err += d; endpoint ??= /ws:\/\/([^/]+)\//.exec(err)?.[1]; });
  for (let i = 0; i < 200 && !endpoint; i++) await sleep(100);
  assert.ok(endpoint, `the browser did not start: ${err}`);
});

after(async () => {
  if (!browser) return;
  const gone = new Promise((r) => browser.once("exit", r));
  // The whole group: its helper processes write to the profile too.
  process.kill(-browser.pid, "SIGKILL");
  await gone;
  rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** Opens a tab. Its helpers fail loudly when an element is missing or the page throws. */
async function open(url) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://${endpoint}/json/new?about:blank`, { method: "PUT" })).json();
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
  const until = async (what, expression) => {
    for (let i = 0; i < 120; i++) { if (await js(expression)) return; await sleep(60); }
    assert.fail(`timed out waiting for ${what}; the page shows:\n${await js("document.body.innerText")}`);
  };
  // Shown, enabled buttons only: what a person could click.
  const button = (label) => `[...document.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)} && b.checkVisibility() && !b.disabled)`;
  const page = {
    js, until, send, problems,
    see: (text) => until(JSON.stringify(text), `document.body.innerText.includes(${JSON.stringify(text)})`),
    click: async (label) => { await until(`a button "${label}"`, `!!${button(label)}`); await js(`${button(label)}.click()`); },
    type: async (selector, text) => {
      const field = `document.querySelector(${JSON.stringify(selector)})`;
      await until(selector, `!!${field} && ${field}.checkVisibility() && !${field}.disabled`);
      await js(`{ const e = ${field}; e.focus(); e.select(); }`);
      await send("Input.insertText", { text });
    },
    enter: () => send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }),
    goto: async (to) => { await send("Page.navigate", { url: to }); await until("the page", `document.readyState === "complete" && location.href.startsWith(${JSON.stringify(to)}) && document.body.dataset.ready === "1"`); },
    close: () => { ws.close(); assert.deepEqual(problems, []); },
  };
  await page.goto(url);
  return page;
}

test("the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("new chat, a message, an approval to deny and one to allow", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("ask");
        const last = body.messages.at(-1).content.at(-1);
        return last.type === "tool_result" ? anthropic({ text: `The end, <img src=x onerror="document.title='owned'">` }) : anthropic({ tool: { name: "shell", input: { script: "echo made > file" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(s.base);
      await page.click("New chat");
      await page.type("[name=workspace]", "/no/such/folder");
      await page.click("Create");
      await page.see("there is no folder /no/such/folder");
      await page.type("[name=workspace]", s.workspace);
      await page.click("Create");
      await page.until("the dialog to close", `!document.getElementById("new-dialog").open`);
      const file = path.join(s.workspace, "file");
      for (const [choice, exists] of [["Deny", false], ["Allow", true]]) {
        await page.type("#text", `Please ${choice}`);
        await page.enter();
        await page.see("Allow shell?");
        await page.click(choice);
        await page.see(`You: ${choice.toLowerCase()}`);
        await page.click("Send"); // Back once the turn is over; an empty message sends nothing.
        assert.equal(existsSync(file), exists);
        assert.equal(await page.js(`document.querySelectorAll(".ask button").length`), 0);
      }
      // Model text is text, never markup.
      await page.see("<img src=x");
      assert.equal(await page.js(`document.querySelectorAll("#log img").length`), 0);
      // A reload brings the same chat back, named after its first message.
      const before = await page.js(`document.getElementById("log").innerText`);
      await page.send("Page.reload");
      await sleep(200);
      await page.until("the chat to come back", `document.getElementById("log")?.innerText === ${JSON.stringify(before)}`);
      assert.equal(await page.js(`document.querySelector("[aria-current=true]").textContent`), "Please Deny");
      page.close();
    }),

    t.test("a provider with its key, a profile on it, roles, and a chat that uses them", async () => {
      const p = await fakeProvider((body) => [{ choices: [{ delta: { content: `I am ${body.model}` }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 1000000, completion_tokens: 0 } }]);
      const s = await start({});
      const page = await open(s.base);
      const choose = (name, value) => page.js(`{ const e = [...document.querySelectorAll("dialog[open] [name=${name}]")].at(-1); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change")); }`);
      await page.click("Settings");
      await page.click("New provider");
      await page.type("#edit-dialog [name=name]", "local");
      await page.type("#edit-dialog [name=base_url]", "http://example.com/v1");
      await page.type('#edit-dialog [name="$key"]', "sk-browser");
      await page.click("Save");
      await page.see("must start with https://");
      await page.type("#edit-dialog [name=base_url]", p.url);
      await page.click("Save");
      await page.see("key stored here");
      await page.click("New profile");
      await page.type("#edit-dialog [name=name]", "mine");
      await choose("provider", "local");
      await page.type("#edit-dialog [name=model]", "my-model");
      await page.type("#edit-dialog [name=price_input]", "2.5");
      await page.click("Save");
      await page.see("local / my-model");
      await choose("default_profile", "mine");
      await page.until("the default to be saved", `fetch("/api/config").then((r) => r.json()).then((c) => c.config.default_profile === "mine")`);
      // Renaming carries every reference along; removing something in use is refused.
      await page.js(`document.querySelector('[aria-label="Edit profile mine"]').click()`);
      await page.type("#edit-dialog [name=name]", "renamed");
      await page.click("Save");
      await page.until("the new name", `!!document.querySelector('[aria-label="Edit profile renamed"]')`);
      assert.equal((await s.get("/api/config")).config.default_profile, "renamed");
      await page.js(`document.querySelector('[aria-label="Remove profile renamed"]').click()`);
      await page.see("there is no profile called renamed");
      await page.click("Close");
      await page.type("#text", "who are you?");
      await page.enter();
      await page.see("I am my-model");
      await page.see("$2.50");
      assert.equal(p.requests[0].headers.authorization, "Bearer sk-browser");
      assert.equal(await page.js(`document.getElementById("profile").value`), "renamed");
      await page.js(`{ const e = document.getElementById("profile"); e.value = "openai"; e.dispatchEvent(new Event("change")); }`);
      await page.see("You switched this chat to openai.");
      page.close();
    }),

    t.test("a project with a rule and a memory file, a chat in it, and Always", async () => {
      const p = await fakeProvider((body) => (body.messages.at(-1).content.at(-1).type === "tool_result" ? anthropic({ text: "Finished." }) : anthropic({ tool: { name: "shell", input: { script: "touch made" } } })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(s.base);
      const label = (text) => page.js(`document.querySelector('[aria-label="${text}"]').click()`);
      await page.click("Projects");
      await page.click("New project");
      await page.type("#edit-dialog [name=id]", "site");
      await page.type("#edit-dialog [name=name]", "My site");
      await page.type("#edit-dialog [name=folder]", "/no/such");
      await page.click("Add a rule");
      await page.js(`{ const r = [...document.querySelectorAll(".rule")].at(-1); r.querySelector("[name=action]").value = "ask"; r.querySelector("[name=command]").value = "touch *"; }`);
      await page.click("Save");
      await page.see("there is no folder /no/such");
      await page.type("#edit-dialog [name=folder]", s.workspace);
      await page.click("Save");
      await page.until("the project", `!!document.querySelector('[aria-label="Knowledge project My site"]')`);
      assert.deepEqual((await s.get("/api/projects"))[0].rules.at(-1), { action: "ask", tool: "shell", command: "touch *", target: "" });
      await label("Knowledge project My site");
      await page.click("New memory file");
      await page.type("#edit-dialog [name=file]", "topics/tone.md");
      await page.type("#edit-dialog [name=about]", "the tone");
      await page.type("#edit-dialog [name=text]", "Friendly.");
      await page.click("Save");
      await page.see("topics/tone.md");
      await page.js(`document.getElementById("knowledge-close").click(); document.getElementById("projects-close").click()`);
      await page.click("New chat");
      await page.js(`{ const e = document.querySelector("#new-dialog [name=project]"); e.value = "site"; e.dispatchEvent(new Event("change")); }`);
      await page.click("Create");
      await page.until("the dialog to close", `!document.getElementById("new-dialog").open`);
      await page.type("#text", "make it");
      await page.click("Send");
      await page.see("This project's rules want you to decide.");
      await page.see("Read: Memory of this project");
      await page.click("Always allow this");
      await page.see("Finished.");
      assert.equal((await s.get("/api/projects"))[0].rules[0].command, "touch made");
      assert.ok(await page.js(`[...document.querySelectorAll("nav h2")].some((h) => h.textContent === "My site")`));
      page.close();
    }),

    t.test("a question, a todo list, a message taken back, a budget, and a subtask in the list", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        const all = JSON.stringify(body.messages), n = body.messages.filter((m) => m.role === "assistant").length;
        if (all.includes("SUB-PROMPT") && !all.includes("the big one")) return anthropic({ text: "sub done" });
        return [
          anthropic({ tool: { id: "a", name: "todo", input: { items: [{ text: "Mix paint", status: "in_progress" }] } } }),
          anthropic({ tool: { id: "b", name: "ask", input: { question: "Which color?", options: ["Red", "Blue"] } } }),
          anthropic({ tool: { id: "c", name: "task_spawn", input: { title: "Helper", prompt: "SUB-PROMPT" } } }),
        ][n] ?? anthropic({ text: "All painted." });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(`${s.base}/#${s.id}`);
      await page.type("#text", "the big one");
      await page.enter();
      await page.see("Which color?");
      await page.see("▸ Mix paint");
      await page.type("#text", "never mind");
      await page.enter();
      await page.see("Not read yet: never mind");
      await page.click("Take back");
      await page.until("it to go", `!document.getElementById("pinned").innerText.includes("never mind")`);
      await page.click("Blue");
      await page.see("You answered: Blue");
      await page.see("All painted.");
      await page.until("the subtask", `[...document.querySelectorAll("nav .sub")].some((b) => b.textContent.includes("Helper"))`);
      await page.click("Budget");
      await page.type("#edit-dialog [name=cost]", "5");
      await page.click("Save");
      await page.see("of $5");
      await page.click("Rename");
      await page.type("#edit-dialog [name=text]", "Painting");
      await page.click("Save");
      await page.until("the title", `document.querySelector("[aria-current=true]").textContent.includes("Painting")`);
      page.close();
    }),

    t.test("a terminal of one's own", async () => {
      const s = await start({ PS1: "$ " });
      const page = await open(`${s.base}/#${s.id}`);
      await page.click("Jobs");
      await page.see("Nothing runs or ran");
      await page.click("New terminal");
      await page.until("the prompt", `document.getElementById("job-screen").textContent.trim().length > 0 && document.activeElement.id === "job-screen"`);
      for (const c of "echo $((6*7))x") await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c });
      await page.enter();
      await page.until("the result", `document.getElementById("job-screen").textContent.includes("\\n42x")`);
      await page.js(`document.querySelector('[aria-label="End bash"]').click()`);
      await page.until("the end", `/bash: (killed|exit)/.test(document.getElementById("job-title").textContent)`);
      page.close();
    }),

    t.test("an error can be retried, and a chat compacted by hand", async () => {
      let broken = true;
      const p = await fakeProvider((body) => {
        if (body.tool_choice?.type === "none") return anthropic({ text: "THE SUMMARY" });
        return broken ? { status: 400, error: { error: { message: "out of credit" } } } : anthropic({ text: "Better now.", tokens: 42000 });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(`${s.base}/#${s.id}`);
      await page.type("#text", "hello");
      await page.click("Send");
      await page.see("out of credit");
      broken = false;
      await page.click("Try again");
      await page.see("Better now.");
      await page.see("42k of 1000k tokens");
      await page.click("Compact");
      await page.see("Conversation compacted.");
      await page.see("just compacted");
      page.close();
    }),

    t.test("MCP servers: a wrong token, then an OAuth sign-in", async (t) => {
      const [bearer, oauth] = [await fakeMcp("bearer"), await fakeMcp("oauth")];
      t.after(() => { bearer.close(); oauth.close(); });
      const s = await start(await startService());
      const page = await open(s.base);
      await page.click("MCP servers");
      await page.see("None yet.");
      const fill = async (name, url, auth) => {
        await page.type("#mcp-dialog [name=name]", name);
        await page.type("#mcp-dialog [name=url]", url);
        await page.js(`{ const e = document.querySelector("#mcp-dialog [name=auth]"); e.value = "${auth}"; e.dispatchEvent(new Event("change")); }`);
      };
      await fill("tokens", bearer.url, "bearer");
      await page.type("#mcp-dialog [name=token]", "wrong");
      await page.click("Add");
      await page.see("tokens refused the credentials.");
      await fill("signin", oauth.url, "oauth");
      await page.click("Add");
      await page.see("Open the sign-in page of signin");
      const link = await page.js(`document.querySelector("#servers a").href`);
      // The fake server agrees at once and sends the browser back to pleico.
      const { webSocketDebuggerUrl } = await (await fetch(`http://${endpoint}/json/new?${encodeURIComponent(link)}`, { method: "PUT" })).json();
      assert.ok(webSocketDebuggerUrl);
      await page.see("2 tools: echo.item, fail");
      assert.equal(new URL(oauth.log.registrations[0].redirect_uris[0]).origin, s.base);
      await page.js(`document.querySelector('[aria-label="Remove tokens"]').click()`);
      await page.until("the server to go", `!document.getElementById("servers").innerText.includes("tokens")`);
      await page.click("Close");
      page.close();
    }),

    t.test("Stop, from a phone", async () => {
      const p = await fakeProvider((body) => (isReview(body) ? verdict("allow") : anthropic({ tool: { name: "shell", input: { script: `sleep 30 # ${"long ".repeat(60)}` } } })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(`${s.base}/#${s.id}`);
      await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 780, deviceScaleFactor: 1, mobile: true });
      await page.type("#text", "wait");
      await page.click("Send");
      await page.see("Auto-approved");
      assert.equal(await page.js(`document.documentElement.scrollWidth <= innerWidth`), true);
      await page.click("Stop");
      await page.see("Stopped.");
      await page.until("Send to come back", `document.getElementById("go").checkVisibility()`);
      page.close();
    }),
  ]);
});
