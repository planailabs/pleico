// `pleico local` as a service, and its update from the server. systemctl, launchctl and uname are small
// programs of this test's, which start and end the service as the real ones would: only its own process, and again if it ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bin, cleanups, pleico, sleep } from "./helpers.mjs";
import { laptop } from "./laptop.mjs";

/** What the fakes have in common: they read the service's file, start its program, and end it. */
const FAKE = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
const dir = import.meta.dirname, args = process.argv.slice(2), pid = dir + "/pid";
if (!process.env.KEEP) appendFileSync(dir + "/log", process.argv[1].split("/").pop() + " " + args.join(" ") + "\\n");
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
const stop = async () => {
  if (!existsSync(pid)) return false;
  // First who would start it again.
  try { process.kill(Number(readFileSync(dir + "/keeper", "utf8")), "SIGKILL"); } catch {}
  const p = Number(readFileSync(pid, "utf8"));
  try { process.kill(p, "SIGTERM"); } catch {}
  for (let i = 0; i < 100 && alive(p); i++) await new Promise((r) => setTimeout(r, 20));
  rmSync(pid);
  return true;
};
// This program again, as the one that keeps the service running until it ends with one of \`enough\`.
if (process.env.KEEP) {
  const { program, env, enough } = JSON.parse(process.env.KEEP), out = openSync(dir + "/serve.log", "a");
  const go = () => {
    appendFileSync(dir + "/starts", "x");
    const c = spawn(program[0], program.slice(1), { detached: true, stdio: ["ignore", out, out], env });
    c.on("error", () => process.exit(1));
    c.on("spawn", () => { writeFileSync(pid + ".new", String(c.pid)); renameSync(pid + ".new", pid); });
    c.on("exit", (code) => { if (enough.includes(code)) process.exit(0); setTimeout(go, 100); });
  };
  go();
  await new Promise(() => {});
}
const start = async (program, more, enough) => {
  const shell = dir + "/shell", env = { HOME: process.env.HOME, ...(existsSync(shell) ? { SHELL: shell } : {}), ...more };
  const k = spawn(process.execPath, [process.argv[1] + ".mjs"], { detached: true, stdio: "ignore", env: { KEEP: JSON.stringify({ program, env, enough }) } });
  writeFileSync(dir + "/keeper", String(k.pid));
  for (let i = 0; i < 200 && !existsSync(pid); i++) { if (k.exitCode !== null) process.exit(1); await new Promise((r) => setTimeout(r, 20)); }
  k.unref(); process.exit(0);
};
`;
const SYSTEMCTL = `${FAKE}
if (args.shift() !== "--user") process.exit(9);
const verb = args[0], file = (process.env.XDG_CONFIG_HOME || process.env.HOME + "/.config") + "/systemd/user/pleico-local.service";
if (verb !== "daemon-reload" && !existsSync(file)) { console.error("Unit pleico-local.service not found."); process.exit(5); }
if (verb === "stop" || verb === "restart") await stop();
if (verb === "restart") {
  const lines = readFileSync(file, "utf8").split("\\n"), word = (w) => JSON.parse(w).replaceAll("%%", "%");
  const env = Object.fromEntries(lines.filter((l) => l.startsWith("Environment=")).map((l) => { const kv = word(l.slice(12)), at = kv.indexOf("="); return [kv.slice(0, at), kv.slice(at + 1)]; }));
  const [, program, rest] = /^("(?:[^"\\\\]|\\\\.)*") (.*)$/.exec(lines.find((l) => l.startsWith("ExecStart=")).slice(10));
  start([word(program).replaceAll("$$", "$"), ...rest.split(" ")], env, lines.filter((l) => l.startsWith("RestartPreventExitStatus=")).map((l) => Number(l.split("=")[1])));
}`;
const LAUNCHCTL = `${FAKE}
if (args[0] === "bootout") { if (!(await stop())) { console.error("Boot-out failed: 3: No such process"); process.exit(3); } }
if (args[0] === "bootstrap") {
  if (existsSync(pid)) { console.error("Bootstrap failed: 5: Input/output error"); process.exit(5); }
  // The first try after a bootout often fails.
  if (existsSync(dir + "/busy")) { rmSync(dir + "/busy"); console.error("Bootstrap failed: 5: Input/output error"); process.exit(5); }
  const text = readFileSync(args[2], "utf8"), plain = (s) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"), strings = (s) => [...s.matchAll(/<string>([^<]*)<\\/string>/g)].map((m) => plain(m[1]));
  const env = Object.fromEntries([.../<key>EnvironmentVariables<\\/key><dict>(.*?)<\\/dict>/.exec(text)[1].matchAll(/<key>([^<]*)<\\/key><string>([^<]*)<\\/string>/g)].map((m) => [plain(m[1]), plain(m[2])]));
  start(strings(/<array>(.*?)<\\/array>/.exec(text)[1]), env, /<key>KeepAlive<\\/key><dict><key>SuccessfulExit<\\/key><false\\/><\\/dict>/.test(text) ? [0] : []);
}`;

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** A laptop with a pleico of its own that can be replaced, and the fakes in front of its PATH. */
async function machine(steps = ["ok"], system = "Linux x86_64") {
  const s = await laptop(steps), fakes = path.join(s.root, "fakes"), me = path.join(s.home, "bin & %h/pleico");
  mkdirSync(fakes); mkdirSync(path.dirname(me));
  const fake = (name, text) => { writeFileSync(path.join(fakes, `${name}.mjs`), text); writeFileSync(path.join(fakes, name), `#!${process.execPath}\nprocess.argv[1] = ${JSON.stringify(path.join(fakes, name))}; import(${JSON.stringify(path.join(fakes, `${name}.mjs`))});\n`); chmodSync(path.join(fakes, name), 0o755); };
  fake("systemctl", SYSTEMCTL); fake("launchctl", LAUNCHCTL); fake("uname", `console.log(${JSON.stringify(system)});`);
  copyFileSync(bin, me); chmodSync(me, 0o755);
  const env = { HOME: s.home, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", PLEICO_DATA: "", TMPDIR: path.join(s.home, "tmp"), PATH: `${fakes}:${process.env.PATH}`, PLEICO_CONNECT_MS: "8000" };
  const run = (args, { input = "", ...more } = {}) => new Promise((resolve) => {
    const c = spawn(me, ["local", ...args], { env: { ...env, ...more } });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; });
    c.stdin.on("error", () => {}); c.stdin.end(input);
    c.on("close", (code) => resolve({ code, out, err }));
  });
  const pid = () => (existsSync(path.join(fakes, "pid")) ? Number(readFileSync(path.join(fakes, "pid"), "utf8")) : 0);
  cleanups.push(() => { try { process.kill(Number(readFileSync(path.join(fakes, "keeper"), "utf8")), "SIGKILL"); } catch { /* there was none */ } if (pid()) try { process.kill(pid(), "SIGKILL"); } catch { /* gone */ } });
  const log = () => (existsSync(path.join(fakes, "log")) ? readFileSync(path.join(fakes, "log"), "utf8") : "").trim().split("\n");
  /** Has the server offer a file for this system. */
  const name = { "Linux x86_64": "pleico-x86_64-linux", "Darwin arm64": "pleico-aarch64-macos", "Darwin x86_64": "pleico-x86_64-macos" }[system];
  const offer = (write, sum) => {
    const dir = path.join(s.state, "downloads"), file = path.join(dir, name);
    mkdirSync(dir, { recursive: true });
    write(file);
    writeFileSync(path.join(dir, "SHA256SUMS"), `${"0".repeat(64)}  other-${name}\n${sum ?? sha(file)}  ${name}\n`);
    writeFileSync(path.join(dir, "VERSION"), "v2\n");
    return sha(file);
  };
  return { ...s, me, fakes, run, pid, log, offer, mac: system.startsWith("Darwin"), beside: () => readdirSync(path.dirname(me)) };
}
/** The same program with another digest. One that Nix built has its version inside. */
const another = (file) => {
  const b = readFileSync(bin), at = b.indexOf(/0\.1\.0-[0-9a-f]{12}/.exec(b.toString("latin1"))?.[0] ?? "\0nothing\0");
  if (at > 0) b.write("0.1.0-ffffffffffff", at, "latin1");
  writeFileSync(file, b);
  appendFileSync(file, "more");
};
const script = (text) => (file) => writeFileSync(file, `#!${process.execPath}\nconst verb = process.argv[3];\n${text}\n`);
const lives = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("installed as a service, stopped and removed", { concurrency: true }, async (t) => {
  await Promise.all(["Linux x86_64", "Darwin arm64"].map((system) => t.test(system, async () => {
    const s = await machine(["ok"], system), file = path.join(s.home, s.mac ? "Library/LaunchAgents/io.pleico.local.plist" : ".config/systemd/user/pleico-local.service");
    assert.match((await s.run(["install"])).err, /isn't connected to a pleico/);
    assert.ok(!existsSync(file));
    await s.login();
    const r = await s.run(["install"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /Installed and connected/);
    assert.match(readFileSync(file, "utf8"), s.mac ? /AbandonProcessGroup<\/key><true/ : /^KillMode=process$/m);
    if (!s.mac) assert.deepEqual(s.log(), ["systemctl --user daemon-reload", "systemctl --user enable pleico-local.service", "systemctl --user restart pleico-local.service"]);
    assert.equal((await s.run(["status"])).code, 0);
    // A task's commands have what the shell had.
    await s.ends(await s.task("go"));
    const first = s.pid();
    if (s.mac) writeFileSync(path.join(s.fakes, "busy"), "");
    assert.equal((await s.run(["install"])).code, 0, "again, it starts anew");
    assert.ok(!lives(first) && lives(s.pid()));
    const now = s.pid();
    assert.match((await s.run(["stop"])).err, /Stopped/);
    assert.ok(!lives(now));
    assert.equal((await s.run(["uninstall"])).code, 0);
    assert.ok(!existsSync(file) && existsSync(s.config));
    assert.match((await s.run(["uninstall"])).err, /isn't installed/);
    assert.match((await s.run(["stop"])).err, /doesn't run/);
    assert.equal((await s.run(["uninstall", "--forget"])).code, 0);
    assert.ok(!existsSync(s.config) && existsSync(s.far) && existsSync(s.me));
  })));
});

test("the service has the login shell's PATH, comes back when it dies, and gives up when its token is refused", { concurrency: true }, async (t) => {
  await Promise.all(["Linux x86_64", "Darwin arm64"].map((system) => t.test(system, async () => {
    const s = await machine([["shell", { script: "echo \"at $PATH\"; command -v bash" }], "ok"], system), shell = path.join(s.fakes, "shell"), starts = () => readFileSync(path.join(s.fakes, "starts"), "utf8").length;
    writeFileSync(shell, `#!/usr/bin/env bash\n[ "$1 $2" = "-l -c" ] || exit 9\necho Welcome\nexport PATH="/new tools:$PATH"\neval "$3"\n`); chmodSync(shell, 0o755);
    await s.login();
    const r = await s.run(["install"]);
    assert.equal(r.code, 0, r.err);
    await s.ends(await s.task("go"));
    assert.ok(s.results[1].startsWith(`at /new tools:${s.fakes}:`), s.results[1]);
    // One that dies is started again.
    const first = s.pid(), begun = starts();
    process.kill(first, "SIGKILL");
    for (let i = 0; i < 200 && (s.pid() === first || (await s.run(["status"])).code); i++) await sleep(30);
    assert.equal(starts(), begun + 1);
    // One whose token isn't good any more isn't.
    const token = (await pleico(s.state, ["machine", "renew", "laptop"])).out.trim(), last = s.pid();
    for (let i = 0; i < 300 && lives(last); i++) await sleep(30);
    await sleep(500);
    assert.deepEqual([lives(last), s.pid(), starts()], [false, last, begun + 1]);
    assert.match(readFileSync(path.join(s.fakes, "serve.log"), "utf8"), /takes a new one/);
    // Until it gets another.
    const again = await s.run(["login"], { input: token });
    assert.equal(again.code, 0, again.err);
    assert.match(again.err, /The service runs again/);
    assert.equal((await s.run(["status"])).code, 0);
  })));
});

test("stop ends a `serve` that was started by hand, and install doesn't start a second one", async () => {
  const s = await machine();
  await s.login();
  const serving = await s.serve();
  assert.match((await s.run(["install"])).err, /runs already; end it with/);
  assert.equal((await s.run(["stop"])).code, 0);
  for (let i = 0; i < 100 && serving.code() === null; i++) await sleep(20);
  assert.equal((await s.run(["status"])).code, 3);
});

test("the server's files: who gets them, and what the page is told", async () => {
  const s = await machine(), ask = (name, headers = {}) => fetch(`${s.base}/download/${name}`, { headers });
  assert.deepEqual((await s.get("/api/machines/files")).files, []);
  assert.equal((await ask("SHA256SUMS")).status, 404);
  const sum = s.offer(another), files = await s.get("/api/machines/files");
  assert.deepEqual([files.files, files.files_version, files.building, files.problem], [[{ name: "pleico-x86_64-linux", system: "Linux on x86-64", sum }], "v2", false, ""]);
  const got = await ask("pleico-x86_64-linux");
  assert.equal(createHash("sha256").update(Buffer.from(await got.arrayBuffer())).digest("hex"), sum);
  for (const no of ["VERSION", "..%2Fpleico.db", "pleico-aarch64-linux", "pleico.db"]) assert.notEqual((await ask(no)).status, 200, no);
  assert.equal((await pleico(s.state, ["passwd"], { input: "correct horse\n" })).code, 0);
  assert.equal((await ask("SHA256SUMS")).status, 401);
  assert.equal((await ask("SHA256SUMS", { authorization: "Bearer machine_wrong" })).status, 401);
  assert.equal((await ask("SHA256SUMS", { authorization: `Bearer ${s.token}` })).status, 200);
  const cookie = (await fetch(`${s.base}/api/login`, { method: "POST", headers: { "x-pleico": "1" }, body: JSON.stringify({ password: "correct horse" }) })).headers.get("set-cookie").split(";")[0];
  assert.equal((await ask("SHA256SUMS", { cookie })).status, 200);
});

test("the user's own build for another system is offered, and an Intel Mac updates to it", async () => {
  const s = await machine(["ok"], "Darwin x86_64"), dir = path.join(s.state, "local"), file = path.join(dir, "pleico-x86_64-macos");
  await s.login();
  assert.match((await s.run(["update"])).err, /no such file for other machines/);
  mkdirSync(dir); another(file); writeFileSync(path.join(dir, "notes.txt"), "x"); mkdirSync(path.join(dir, "pleico-x-folder"));
  const [f, ...rest] = (await s.get("/api/machines/files")).files;
  assert.deepEqual([f, rest], [{ name: "pleico-x86_64-macos", system: "x86_64-macos, your own build", sum: sha(file) }, []]);
  const r = await s.run(["update"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(sha(s.me), f.sum);
  // One that is replaced has another sum at once.
  copyFileSync(bin, file);
  assert.equal((await s.get("/api/machines/files")).files[0].sum, sha(file));
  assert.equal((await fetch(`${s.base}/download/notes.txt`)).status, 404);
});

test("building them is started from the page, and what goes wrong is said", async () => {
  // A Nix that writes down what it is asked for, and first fails.
  const s = await laptop([]), nix = path.join(s.root, "nix-here");
  const { start } = await import("./helpers.mjs");
  mkdirSync(nix);
  writeFileSync(path.join(nix, "nix"), `#!${process.execPath}\nconst fs = require("fs"), a = process.argv.slice(2), out = a[a.indexOf("--out-link") + 1];\nfs.writeFileSync(${JSON.stringify(path.join(nix, "asked"))}, a.join(" "));\nif (!fs.existsSync(${JSON.stringify(path.join(nix, "good"))})) { console.error("error: no luck"); process.exit(1); }\nsetTimeout(() => { fs.mkdirSync(out); fs.writeFileSync(out + "/pleico-x86_64-linux", "x"); fs.writeFileSync(out + "/SHA256SUMS", "${"a".repeat(64)}  pleico-x86_64-linux\\n"); }, 400);\n`);
  chmodSync(path.join(nix, "nix"), 0o755);
  const b = await start({ PATH: `${nix}:${process.env.PATH}` });
  const over = async () => { for (let i = 0; i < 200; i++) { const f = await b.get("/api/machines/files"); if (!f.building) return f; await sleep(30); } assert.fail("still building"); };
  assert.equal((await b.post("/api/machines/build")).status, 200);
  assert.match((await over()).problem, /the build failed: error: no luck/);
  assert.match(readFileSync(path.join(nix, "asked"), "utf8"), /build \S+#downloads .*--out-link \S+state\/downloads$/);
  writeFileSync(path.join(nix, "good"), "");
  assert.equal((await b.post("/api/machines/build")).status, 200);
  assert.match((await b.post("/api/machines/build")).error, /being built already/);
  const f = await over();
  assert.deepEqual([f.files.length, f.problem], [1, ""]);
});

test("an update: checked, tried, put in place, and undone if it doesn't connect", { concurrency: true }, async (t) => {
  await Promise.all([
    ...["Linux x86_64", "Darwin arm64"].map((system) => t.test(`to a good one, while a command runs, on ${system}`, async () => {
      const s = await machine([["shell", { script: "echo x >> ran; while [ ! -e go ]; do sleep 0.05; done; echo LATE" }], "ok"], system);
      await s.login();
      assert.match((await s.run(["update"])).err, /no such file for other machines/);
      assert.equal((await s.run(["install"])).code, 0);
      const task = await s.task("go"), before = s.pid(), old = sha(s.me);
      for (let i = 0; i < 200 && !existsSync(path.join(s.folder, "ran")); i++) await sleep(30);
      s.offer((f) => copyFileSync(bin, f));
      assert.match((await s.run(["update"])).err, /already/);
      assert.equal(s.pid(), before);
      const sum = s.offer(another), r = await s.run(["update"]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /Updated to \S+, and connected/);
      assert.equal(sha(s.me), sum);
      assert.notEqual(sum, old);
      assert.ok(!lives(before) && lives(s.pid()));
      assert.deepEqual(s.beside(), ["pleico"]);
      // The server has another version now, and both sides say so.
      const [m] = await s.get("/api/machines");
      assert.deepEqual([m.other_version, m.here], [true, true]);
      assert.match((await s.run(["status"])).out, /The server has another version/);
      assert.match((await pleico(s.state, ["machine", "list"])).out, /isn't this server's/);
      writeFileSync(path.join(s.folder, "go"), "");
      await s.ends(task);
      assert.match(s.results[1], /LATE[^]*exit status 0/);
      assert.equal(readFileSync(path.join(s.folder, "ran"), "utf8"), "x\n");
    })),

    t.test("to bad ones: the old one stays, or comes back", async () => {
      const s = await machine();
      await s.login();
      assert.equal((await s.run(["install"])).code, 0);
      const old = sha(s.me), before = s.pid(), same = () => { assert.equal(sha(s.me), old); assert.deepEqual(s.beside(), ["pleico"]); };
      s.offer(another, "a".repeat(64));
      assert.match((await s.run(["update"])).err, /its SHA-256 is another/);
      same();
      s.offer(script(`if (verb === "smoke") { console.error("broken inside"); process.exit(3); }`));
      assert.match((await s.run(["update"])).err, /doesn't work here[^]*broken inside/);
      same();
      assert.equal(s.pid(), before, "it wasn't even stopped");
      s.offer(script(`if (verb === "smoke") console.log("v9"); else setTimeout(() => {}, 60000);`));
      const r = await s.run(["update"], { PLEICO_CONNECT_MS: "700" });
      assert.equal(r.code, 1);
      assert.match(r.err, /the old one is back: it didn't reach the server/);
      same();
      for (let i = 0; i < 100 && (await s.run(["status"])).code; i++) await sleep(50);
      assert.equal((await s.run(["status"])).code, 0);
    }),
  ]);
});
