// A new version changes the structure of the database: what is kept to go back to, and when it doesn't go on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { bin, cleanups, freePort, pleico } from "./helpers.mjs";

const share = path.resolve(import.meta.dirname, "..");
const source = readFileSync(path.join(share, "src/schema.blood"), "utf8");
const texts = Object.fromEntries([...source.matchAll(/^const ([A-Z_0-9]+): str = r#"(.*?)"#/gms)].map((m) => [m[1], m[2]]));
const all = [...source.matchAll(/version: (\d+), name: "[^"]+", up: ([A-Z_0-9]+)/g)].map((m) => ({ version: Number(m[1]), sql: texts[m[2]] }));
const OLD = 24, NEXT = all.find((m) => m.version > OLD).version, NEWEST = all.at(-1).version;

const folder = () => {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-upgrade-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return path.join(root, "state");
};
const open = (state) => new DatabaseSync(path.join(state, "pleico.db"), { timeout: 5000 });
const version = (file) => { const db = new DatabaseSync(file); try { return db.prepare("SELECT max(version) AS v FROM schema_migrations").get().v; } finally { db.close(); } };
const copies = (state) => { try { return readdirSync(path.join(state, "backups")).sort(); } catch { return []; } };

/** Starts a server and waits until it answers, or has ended. */
async function serve(state) {
  const port = await freePort();
  const child = spawn(bin, ["serve"], { env: { PATH: process.env.PATH, HOME: path.dirname(state), PLEICO_DATA: state, PLEICO_SHARE: share, PLEICO_PORT: String(port) }, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  child.stderr.on("data", (d) => (said += d));
  const ended = new Promise((r) => child.on("close", r));
  cleanups.push(() => child.kill("SIGKILL"));
  for (;;) {
    if (child.exitCode !== null) { await ended; return { ok: false, code: child.exitCode, said }; }
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  return { ok: true, said: () => said, stop: () => { child.kill("SIGKILL"); return ended; } };
}

/** A state folder as the version with migration OLD left it. Its last write is still in the WAL, held there by `db`. */
async function oldState() {
  const fresh = folder(), state = folder();
  assert.equal((await pleico(fresh, ["token", "list"])).code, 0);
  const made = open(fresh), db = (mkdirSync(state), open(state));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; BEGIN");
  db.exec(made.prepare("SELECT sql FROM sqlite_master WHERE name = 'schema_migrations'").get().sql);
  for (const m of all) if (m.version <= OLD) db.exec(m.sql);
  for (const r of made.prepare("SELECT * FROM schema_migrations WHERE version <= ?").all(OLD)) {
    const names = Object.keys(r);
    db.prepare(`INSERT INTO schema_migrations (${names}) VALUES (${names.map(() => "?")})`).run(...Object.values(r));
  }
  db.exec("COMMIT; INSERT INTO tasks (id, title, workspace, created) VALUES ('c1', 'Kept', '/', 1)");
  made.close();
  cleanups.push(() => { try { db.close(); } catch {} });
  return { state, db, file: path.join(state, "pleico.db") };
}

test("the database before an upgrade", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("is copied whole, once, whoever starts first, and can be put back as the README says", async () => {
      const { state, db, file } = await oldState();
      const servers = await Promise.all([serve(state), serve(state), serve(state)]);
      for (const s of servers) assert.ok(s.ok, s.said);
      const copy = path.join(state, "backups", `before-${NEXT}.db`);
      assert.deepEqual(copies(state), [path.basename(copy)]);
      assert.equal(servers.filter((s) => s.said().includes(`copied to ${copy}`)).length, 1);
      assert.equal(statSync(copy).mode & 0o777, 0o600);
      assert.deepEqual([version(copy), version(file)], [OLD, NEWEST]);
      const old = new DatabaseSync(copy);
      assert.equal(old.prepare("SELECT title FROM tasks").get().title, "Kept");
      assert.equal(old.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      old.close();
      db.close();
      const status = await pleico(state, ["status"]);
      assert.ok(status.out.includes(copy), status.out);
      assert.equal(JSON.parse((await pleico(state, ["status", "--json"])).out).copies[0].path, copy);
      for (const s of servers) await s.stop();
      // Nothing is pending now.
      const again = await serve(state);
      assert.ok(again.ok && !again.said().includes("copied"));
      await again.stop();
      // Back to it, and the next upgrade works like the first one.
      const recipe = /^## Going back.*?```sh\n(.*?)```/ms.exec(readFileSync(path.join(share, "README.md"), "utf8"))[1].replace(/^systemctl.*$/gm, "").replace(/before-\d+/g, `before-${NEXT}`);
      const run = spawnSync("bash", ["-euc", recipe.replaceAll("~/.local/state/pleico", state)], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(version(file), OLD);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const back = await serve(state);
      assert.ok(back.ok, back.said);
      assert.equal(version(file), NEWEST);
    }),

    t.test("isn't changed if it can't be copied, and nothing starts", async () => {
      const { state, file } = await oldState();
      writeFileSync(path.join(state, "backups"), "in the way");
      const s = await serve(state);
      assert.equal(s.code, 1);
      assert.match(s.said, /could not be made in .*backups.*Nothing was changed.*It needs about \d+ MB there/);
      assert.equal(version(file), OLD);
    }),

    t.test("isn't changed if the disk is full", async (t) => {
      // A small file system of its own, where the system lets an ordinary user have one.
      const mount = (dir) => `mount -t tmpfs -o size=64k none ${dir}; `;
      if (spawnSync("unshare", ["-rm", "bash", "-ec", mount("/mnt")]).status !== 0) return t.skip("no mounts here");
      const { state, file } = await oldState();
      const dir = path.join(state, "backups");
      mkdirSync(dir);
      const s = spawnSync("unshare", ["-rm", "bash", "-ec", `${mount(dir)}"$0" serve || { echo "$?"; ls -A ${dir}; }`, bin], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: state, PLEICO_DATA: state, PLEICO_SHARE: share, PLEICO_PORT: String(await freePort()) } });
      assert.equal(s.stdout, "1\n", "no half copy is left");
      assert.match(s.stderr, /disk is full[^]*Nothing was changed/);
      assert.equal(version(file), OLD);
    }),

    t.test("only the last three copies are kept, and a new database has none", async () => {
      const { state } = await oldState();
      const dir = path.join(state, "backups");
      mkdirSync(dir);
      for (const [i, n] of [[1, 9], [2, 3], [3, 20]]) { writeFileSync(path.join(dir, `before-${n}.db`), ""); utimesSync(path.join(dir, `before-${n}.db`), i, i); }
      writeFileSync(path.join(dir, "mine.db"), "");
      writeFileSync(path.join(dir, `before-${NEXT}.db.part`), "from an upgrade that was killed");
      assert.ok((await serve(state)).ok);
      assert.deepEqual(copies(state), [`before-20.db`, `before-3.db`, `before-${NEXT}.db`, "mine.db"].sort());
      const fresh = folder();
      assert.ok((await serve(fresh)).ok);
      assert.deepEqual(copies(fresh), []);
    }),

    t.test("the release before goes on with a newer database, as after a rollback", async () => {
      const state = folder();
      const first = await serve(state);
      await first.stop();
      const db = open(state);
      const [row] = db.prepare("SELECT * FROM schema_migrations ORDER BY version DESC LIMIT 1").all();
      row.version = 9999;
      if ("name" in row) row.name = "from the future";
      db.prepare(`INSERT INTO schema_migrations (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
      db.close();
      const s = await serve(state);
      assert.ok(s.ok, s.said);
      assert.deepEqual(copies(state), []);
    }),
  ]);
});
