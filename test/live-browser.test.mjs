// Terminals and logs in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { anthropic, cleanups, fakeProvider, isReview, listen, sleep, start, verdict } from "./helpers.mjs";
import { open, skip } from "./cdp.mjs";

/** Stands between the browser and pleico, to cut the line. */
async function wire(s) {
  const sockets = new Set(), to = Number(new URL(s.base).port);
  let down = false;
  const server = net.createServer((a) => {
    if (down) return a.destroy();
    const b = net.connect(to, "127.0.0.1");
    for (const x of [a, b]) { sockets.add(x); x.on("close", () => { sockets.delete(x); a.destroy(); b.destroy(); }); x.on("error", () => {}); }
    a.pipe(b).pipe(a);
  });
  const port = await listen(server);
  cleanups.push(() => { for (const x of sockets) x.destroy(); server.close(); });
  return { base: `http://127.0.0.1:${port}`, cut: () => { down = true; for (const x of sockets) x.destroy(); }, mend: () => { down = false; } };
}

const TERM = `document.querySelector("#job-screen > div").terminal`;
/** All lines a terminal has, with those scrolled away. */
const LINES = `(() => { const b = document.querySelector("#job-screen > div")?.terminal?.buffer.active; return Array.from({ length: b?.length ?? 0 }, (_, i) => b.getLine(i).translateToString(true).trimEnd()); })()`;
const focused = `document.activeElement.getAttribute("aria-label") ?? ""`;
/** Text and the enter key, let go again: until then the terminal takes no text that isn't from a key. */
const enter = async (page) => { await page.enter(); await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }); };
const write = async (page, text) => { await page.send("Input.insertText", { text }); await enter(page); };
const key = async (page, key, more = {}) => { for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key, code: key, ...more }); };

/** A terminal of one's own with a plain prompt. */
async function terminal(s, base = s.base) {
  const page = await open(base);
  await page.visit(`task/${s.id}/terminals`);
  await page.click("New terminal");
  await page.until("the terminal", `(${focused}).startsWith("Terminal bash") && ${LINES}.join("").includes("$")`);
  await write(page, "PS1='> '; printf '\\033[H\\033[2J\\033[3J'");
  await page.until("a plain prompt", `${LINES}[0] === ">"`);
  return page;
}

