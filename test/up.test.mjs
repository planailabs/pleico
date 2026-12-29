// The supervisor: restarts a crashed server and goes back from a release that doesn't start.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, readlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const bin = path.resolve(process.env.PLEICO_BIN ?? assert.fail("set PLEICO_BIN to a built pleico"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("crash, bad release, rollback, clean exit", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-up-"));
  const releases = path.join(root, "releases");
  const release = (name, script) => {
    mkdirSync(path.join(releases, name, "bin"), { recursive: true });
    writeFileSync(path.join(releases, name, "bin/pleico"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };
  const point = (link, name) => { symlinkSync(path.join(releases, name), path.join(releases, "tmp")); renameSync(path.join(releases, "tmp"), path.join(releases, link)); };
  // Each start of the good server leaves its pid. Its Claude service just waits.
  release("good", `[ "$1" = claude-service ] && exec sleep 1000\necho $$ >> ${root}/starts\nexec ${bin} "$@"`);
  release("bad", "exit 1");
  point("current", "good");
  const port = await new Promise((r) => { const s = http.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const up = spawn(bin, ["up"], { env: { PATH: process.env.PATH, HOME: root, PLEICO_DATA: root, PLEICO_PORT: String(port), PLEICO_SHARE: path.resolve(import.meta.dirname, "..") }, stdio: "ignore" });
  const answers = async () => { try { return (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000), headers: { connection: "close" } })).ok; } catch { return false; } };
  const becomes = async (want, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await answers()) === want) return; assert.fail(`the server never became ${want ? "healthy" : "unreachable"}`); };
  const starts = () => readFileSync(path.join(root, "starts"), "utf8").trim().split("\n").map(Number);
  try {
    await becomes(true, 5000);
    await sleep(500);
    process.kill(starts()[0], "SIGKILL");
    await becomes(false, 2000);
    await becomes(true, 5000);
    assert.equal(starts().length, 2);
    await sleep(500);
    point("previous", "good");
    point("current", "bad");
    writeFileSync(path.join(root, "restart"), "");
    // A release that exits at once is replaced too fast to notice an outage, so look at the link.
    const current = () => readlinkSync(path.join(releases, "current"));
    for (let i = 0; i < 300 && current().endsWith("bad"); i++) await sleep(100);
    assert.equal(current(), path.join(releases, "good"));
    for (let i = 0; i < 50 && starts().length < 3; i++) await sleep(100);
    assert.equal(starts().length, 3);
    await becomes(true, 5000);
    await sleep(500);
    assert.equal(up.exitCode, null);
    up.kill("SIGTERM");
    for (let i = 0; i < 80 && up.exitCode === null; i++) await sleep(100);
    assert.equal(up.exitCode, 0);
    assert.equal(await answers(), false);
  } finally {
    up.kill("SIGTERM");
    for (let i = 0; i < 80 && up.exitCode === null; i++) await sleep(100);
    rmSync(root, { recursive: true, force: true });
  }
});
