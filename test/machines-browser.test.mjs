// The page for the user's other machines: connecting one, its folders and secrets, and tasks that work there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bin, sleep } from "./helpers.mjs";
import { open, skip } from "./cdp.mjs";
import { laptop } from "./laptop.mjs";

/** For looking at the pages: PLEICO_SHOTS names a folder. */
async function shots(page, name) {
  if (!process.env.PLEICO_SHOTS) return;
  for (const [size, width] of [["wide", 1280], ["narrow", 390]]) {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(150);
    const { data } = await page.send("Page.captureScreenshot", { captureBeyondViewport: true });
    writeFileSync(path.join(process.env.PLEICO_SHOTS, `${name}-${size}.png`), Buffer.from(data, "base64"));
    assert.ok(await page.js("document.documentElement.scrollWidth <= innerWidth"), `${name} is wider than a ${size} window`);
  }
  await page.send("Emulation.clearDeviceMetricsOverride");
}
const label = (text) => `document.querySelector('[aria-label="${text}"]')`;
const pick = (page, field, value) => page.js(`{ const e = document.querySelector("${field}"); e.value = "${value}"; e.dispatchEvent(new Event("change", { bubbles: true })); }`);
const sees = (page, text) => page.js(`document.body.innerText.includes(${JSON.stringify(text)})`);

