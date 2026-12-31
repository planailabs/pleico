// The page in a real browser. `nix flake check` always runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { sleep, fakeProvider, anthropic, verdict, isReview, start, startService } from "./helpers.mjs";
import { endpoint, open, shot, skip } from "./cdp.mjs";
import { fakeMcp } from "../claude-service/fakes.mjs";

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
      await page.click("Quick prompt");
      await page.type("[name=workspace]", "/no/such/folder");
      await page.type("[name=prompt]", "Please Deny");
      await page.click("Start");
      await page.see("there is no folder /no/such/folder");
      await page.type("[name=workspace]", s.workspace);
      await page.click("Start");
      const file = path.join(s.workspace, "file");
      for (const [choice, exists] of [["Deny", false], ["Allow", true]]) {
        if (exists) { await page.type("#text", `Please ${choice}`); await page.enter(); }
        // Asked on top; what was decided is in the conversation.
        await page.until("the question", `document.querySelector("#pinned .ask")?.checkVisibility() && document.getElementById("pinned").innerText.includes("Allow shell?")`);
        await page.type("[aria-label='Comment for the task']", `about ${choice}`);
        await page.click(choice);
        await page.see(`You: ${choice.toLowerCase()}. about ${choice}`);
        await page.until("the end of the turn", `document.getElementById("facts").textContent.startsWith("done")`);
        assert.equal(existsSync(file), exists);
        assert.match(JSON.stringify(p.requests.at(-1).body.messages.at(-1)), exists ? /The user allowed this and says: about Allow/ : /declined this call: about Deny/);
        assert.equal(await page.js(`document.querySelectorAll(".ask button:not(.fork)").length`), 0);
        assert.equal(await page.js(`document.querySelectorAll("#log .ask").length`), exists ? 2 : 1);
      }
      // Model text is text, never markup.
      await page.see("<img src=x");
      assert.equal(await page.js(`document.querySelectorAll("#log img").length`), 0);
      // A reload brings the same chat back, named after its first message.
      await page.until("the end of the turn", `document.getElementById("facts").textContent.startsWith("done") && !document.getElementById("log").innerText.includes("Working…")`);
      const before = await page.js(`document.getElementById("log").innerText`);
      await page.send("Page.reload");
      await sleep(200);
      await page.until("the chat to come back", `document.getElementById("log")?.innerText === ${JSON.stringify(before)}`);
      await page.until("its title", `document.getElementById("title").textContent === "Please Deny"`);
      // A draft is still there when one comes back from another page.
      await page.type("#text", "half a thought");
      await page.visit("inbox");
      await page.see("Nothing waits for you.");
      await page.click("✓Please Deny" + (await page.js(`document.querySelector(".task-row").textContent.slice(12)`)));
      await page.until("the draft", `document.getElementById("text")?.value === "half a thought" && document.getElementById("log").innerText.includes("<img src=x")`);
      page.close();
    }),

    t.test("a profile brings its own OpenAI-compatible endpoint", async () => {
      const p = await fakeProvider((body) => [{ choices: [{ delta: { content: `I am ${body.model}${body.reasoning_effort ?? ""}` }, finish_reason: "stop" }] }]);
      const s = await start({});
      // Left by a provider that is gone.
      await s.configure((c) => { c.providers.push({ name: "127-0-0-1", kind: "chat", base_url: "https://example.com/v1", key_env: "" }); });
      assert.equal((await s.post("/api/keys", { provider: "127-0-0-1", key: "sk-old" })).status, 200);
      await s.configure((c) => { c.providers.pop(); });
      const page = await open(s.base);
      const provider = (value) => page.js(`{ const e = document.querySelector("#edit-dialog [name=provider]"); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change")); }`);
      const fill = async (name, model, url, key) => {
        await page.click("New profile");
        assert.equal(await page.js(`document.querySelector('#edit-dialog [name="$url"]').checkVisibility()`), false);
        await page.type("#edit-dialog [name=name]", name);
        await page.type("#edit-dialog [name=model]", model);
        await provider("$new");
        await page.type('#edit-dialog [name="$url"]', url);
        if (key) await page.type('#edit-dialog [name="$key"]', key);
        await page.click("Save");
      };
      const config = async () => (await s.get("/api/config")).config;
      const ask = async (profile) => {
        const { id } = await s.post("/api/chats", { workspace: s.workspace, prompt: "who?", profile });
        for (let i = 0; i < 200 && !(await s.get(`/api/chats/${id}/events/0`)).events.some((e) => e.text === `I am ${profile}-model`); i++) await sleep(30);
        return p.requests.at(-1);
      };
      await page.click("Settings");
      await fill("free", "free-model", "http://example.com/v1");
      await page.see("must start with https://");
      assert.ok(!(await config()).providers.some((x) => x.kind === "chat"));
      await page.type('#edit-dialog [name="$url"]', `${p.url}/chat/completions/`);
      await page.click("Save");
      await page.see("127-0-0-1 / free-model");
      await page.until("the dialog to close", `!document.querySelector("dialog[open]")`);
      const first = await ask("free");
      assert.equal(first.body.model, "free-model");
      assert.equal(first.headers.authorization, undefined);
      // The same address again is the same provider, unless it comes with a key.
      await fill("second", "second-model", p.url);
      await page.see("127-0-0-1 / second-model");
      await page.until("the dialog to close", `!document.querySelector("dialog[open]")`);
      await fill("keyed", "keyed-model", p.url, "sk-new");
      await page.see("127-0-0-1-2 / keyed-model");
      await page.see("key stored here");
      assert.deepEqual((await config()).providers.filter((x) => x.kind === "chat").map((x) => [x.name, x.base_url]), [["127-0-0-1", p.url], ["127-0-0-1-2", p.url]]);
      assert.equal((await ask("keyed")).headers.authorization, "Bearer sk-new");
      page.close();
    }),

    t.test("a provider with its key, a profile on it, roles, and a chat that uses them", async () => {
      const p = await fakeProvider((body) => [{ choices: [{ delta: { content: `I am ${body.model}` }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 1000000, completion_tokens: 0 } }]);
      const s = await start({});
      const page = await open(s.base);
      const choose = (name, value) => page.js(`{ const e = [...document.querySelectorAll("dialog[open] [name=${name}], #page [name=${name}]")].at(-1); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change")); }`);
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
      await page.js(`document.querySelector('[aria-label="Set as default provider local"]').click()`);
      await page.see("The default, with the profile mine");
      await page.until("the default to be saved", `fetch("/api/config").then((r) => r.json()).then((c) => c.config.default_profile === "mine")`);
      // Renaming carries every reference along; removing something in use is refused.
      await page.js(`document.querySelector('[aria-label="Edit profile mine"]').click()`);
      await page.type("#edit-dialog [name=name]", "renamed");
      await page.click("Save");
      await page.until("the new name", `!!document.querySelector('[aria-label="Edit profile renamed"]')`);
      assert.equal((await s.get("/api/config")).config.default_profile, "renamed");
      await page.sure("Remove profile renamed");
      await page.see("there is no profile called renamed");
      await page.visit(`task/${s.id}`);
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

    t.test("after a turn died, only what still waits can be answered", async () => {
      const s = await start({ ANTHROPIC_BASE_URL: (await fakeProvider((b) => (isReview(b) ? verdict("ask") : anthropic({ tool: { id: `t${b.messages.length}`, name: "shell", input: { script: "true" } } })))).url });
      const { id } = await s.post("/api/chats", { workspace: s.workspace, prompt: "go" });
      const page = await open(s.base);
      await page.visit(`task/${id}`);
      const asks = `document.querySelectorAll("#asks .ask").length`;
      await page.until("the request", `${asks} === 1`);
      process.kill(-Number(readFileSync(path.join(s.state, "run", `${id}.pid`), "utf8")), "SIGKILL");
      await page.see("Another one takes over.");
      await page.until("the second request in the log, and one that is open", `[...document.querySelectorAll(".ask")].length === 2 && ${asks} === 1`);
      page.close();
    }),

    t.test("a project with a rule and a memory file, a chat in it, and Always", async () => {
      const label = async (text) => { const b = `document.querySelector('[aria-label="${text}"]')`; await page.until(text, `!!${b}`); await page.js(`${b}.click()`); };
      const p = await fakeProvider((body) => (body.messages.at(-1).content.at(-1).type === "tool_result" ? anthropic({ thinking: "I <b>wonder</b>", text: "Finished.\n\n- **one**, see https://example.com/a and notes.md\n- [x](javascript:alert(1)) ![pic](https://evil.example/?q=secret)\n\n```\ncode <i>\n```" }) : anthropic({ tool: { name: "shell", input: { script: "touch made" } } })));
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      const page = await open(s.base);
      await page.click("Projects");
      await page.type("[name=id]", "site");
      await page.type("[name=name]", "My site");
      await page.type("[name=folder]", "/no/such");
      await page.click("Add");
      await page.see("there is no folder /no/such");
      await page.type("[name=folder]", s.workspace);
      await page.click("Add");
      await page.click("Policy");
      await page.click("Add a rule");
      await page.js(`{ const r = document.querySelector(".rule"); r.querySelector("[name=action]").value = "ask"; r.querySelector("[name=command]").value = "touch *"; }`);
      await page.click("Save");
      await page.see("Saved.");
      assert.deepEqual((await s.get("/api/projects"))[0].rules[0], { action: "ask", tool: "shell", command: "touch *", target: "" });
      await page.click("Memory");
      await page.click("New memory file");
      await page.type("#edit-dialog [name=file]", "topics/tone.md");
      await page.type("#edit-dialog [name=about]", "the tone");
      await page.type("#edit-dialog [name=text]", "Friendly.");
      await page.click("Save");
      await page.see("topics/tone.md");
      await page.click("New task");
      await page.type("[name=prompt]", "make it");
      await page.click("Start");
      await page.see("This project's rules want you to decide.");
      await page.see("Read: Memory of this project");
      await page.click("Always allow this");
      await page.see("Finished.");
      await page.until("the whole reply", `!!document.querySelector("#log .assistant") && !document.querySelector("#log [aria-live]")`);
      await page.until("its thinking", `document.querySelector(".thoughts:not([open]) .md")?.textContent.trim() === "I <b>wonder</b>"`);
      // Markdown becomes elements; markup, odd links and pictures stay text.
      assert.deepEqual(await page.js(`((a) => [a.querySelectorAll("li").length, a.querySelector("strong").textContent, [...a.querySelectorAll("a")].map((x) => [x.href, x.rel]), a.querySelector("pre code").textContent, a.querySelectorAll("img, i").length])(document.querySelector("#log .assistant"))`),
        [2, "one", [["https://example.com/a", "noopener noreferrer"]], "code <i>\n", 0]);
      assert.equal((await s.get("/api/projects"))[0].rules[0].command, "touch made");
      // The project gets a provider of its own, and gives it up again.
      const profile = async () => (await s.get("/api/projects"))[0].profile;
      await page.visit("project/site/settings");
      await page.see("The default, with the profile anthropic, as for every project");
      await label("Set openai as default for this project");
      await page.click("Use the one for every project");
      assert.ok((await s.get("/api/config")).config.default_profile === "anthropic");
      await page.see("as for every project");
      assert.equal(await profile(), "");
      await page.click("Tasks");
      await page.until("its task", `document.querySelector(".task-row .title")?.textContent === "make it"`);
      page.close();
    }),

    t.test("a new task without a limit of its project, and of another kind than usual", async () => {
      const s = await start({ ANTHROPIC_BASE_URL: (await fakeProvider(() => anthropic({ text: "ok" }))).url });
      assert.equal((await s.post("/api/projects", { id: "p", folder: s.workspace, kind: "explore", budget: { tokens: 5000000, cost: 3, minutes: 0 } })).status, 200);
      const page = await open(s.base);
      await page.visit("project/p/new");
      await page.until("the usual kind", `document.querySelector("#page [name=kind]")?.options[0].textContent === "The usual one (explore)"`);
      await page.js(`document.querySelector("#page [name=kind]").value = "-"`);
      await page.js(`[...document.querySelectorAll('[aria-label="Limit: Cost in $"] button')].find((b) => b.textContent === "No limit").click()`);
      await page.type("#page [name=prompt]", "do it");
      await page.click("Start");
      await page.until("its page", `location.hash.startsWith("#/task/")`);
      const [c] = await s.get("/api/chats");
      assert.deepEqual([c.kind, (await s.get(`/api/chats/${c.id}/events/0`)).task.budget], ["", { tokens: 5000000, cost: 0, minutes: 0 }]);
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
      await page.click("Edit");
      await page.type("#edit-dialog [name=text]", "changed my mind");
      await page.js(`document.querySelector("#edit-dialog button.main").click()`);
      await page.see("Not read yet: changed my mind");
      await page.click("Pause after this turn");
      await page.see("and pauses after this turn");
      await page.click("Don't pause after this turn");
      await page.until("it to go on", `!document.querySelector("#facts").textContent.includes("pauses after")`);
      await page.sure("Take back");
      await page.until("it to go", `!document.getElementById("unread").innerText.includes("never mind")`);
      await page.click("Blue");
      await page.see("You answered: Blue");
      await page.see("All painted.");
      await page.until("the subtask", `document.querySelector("#subtasks .task-row .title")?.textContent === "Helper"`);
      await page.click("Budget");
      await page.type("#edit-dialog [name=cost]", "5");
      await page.click("Save");
      await page.see("of $5");
      await page.click("Rename");
      await page.type("#edit-dialog [name=text]", "Painting");
      await page.click("Save");
      await page.until("the title", `document.getElementById("title").textContent === "Painting"`);
      page.close();
    }),

    t.test("a terminal of one's own", async () => {
      const s = await start({ PS1: "$ " });
      const page = await open(`${s.base}/#${s.id}`);
      await page.click("Jobs");
      await page.see("Nothing runs or ran");
      await page.click("Terminals");
      await page.see("No terminals.");
      await page.click("New terminal");
      await page.until("the prompt", `document.querySelector("#job-screen .xterm-rows")?.textContent.includes("$") && document.activeElement.getAttribute("aria-label")?.startsWith("Terminal bash")`);
      for (const c of "echo $((6*7))x") await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c });
      await page.enter();
      await page.until("the result", `[...document.querySelectorAll("#job-screen .xterm-rows > div")].some((l) => l.textContent.trim() === "42x")`);
      await page.sure("End bash");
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
      await page.click("MCP");
      await page.see("None yet.");
      const fill = async (name, url, auth) => {
        await page.type("#mcp-form [name=name]", name);
        await page.type("#mcp-form [name=url]", url);
        await page.js(`{ const e = document.querySelector("#mcp-form [name=auth]"); e.value = "${auth}"; e.dispatchEvent(new Event("change")); }`);
      };
      await fill("tokens", bearer.url, "bearer");
      await page.type("#mcp-form [name=token]", "wrong");
      await page.click("Add");
      await page.see("tokens refused the credentials.");
      await fill("signin", oauth.url, "oauth");
      await page.click("Add");
      await page.see("Open the sign-in page of signin");
      const link = await page.js(`document.querySelector("#servers a").href`);
      // The fake server agrees at once and sends the browser back to pleico.
      const { webSocketDebuggerUrl } = await (await fetch(`http://${endpoint()}/json/new?${encodeURIComponent(link)}`, { method: "PUT" })).json();
      assert.ok(webSocketDebuggerUrl);
      await page.see("2 tools: echo.item, fail");
      assert.equal(new URL(oauth.log.registrations[0].redirect_uris[0]).origin, s.base);
      // Changed: what is kept stays, but not for another address.
      await page.js(`document.querySelector('[aria-label="Edit tokens"]').click()`);
      await page.see("Edit tokens");
      assert.deepEqual(await page.js(`((f) => [f.name.value, f.name.readOnly, f.url.value, f.token.value, f.token.placeholder])(document.querySelector("#mcp-form").elements)`), ["tokens", true, bearer.url, "", "Stored. Empty: as it is"]);
      await shot(page, "mcp");
      await page.type("#mcp-form [name=url]", oauth.url);
      await page.click("Save");
      await page.see("Enter the token. The old one is only for the old address.");
      await page.type("#mcp-form [name=url]", bearer.url);
      await page.type("#mcp-form [name=token]", "sesame");
      await page.type("#mcp-form [name=description]", "Echoes");
      await page.click("Save");
      await page.see("For every project · Echoes");
      await page.see("Add a server");
      await page.until("its tools", `[...document.querySelectorAll("#servers .server")].find((x) => x.innerText.includes("tokens")).innerText.includes("2 tools")`);
      await page.sure("Remove tokens");
      await page.until("the server to go", `!document.getElementById("servers").innerText.includes("tokens")`);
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