test("jobs in the page", { concurrency: true, skip }, async (t) => {
  await Promise.all([
    t.test("a terminal has colours, takes the window's size, runs full-screen programs, and can be left", async () => {
      const s = await start({}), page = await terminal(s);
      await write(page, "printf '\\033[31mr%sd\\033[0m\\n' e");
      // Without a fixed-width font each letter may have a span of its own.
      await page.until("red text", `[...document.querySelectorAll("#job-screen .xterm-rows > div")].some((row) => [...row.querySelectorAll(".xterm-fg-1")].map((e) => e.textContent).join("") === "red")`);
      const [red, plain] = await page.js(`[".xterm-fg-1", "span:not(.xterm-fg-1)"].map((q) => getComputedStyle(document.querySelector("#job-screen .xterm-rows " + q)).color)`);
      assert.notEqual(red, plain);

      const size = `${TERM}.rows + " " + ${TERM}.cols`, before = await page.js(size);
      await page.js(`{ const p = document.querySelector("#job-screen .terminal"); p.style.width = "500px"; p.style.height = "300px"; }`);
      await page.until("a smaller terminal", `(${size}) !== ${JSON.stringify(before)}`);
      const now = await page.js(size);
      const [job] = await s.get(`/api/chats/${s.id}/jobs`);
      for (let i = 0; ; i++) { const j = await s.get(`/api/jobs/${job.id}`); if (`${j.rows} ${j.cols}` === now) break; assert.ok(i < 100, `still ${j.rows} ${j.cols}`); await sleep(30); }
      assert.ok(await page.js(`(() => { const r = (q) => document.querySelector("#job-screen " + q).getBoundingClientRect(), a = r(".terminal"), b = r(".xterm-screen"); return b.right <= a.right && b.bottom <= a.bottom; })()`), "no column or row is cut off");
      await write(page, "stty size");
      await page.until("the size in the shell", `${LINES}.includes(${JSON.stringify(now)})`);

      // As an editor does it: another screen, the cursor anywhere, arrows that count, and back.
      await write(page, "printf '\\033[?1049h\\033[?1h\\033[2J\\033[3;5Hhe%s' re; stty -echo raw; dd bs=1 count=3 2>/dev/null | od -c; stty sane; printf '\\033[?1l\\033[4;1H%s' 'any key'; read -n1; printf '\\033[?1049l'");
      await page.until("the other screen", `${TERM}.buffer.active.type === "alternate" && ${LINES}[2] === "    here"`);
      await key(page, "ArrowUp", { windowsVirtualKeyCode: 38 });
      await page.until("the key", `/033 +O +A/.test(${LINES}.join("\\n"))`);
      await page.send("Input.insertText", { text: "q" });
      await page.until("the first screen", `${TERM}.buffer.active.type === "normal" && ${LINES}.includes("red")`);

      // Pasted as one, so that the shell doesn't run the lines one by one.
      await page.js(`{ const d = new DataTransfer(); d.setData("text/plain", "echo o$((1))ne\\necho t$((2))wo"); ${TERM}.textarea.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true })); }`);
      await enter(page);
      await page.until("both lines", `/o1ne[^]*t2wo/.test(${LINES}.join("\\n"))`);

      await page.click("For screen readers");
      await page.until("lines that can be read out", `document.querySelector("#job-screen .xterm-accessibility-tree")?.textContent.includes("t2wo")`);
      await page.click("For screen readers");
      await page.js(`${TERM}.focus()`);
      assert.match(await page.js(focused), /^Terminal bash.*Shift and Tab leaves it/);
      await key(page, "Tab", { windowsVirtualKeyCode: 9, modifiers: 8 });
      await page.until("somewhere else", `!document.querySelector("#job-screen").contains(document.activeElement)`);
      page.close();
    }),

    t.test("after a lost connection it goes on without anything twice, and a new window sees the same", async () => {
      const s = await start({}), w = await wire(s), page = await terminal(s, w.base);
      await write(page, "for i in $(seq 200); do echo line-$i; done");
      await page.until("the lines", `${LINES}.includes("line-200")`);
      const [job] = await s.get(`/api/chats/${s.id}/jobs`);
      w.cut();
      await page.see("the connection is lost");
      // It asks the terminal where the cursor is; that answer belongs to nobody who comes later.
      await s.post(`/api/jobs/${job.id}/input`, { text: "echo mean$((40+2))while; printf '\\033[6n'\r" });
      await sleep(300);
      w.mend();
      await page.until("what came meanwhile", `${LINES}.includes("mean42while")`);
      await write(page, "echo af$((1))ter");
      await page.until("what comes after", `${LINES}.includes("af1ter")`);
      const lines = await page.js(LINES);
      for (const l of ["line-1", "line-200", "mean42while", "af1ter"]) assert.equal(lines.filter((x) => x === l).length, 1, l);
      assert.ok(!lines.some((l) => /;\d+R/.test(l)), "an old question wasn't answered again");
      const other = await open(`${s.base}/#/task/${s.id}/terminals`);
      await other.click("Show");
      await other.until("the same", `${LINES}.includes("af1ter")`);
      assert.deepEqual((await other.js(LINES)).filter((l) => l.startsWith("line-")).length, 200);
      other.close();

      await page.js(`document.querySelector('[aria-label="End bash"]').click()`);
      await page.until("the end", `/bash: (killed|exit)/.test(document.getElementById("job-title").textContent)`);
      page.close();
    }),

    t.test("a terminal that floods can be stopped, and leaves the page alive", async () => {
      const s = await start({}), page = await terminal(s);
      await write(page, "yes 'words that fill the screen'");
      await page.until("the flood", `${LINES}.filter((l) => l.startsWith("words")).length > 200`);
      await key(page, "c", { windowsVirtualKeyCode: 67, modifiers: 2 });
      await page.until("the prompt", `${LINES}.findLast((l) => l) === ">"`);
      await write(page, "echo al$((1))ive");
      await page.until("an answer", `${LINES}.includes("al1ive")`);
      // Leaving the page ends the connection.
      await page.visit("inbox");
      page.close();
    }),

    t.test("a job's log grows while it runs, in colour, with what came earlier on demand", async () => {
      const p = await fakeProvider((body) => {
        if (isReview(body)) return verdict("allow");
        return JSON.stringify(body.messages).includes("tool_result") ? anthropic({ text: "started" }) : anthropic({ tool: { name: "job_start", input: { script: "seq -f 'l%g' 2500; printf '\\033[1;32mgood\\033[0m <b>\\n'; read x; echo got $x; read x" } } });
      });
      const s = await start({ ANTHROPIC_BASE_URL: p.url });
      await s.say("go");
      await s.idle();
      const page = await open(`${s.base}/#/task/${s.id}/jobs`), log = `document.querySelector("#job-screen pre")`;
      await page.click("Show");
      await page.until("the log", `${log}?.textContent.includes("good <b>")`);
      assert.deepEqual(await page.js(`(() => { const g = [...${log}.querySelectorAll("span")].find((e) => e.textContent === "good"); return [g.className, g.style.color !== "", ${log}.textContent.split("\\n")[0]]; })()`), ["bold", true, "l1502"]);
      await page.click("Show earlier lines");
      await page.until("earlier lines", `${log}.textContent.startsWith("l502\\n")`);
      await page.click("Show earlier lines");
      await page.until("all lines", `${log}.textContent.startsWith("l1\\n") && ${log}.textContent.split("\\n").length === 2502`);
      await page.until("no more of them", `![...document.querySelectorAll("button")].some((b) => b.textContent === "Show earlier lines" && b.checkVisibility())`);
      const [job] = await s.get(`/api/chats/${s.id}/jobs`);
      await s.post(`/api/jobs/${job.id}/input`, { text: "news\n" });
      await page.until("a new line", `${log}.textContent.endsWith("got news\\n")`);
      await s.post(`/api/jobs/${job.id}/input`, { text: "\n" });
      await page.until("the end", `/: exit status/.test(document.getElementById("job-title").textContent)`);
      page.close();
    }),
  ]);
});