test("machines in the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("add one with the commands to run there, renew, remove, and the switch for secrets", async () => {
      const s = await laptop([]), page = await open(s.base);
      await page.visit("settings/machines");
      await page.see("never connected yet");
      await page.see("There are no files for other machines yet");
      await page.click("Add a machine");
      await page.type("#edit-fields [name=name]", "Bad Name");
      await page.click("Add");
      await page.see("lowercase letters, digits and dashes");
      await page.type("#edit-fields [name=name]", "desk");
      await page.click("Add");
      await page.see("Connect desk");
      const token = await page.js(`document.querySelector(".setup pre").textContent`);
      assert.match(token, /^machine_[0-9a-f]{48}$/);
      assert.ok(await sees(page, `pleico local login '${s.base}'`));
      await shots(page, "add");
      await page.click("Done");
      assert.ok(!(await sees(page, token)));

      // With files on the server, one command fetches the right one, checks it and logs in. It really does.
      const dir = path.join(s.state, "downloads"), file = path.join(dir, "pleico-x86_64-linux");
      mkdirSync(dir); copyFileSync(bin, file);
      const sum = execFileSync("sha256sum", [file], { encoding: "utf8" }).slice(0, 64);
      writeFileSync(path.join(dir, "SHA256SUMS"), `${sum}  pleico-x86_64-linux\n${"b".repeat(64)}  pleico-aarch64-macos\n`);
      writeFileSync(path.join(dir, "pleico-aarch64-macos"), "x");
      writeFileSync(path.join(dir, "VERSION"), "0.0-old\n");
      await page.js(`${label("New token for desk")}.click()`);
      await page.click("Make a new one");
      await page.see("the old one has stopped working");
      await page.see("so they are older or newer");
      await page.click("Done");
      await page.js(`${label("Remove desk")}.click()`);
      await page.click("Remove it");
      await page.until("desk to be gone", `!${label("Remove desk")}`);
      await page.click("Add a machine");
      await page.type("#edit-fields [name=name]", "desk");
      await page.click("Add");
      await page.see("Connect desk");
      const mine = await page.js(`document.querySelector(".setup pre").textContent`), command = await page.js(`document.querySelectorAll(".setup pre")[1].textContent`);
      assert.ok(command.includes(sum) && command.includes("sha256sum -c"));
      await pick(page, ".setup select", 1);
      assert.match(await page.js(`document.querySelectorAll(".setup pre")[1].textContent`), /pleico-aarch64-macos'[^]*shasum -a 256 -c/);
      await shots(page, "add-files");
      if (process.platform === "linux" && existsSync("/bin/sh")) {
        const home = path.join(s.root, "desk home"), curl = path.join(s.root, "curl-here");
        mkdirSync(home); mkdirSync(curl);
        // Not every place that runs this has curl; what it is told to do is what counts.
        writeFileSync(path.join(curl, "curl"), `#!${process.execPath}\nconst a = process.argv.slice(2), fs = require("fs"), h = /header = "Authorization: (Bearer \\S+)"/.exec(fs.readFileSync(0, "utf8"))[1];\nfetch(a.at(-1), { headers: { authorization: h } }).then(async (r) => { if (!r.ok) process.exit(22); fs.writeFileSync(a[a.indexOf("-o") + 1], Buffer.from(await r.arrayBuffer())); });\n`);
        chmodSync(path.join(curl, "curl"), 0o755);
        const r = await new Promise((done) => {
          const c = spawn("bash", ["-c", command], { cwd: home, env: { PATH: `${curl}:${process.env.PATH}`, HOME: home, TMPDIR: home } });
          let err = "";
          c.stderr.on("data", (d) => { err += d; }); c.stdout.on("data", (d) => { err += d; });
          c.stdin.end(`${mine}\n`);
          c.on("close", (code) => done({ code, err }));
        });
        assert.equal(r.code, 0, r.err);
        assert.match(r.err, /pleico.new: OK[^]*Connected as desk/);
        assert.equal(JSON.parse(readFileSync(path.join(home, ".config/pleico-local/config.json"), "utf8")).token, mine);
      }

      await s.login(); await s.serve();
      await page.visit("project/p/machines");
      await page.see("laptop, connected");
      await page.see(s.folder);
      await shots(page, "folders");
      await page.js(`${label("Send the secrets of p to laptop")}.click()`);
      await page.see("so whatever runs there can read them");
      assert.equal((await s.get("/api/machines")).find((m) => m.name === "laptop").checkouts[0].secrets, true);
      await page.visit("settings/machines");
      await page.until("the switch", `${label("Send the secrets of p to laptop")}?.checked`);
      await shots(page, "list");
      page.close();
    }),

    t.test("a task that works there: chosen in the form, shown in lists, a terminal in its folder, and away", async () => {
      const s = await laptop((b, n) => (JSON.stringify(b).includes("HOLD") && n === 0 ? ["shell", { script: "echo held" }] : "All done."), { env: { PS1: "$ " } });
      await s.login(); await s.serve();
      const page = await open(s.base);
      await page.visit("project/p/new");
      await page.until("the machines", `document.querySelector("[name=machine]")?.checkVisibility()`);
      await pick(page, "[name=machine]", "laptop");
      await page.type("[name=prompt]", "look around");
      await shots(page, "new");
      await page.click("Start");
      await page.see(`In ${s.folder} on laptop`);
      const id = await page.js(`location.hash.split("/")[2]`);
      await s.ends(id);
      await page.visit(`task/${id}/terminals`);
      await page.click("New terminal");
      const lines = `(() => { const b = document.querySelector("#job-screen > div")?.terminal?.buffer.active; return Array.from({ length: b?.length ?? 0 }, (_, i) => b.getLine(i).translateToString(true).trimEnd()).join("\\n"); })()`;
      await page.until("the shell", `document.activeElement.getAttribute("aria-label")?.startsWith("Terminal bash") && ${lines}.includes("$")`);
      await page.send("Input.insertText", { text: "pwd | tr a-z A-Z" });
      await page.enter();
      await page.until("its folder", `${lines}.replaceAll("\\n", "").includes(${JSON.stringify(s.folder.toUpperCase())})`);
      await shots(page, "terminal");
      // It has gone; what it printed stays, and the page says why nothing happens.
      await s.down();
      s.serverDb("UPDATE machines SET seen = 1");
      await page.see("running, but laptop is away");
      const held = await s.task("HOLD");
      await page.visit(`task/${held}`);
      await page.see("waits for laptop, which is away");
      await shots(page, "away");
      await page.visit("project/p/tasks");
      await page.see("waits for laptop, which is away");
      await page.see("on laptop");
      await shots(page, "tasks");
      await s.serve();
      await page.visit(`task/${held}`);
      await s.ends(held);
      await page.see("All done.");
      page.close();
    }),

    t.test("cron entries and triggers for a machine", async () => {
      const s = await laptop([]);
      await s.login();
      const page = await open(s.base);
      await page.visit("project/p/cron");
      await page.click("New cron entry");
      await page.type("#edit-fields [name=title]", "Nightly");
      await page.type("#edit-fields [name=prompt]", "look");
      await page.type("#edit-fields [name=tz]", "UTC");
      await pick(page, "#edit-fields [name=machine]", "laptop");
      await page.click("Save");
      await page.until("it is kept", `!document.querySelector("dialog[open]")`);
      const p = async () => (await s.get("/api/automation")).find((p) => p.id === "p");
      assert.equal((await p()).crons[0].def.machine, "laptop");
      await page.js(`${label("Edit Nightly")}.click()`);
      await pick(page, "#edit-fields [name=machine]", "");
      await page.click("Save");
      await page.until("it is kept", `!document.querySelector("dialog[open]")`);
      assert.ok(!("machine" in (await p()).crons[0].def));
      page.close();
    }),
  ]);
});
