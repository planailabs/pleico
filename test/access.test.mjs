// Login, API tokens, the MCP API with the official client, and the command line.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { networkInterfaces, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { anthropic, bin, cleanups, fakeProvider, freePort, isReview, pleico, sleep, start, startService, verdict } from "./helpers.mjs";
import { fakeMcp } from "../claude-service/fakes.mjs";

const service = createRequire(new URL("../claude-service/server.mjs", import.meta.url));
const sdk = (file) => import(pathToFileURL(service.resolve(`@modelcontextprotocol/sdk/client/${file}.js`)));
const { Client } = await sdk("index");
const { StreamableHTTPClientTransport } = await sdk("streamableHttp");
const PASSWORD = "correct horse";

function folder() {
  const root = mkdtempSync(path.join(tmpdir(), "pleico-access-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A request as a proxy would pass it on; `fetch` doesn't let one choose the Host. */
function ask(base, p, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method, headers, agent: false }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode, headers: res.headers, text });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const logIn = (base, password, headers = {}) => ask(base, "/api/login", { method: "POST", headers: { "x-pleico": "1", ...headers }, body: JSON.stringify({ password }) });
const cookieOf = (r) => r.headers["set-cookie"][0].split(";")[0];

/** The official client with a token. Calls give the tool's JSON and fail with its error. */
async function connect(s, name) {
  const state = path.join(s.root, "state");
  const { code, out, err } = await pleico(state, ["token", "add", name]);
  assert.equal(code, 0, err);
  const token = out.trim();
  const client = new Client({ name: "outside", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  cleanups.push(() => client.close());
  const call = async (tool, args = {}) => {
    const r = await client.callTool({ name: tool, arguments: args });
    if (r.isError) throw new Error(r.content[0].text);
    try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
  };
  return { client, call, token, state };
}

test("with a password everything but the login needs a session", async () => {
  const s = await start({}), state = path.join(s.root, "state");
  assert.match((await ask(s.base, "/healthz")).text, /^ok .*pleico/);
  assert.equal((await logIn(s.base, PASSWORD)).status, 400);
  const short = await pleico(state, ["passwd"], { input: "short\n" });
  assert.equal(short.code, 1);
  assert.match(short.err, /at least 8/);
  assert.equal((await pleico(state, ["passwd"], { input: `${PASSWORD}\n` })).code, 0);

  assert.equal((await ask(s.base, "/healthz")).text, "ok\n");
  const page = await ask(s.base, "/");
  assert.equal(page.status, 200);
  assert.match(page.text, /login\.js/);
  assert.match(page.headers["content-security-policy"], /default-src 'none'/);
  for (const f of ["login.js", "app.css"]) assert.equal((await ask(s.base, `/web/${f}`)).status, 200);
  for (const p of ["/web/main.js", "/web/index.html", "/api/chats", "/api/config", "/api/access", `/api/chats/${s.id}/events/0`]) assert.equal((await ask(s.base, p)).status, 401, p);
  assert.equal((await s.post("/api/chats", {})).status, 401);
  // This one gets by without a session; it has a one-time secret of its own.
  assert.equal((await ask(s.base, "/oauth/callback?state=x")).status, 200);

  assert.equal((await ask(s.base, "/api/login", { method: "POST", body: JSON.stringify({ password: PASSWORD }) })).status, 403, "a form of another site");
  const inside = await logIn(s.base, PASSWORD);
  assert.equal(inside.status, 200);
  assert.match(inside.headers["set-cookie"][0], /; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
  const cookie = cookieOf(inside);
  assert.match((await ask(s.base, "/", { headers: { cookie } })).text, /main\.js/);
  const access = JSON.parse((await ask(s.base, "/api/access", { headers: { cookie: `other=1; ${cookie}` } })).text);
  assert.deepEqual([access.password, access.sessions.length, access.sessions[0].current, access.sessions[0].address], [true, 1, true, "127.0.0.1"]);
  assert.equal((await ask(s.base, "/api/chats", { headers: { cookie: `${cookie}0` } })).status, 401);

  const files = readFileSync(path.join(state, "pleico.db"), "latin1") + readFileSync(path.join(state, "pleico.db-wal"), "latin1");
  assert.ok(!files.includes(PASSWORD) && !files.includes(cookie.split("=")[1]), "only hashes are kept");

  const post = (p, c) => ask(s.base, p, { method: "POST", headers: { "x-pleico": "1", cookie: c }, body: "{}" });
  const other = cookieOf(await logIn(s.base, PASSWORD));
  assert.match((await post("/api/logout", other)).headers["set-cookie"][0], /pleico_session=; .*Max-Age=0/);
  assert.equal((await ask(s.base, "/api/chats", { headers: { cookie: other } })).status, 401);
  assert.equal((await ask(s.base, "/api/chats", { headers: { cookie } })).status, 200);
  const third = cookieOf(await logIn(s.base, PASSWORD));
  assert.equal((await post("/api/access/end-sessions", third)).status, 200);
  for (const c of [cookie, third]) assert.equal((await ask(s.base, "/api/chats", { headers: { cookie: c } })).status, 401);

  // A session that is over by its age, and a new password.
  const old = cookieOf(await logIn(s.base, PASSWORD)), now = cookieOf(await logIn(s.base, PASSWORD));
  const db = new DatabaseSync(path.join(state, "pleico.db"), { timeout: 5000 });
  db.exec("UPDATE sessions SET created = created - 2592000001 WHERE rowid = (SELECT min(rowid) FROM sessions)");
  db.close();
  assert.equal((await ask(s.base, "/api/chats", { headers: { cookie: old } })).status, 401);
  assert.equal((await ask(s.base, "/api/chats", { headers: { cookie: now } })).status, 200);
  await pleico(state, ["passwd"], { input: "another horse" });
  assert.equal((await ask(s.base, "/api/chats", { headers: { cookie: now } })).status, 401);
  assert.equal((await logIn(s.base, PASSWORD)).status, 403);
  assert.equal((await logIn(s.base, "another horse")).status, 200);
});

test("five wrong passwords a minute, counted by address", async () => {
  const s = await start({}), state = path.join(s.root, "state");
  await pleico(state, ["passwd"], { input: PASSWORD });
  // Without a proxy the header is only a claim.
  for (let i = 0; i < 5; i++) assert.equal((await logIn(s.base, "wrong password", { "x-forwarded-for": `10.0.0.${i}` })).status, 403);
  const refused = await logIn(s.base, PASSWORD, { "x-forwarded-for": "10.0.0.9" });
  assert.equal(refused.status, 429);
  assert.equal(refused.headers["retry-after"], "60");
  if (process.platform === "linux") {
    // Another address has tries of its own.
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${s.base}/api/login`, { method: "POST", localAddress: "127.0.0.2", agent: false, headers: { "x-pleico": "1" } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end(JSON.stringify({ password: PASSWORD }));
    });
    assert.equal(status, 200);
  }
  const db = new DatabaseSync(path.join(state, "pleico.db"), { timeout: 5000 });
  db.exec("UPDATE login_failures SET at = at - 60000");
  db.close();
  assert.equal((await logIn(s.base, PASSWORD)).status, 200);
});

test("pleico is only reachable for others with a password, and works behind a proxy with TLS", async () => {
  const root = folder(), state = path.join(root, "state");
  for (const [name, value] of [["PLEICO_LISTEN_ALL", "1"], ["PLEICO_LISTEN", "0.0.0.0"], ["PLEICO_LISTEN", "[::]"], ["PLEICO_LISTEN", "192.0.2.1"], ["PLEICO_HOST", "pleico.example"]]) {
    for (const verb of ["serve", "up"]) {
      const r = await pleico(state, [verb], { env: { [name]: value, PLEICO_PORT: "1" } });
      assert.equal(r.code, 1);
      assert.match(r.err, new RegExp(`${name} makes pleico reachable.*pleico passwd`));
    }
  }
  // The smoke test of a deploy has an empty state, so it must not mind.
  const smoke = await pleico(state, ["smoke"], { env: { PLEICO_LISTEN_ALL: "1", PLEICO_LISTEN: "::", PLEICO_HOST: "pleico.example", PLEICO_SHARE: path.resolve(import.meta.dirname, "..") } });
  assert.equal(smoke.code, 0, smoke.err);

  const env = await startService();
  // This is before the first start.
  assert.equal((await pleico(env.PLEICO_DATA, ["passwd"], { input: PASSWORD })).code, 0);
  const s = await start({ ...env, PLEICO_LISTEN_ALL: "1", PLEICO_HOST: "pleico.example", PLEICO_PROXY: "127.0.0.1" });
  const proxied = (from) => ({ host: "pleico.example", origin: "https://pleico.example", "x-forwarded-proto": "https", "x-forwarded-for": `6.6.6.6, ${from}` });
  assert.equal((await ask(s.base, "/", { headers: { host: "evil.example" } })).status, 403);
  for (let i = 0; i < 5; i++) assert.equal((await logIn(s.base, "wrong password", proxied("9.9.9.9"))).status, 403);
  assert.equal((await logIn(s.base, PASSWORD, proxied("9.9.9.9"))).status, 429);
  const inside = await logIn(s.base, PASSWORD, proxied("8.8.8.8"));
  assert.equal(inside.status, 200);
  assert.match(inside.headers["set-cookie"][0], /; Secure$/);
  const cookie = cookieOf(inside);
  const { sessions } = JSON.parse((await ask(s.base, "/api/access", { headers: { ...proxied("8.8.8.8"), cookie } })).text);
  assert.equal(sessions[0].address, "8.8.8.8");

  // An OAuth sign-in has to come back to the outside address, also when the proxy changes the Host.
  const remote = await fakeMcp("oauth");
  cleanups.push(remote.close);
  for (const [name, host] of [["one", "pleico.example"], ["two", new URL(s.base).host]]) {
    const added = await ask(s.base, "/api/mcp", { method: "POST", headers: { "x-pleico": "1", cookie, host }, body: JSON.stringify({ name, url: remote.url, auth: "oauth", origin: "https://pleico.example" }) });
    assert.equal(added.status, 202, added.text);
    let url;
    for (let i = 0; i < 100 && !url; i++) {
      await sleep(50);
      url = JSON.parse((await ask(s.base, "/api/mcp", { headers: { cookie } })).text).find((x) => x.name === name).signInUrl;
    }
    assert.equal(new URL(url).searchParams.get("redirect_uri"), "https://pleico.example/oauth/callback");
  }
  const wrong = await ask(s.base, "/api/mcp", { method: "POST", headers: { "x-pleico": "1", cookie, host: "pleico.example" }, body: JSON.stringify({ name: "x", url: remote.url, auth: "oauth", origin: "https://evil.example" }) });
  assert.equal(wrong.status, 400);
});

test("tokens open the MCP API and nothing else", async () => {
  const s = await start({});
  const { client, token, state } = await connect(s, "laptop");
  assert.match(client.getInstructions(), /task_start/);
  const { tools } = await client.listTools();
  assert.ok(tools.length > 15 && tools.every((t) => t.description && t.inputSchema.type === "object"));
  assert.equal(tools.find((t) => t.name === "task_get").annotations.readOnlyHint, true);

  const mcp = (headers, body = { jsonrpc: "2.0", id: 1, method: "tools/list" }) => ask(s.base, "/mcp", { method: "POST", headers, body: JSON.stringify(body) });
  const mine = { authorization: `Bearer ${token}` };
  assert.equal((await mcp(mine)).status, 200);
  for (const h of [{}, { authorization: "Bearer pleico_no" }, { "x-pleico": "1" }]) {
    const r = await mcp(h);
    assert.equal(r.status, 401);
    assert.equal(r.headers["www-authenticate"], "Bearer");
  }
  assert.equal((await mcp({ ...mine, host: "evil.example" })).status, 403);
  assert.equal((await mcp({ ...mine, origin: "https://evil.example" })).status, 403);
  assert.equal((await mcp({ ...mine, "mcp-protocol-version": "1999-01-01" })).status, 400);
  assert.equal((await mcp(mine, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.match((await mcp(mine, { nonsense: 1 })).text, /-32600/);
  // The newest protocol has no handshake; the version is in each request.
  const modern = await mcp({ ...mine, "mcp-protocol-version": "2026-07-28" }, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } });
  assert.match(modern.text, /"task_wait"/);
  assert.equal((await ask(s.base, "/mcp", { headers: mine })).status, 405);

  await pleico(state, ["passwd"], { input: PASSWORD });
  assert.equal((await mcp(mine)).status, 200);
  assert.equal((await ask(s.base, "/api/chats", { headers: mine })).status, 401);

  const listed = JSON.parse((await pleico(state, ["token", "list", "--json"])).out);
  assert.deepEqual([listed.length, listed[0].name, listed[0].used > 0], [1, "laptop", true]);
  assert.ok(!readFileSync(path.join(state, "pleico.db"), "latin1").includes(token));
  assert.equal((await pleico(state, ["token", "add", "laptop"])).code, 1);
  assert.equal((await pleico(state, ["token", "add", "Bad Name"])).code, 1);
  assert.equal((await pleico(state, ["token", "revoke", "laptop"])).code, 0);
  assert.equal((await pleico(state, ["token", "revoke", "laptop"])).code, 1);
  assert.equal((await mcp(mine)).status, 401);
});

test("an outside agent starts a task, decides what it asks, and reads how it went", async () => {
  const reviews = [];
  const p = await fakeProvider((body) => {
    if (isReview(body)) { reviews.push(JSON.stringify(body)); return verdict("ask"); }
    const last = body.messages.at(-1).content.at(-1);
    const said = JSON.stringify(body.messages);
    if (last.type !== "tool_result") return anthropic({ tool: { id: `t${body.messages.length}`, name: "shell", input: { script: said.includes("Second") ? "echo no > denied" : "echo yes > allowed" } } });
    if (!said.includes("Which colour")) return anthropic({ tool: { id: "q", name: "ask", input: { question: "Which colour?", options: ["red", "blue"] } } });
    return anthropic({ text: "The report." });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  const { call } = await connect(s, "laptop");
  await assert.rejects(call("task_start", { prompt: "x" }), /project or a workspace/);
  await assert.rejects(call("task_start", { prompt: " ", workspace: s.workspace }), /needs a prompt/);
  await assert.rejects(call("task_start", { prompt: "x", workspace: "/no/such" }), /no folder/);
  await assert.rejects(call("task_get", { task: "../../x" }), /there is no task/);
  const { task } = await call("task_start", { prompt: "Paint it", title: "Painting", workspace: s.workspace, budget: { cost: 3 } });

  const one = await call("task_wait", { task, timeout_s: 20 });
  assert.deepEqual([one.timed_out, one.state, one.origin, one.title, one.budget.cost, one.requests.length], [false, "waiting", "api:laptop", "Painting", 3, 1]);
  assert.deepEqual([one.requests[0].kind, one.requests[0].name], ["approval", "shell"]);
  assert.match(one.requests[0].input, /echo yes > allowed/);
  // The approver takes the prompt for the user's own words, not for a message of some agent.
  assert.match(reviews[0], /<user_messages>\\n- Paint it/);
  assert.ok(!reviews[0].includes("</task_from_another_agent>"));

  const request = one.requests[0].id;
  await assert.rejects(call("task_answer", { task, request, text: "x" }), /use task_decide/);
  await assert.rejects(call("task_decide", { task, request: "a1", decision: "allow" }), /doesn't wait/);
  await assert.rejects(call("task_decide", { task, request, decision: "always" }), /only a project can keep a rule/);
  await call("task_decide", { task, request, decision: "allow" });
  const two = await call("task_wait", { task, timeout_s: 20 });
  assert.ok(existsSync(path.join(s.workspace, "allowed")));
  assert.deepEqual([two.requests[0].kind, two.requests[0].text, two.requests[0].input], ["question", "Which colour?", '["red","blue"]']);
  await assert.rejects(call("task_decide", { task, request, decision: "deny" }), /doesn't wait/);
  await call("task_answer", { task, request: two.requests[0].id, text: "blue" });
  const three = await call("task_wait", { task, timeout_s: 20 });
  assert.deepEqual([three.state, three.report, three.requests.length, three.used.tokens > 0], ["done", "The report.", 0, true]);

  // A search is done by another process, and its response waits for that.
  const found = await call("search", { text: "^paint", regex: true });
  assert.deepEqual(found.tasks.map((t) => [t.id, t.hits[0].text]), [[task, "Paint it"]]);
  await assert.rejects(call("search", { text: "a(b", regex: true }), /unclosed group/);
  await call("task_message", { task, text: "Second" });
  const four = await call("task_wait", { task, timeout_s: 20 });
  await call("task_decide", { task, request: four.requests[0].id, decision: "deny", reason: "not today" });
  assert.equal((await call("task_wait", { task, timeout_s: 20 })).state, "done");
  assert.ok(!existsSync(path.join(s.workspace, "denied")));

  const first = await call("task_transcript", { task, limit: 3 });
  assert.equal(first.events.length, 3);
  const rest = await call("task_transcript", { task, after: first.next, limit: 200 });
  const all = [...first.events, ...rest.events];
  assert.ok(all.some((e) => e.kind === "answer" && e.text === "blue") && all.some((e) => e.kind === "approval" && e.text.includes("not today")));
  assert.deepEqual((await call("task_list", { state: "done" })).map((t) => t.id), [task]);
  const { id: terminal } = await s.post(`/api/chats/${task}/terminal`);
  await s.post(`/api/jobs/${terminal}/input`, { text: "echo $((40+2))x\n" });
  assert.deepEqual((await call("job_list", { task })).map((j) => [j.id, j.terminal, j.state]), [[terminal, true, "running"]]);
  let screen = "";
  for (let i = 0; i < 100 && !screen.includes("42x"); i++) { await sleep(50); screen = (await call("job_output", { job: terminal })).output; }
  assert.match(screen, /42x/);
  await assert.rejects(call("job_output", { job: "../x" }), /no job/);

  // Lines of a job, by number and by what is in them, also when nobody could count that many.
  const db = new DatabaseSync(path.join(s.root, "state/pleico.db")), log = path.join(s.root, "state/jobs/j9.log");
  db.exec("PRAGMA busy_timeout = 10000"); db.prepare("INSERT INTO jobs (id, task, name, script, cwd, created, ended) VALUES ('j9', ?, 'n', 's', '/', 1, 'exit status 0')").run(task); db.close();
  writeFileSync(log, Array.from({ length: 1000 }, (_, i) => `line ${i + 1}\n`).join(""));
  const lines = async (more) => (await call("job_output", { job: "j9", ...more })).output;
  assert.equal(await lines({ from: 7, to: 8 }), "7\tline 7\n8\tline 8\n(lines 7 to 8 of 1000; from 9 reads on)\n[exit status 0]");
  assert.equal(await lines({ pattern: "^LINE \\d99$", tail: 2 }), "line 899\nline 999\n[exit status 0]");
  assert.equal(await lines({ tail: 2 }), "line 1000\n\n[exit status 0]");
  await assert.rejects(lines({ pattern: "(" }), /the pattern can't be used/);
  assert.match(await lines({}), /line 1000\n$/);
  writeFileSync(log, `${"x".repeat(99)}\n`.repeat(110000));
  await assert.rejects(lines({ from: 1 }), /too long to count its lines/);
  assert.match(await lines({ pattern: "(x+x+)+y" }), /^\n\[exit status 0\]$/);

  // pleico's own source, as the tasks see it.
  assert.match((await call("source_list", { path: "src" })), /(^|\n)turn\.blood {2}\d+ bytes/);
  assert.match((await call("source_read", { path: "README.md", limit: 1 })), /^1\t# pleico\n/);
  await assert.rejects(call("source_read", { path: "../secret" }), /pleico's source has no/);
  await call("task_cancel", { task });
});

test("a request too long for task_get is allowed only by who has read it to its end", async () => {
  const script = `echo yes > allowed\n${"# filler\n".repeat(7000)}touch MIDDLE\n${"# filler\n".repeat(3000)}`;
  const p = await fakeProvider((body) => (isReview(body) ? verdict("ask") : body.messages.at(-1).content.at(-1).type === "tool_result" ? anthropic({ text: "ok" }) : anthropic({ tool: { name: "shell", input: { script } } })));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  const { call, state } = await connect(s, "laptop");
  const { task } = await call("task_start", { prompt: "go", workspace: s.workspace });
  const { requests: [r] } = await call("task_wait", { task, timeout_s: 20 });
  assert.ok(r.input.length <= 60000 && r.more > 0 && !r.input.includes("MIDDLE"));
  for (const seen of [undefined, "x"]) await assert.rejects(call("task_decide", { task, request: r.id, decision: "allow", seen }), /longer than what task_get shows/);
  let from = 0, all = "", last;
  do {
    last = await call("task_request", { task, request: r.id, from });
    assert.equal(last.seen !== "", last.next === last.size);
    all += last.text; from = last.next;
  } while (last.next < last.size);
  assert.equal(JSON.parse(all).script, script);
  // The command line prints it whole.
  assert.match((await pleico(state, ["task", "show", task])).out, /touch MIDDLE/);
  await call("task_decide", { task, request: r.id, decision: "allow", seen: last.seen });
  assert.equal((await call("task_wait", { task, timeout_s: 20 })).state, "done");
  assert.ok(existsSync(path.join(s.workspace, "MIDDLE")));
});

test("waiting doesn't hold up the server, ends in time, and before a restart", async () => {
  // Always at it again: a task that ends before the restart would be a proper answer.
  const p = await fakeProvider((body, n) => anthropic({ tool: { id: `sleep${n}`, name: "sleep", input: { seconds: 60 } } }));
  const s = await start({ ANTHROPIC_BASE_URL: p.url, PLEICO_SUPERVISED: "1" });
  const { call, state } = await connect(s, "laptop");
  const { task } = await call("task_start", { prompt: "Sleep", workspace: s.workspace });
  const begun = Date.now();
  const short = await call("task_wait", { task, timeout_s: 1 });
  assert.deepEqual([short.timed_out, short.state], [true, "running"]);
  assert.ok(Date.now() - begun >= 900);
  const waits = Array.from({ length: 3 }, () => call("task_wait", { task, timeout_s: 50 }));
  await sleep(300);
  const asked = Date.now();
  await s.get("/api/chats");
  assert.ok(Date.now() - asked < 400, "the page still gets answers");

  await call("task_budget", { task, minutes: 7 });
  await call("task_budget", { task, tokens: 900 });
  assert.deepEqual((await call("task_get", { task })).budget, { tokens: 900, cost: 0, minutes: 7 });
  await assert.rejects(call("task_budget", { task, cost: -1 }), /negative/);
  await assert.rejects(call("task_profile", { task, profile: "nobody" }), /no profile/);
  await assert.rejects(call("task_resume", { task }), /is running/);
  await call("task_stop", { task });
  for (const w of await Promise.all(waits)) assert.deepEqual([w.timed_out, w.state], [false, "paused"]);
  await call("task_profile", { task, profile: "openai" });
  assert.equal((await call("task_get", { task })).profile, "openai");
  await call("task_profile", { task, profile: "anthropic" });

  await call("task_resume", { task });
  const last = call("task_wait", { task, timeout_s: 50 });
  await sleep(200);
  const db = new DatabaseSync(path.join(state, "pleico.db"), { timeout: 5000 });
  const exit = new Promise((r) => s.child.once("exit", r));
  db.exec("INSERT INTO settings (name, value) VALUES ('restart', 'test')");
  db.close();
  assert.equal((await last).timed_out, true);
  assert.equal(await exit, 75);
  assert.equal((await pleico(state, ["task", "cancel", task])).code, 0);
});

test("an outside agent approves a merge, sees a subtask's request, and reads projects and memory", async () => {
  const git = (...a) => execFileSync("git", ["-C", s.workspace, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "pipe" }).toString();
  const merging = [
    ["worktree_start", { branch: "work" }],
    ["shell", { script: "echo new > new && git add new && git -c user.name=t -c user.email=t@t commit -qm new" }],
    ["worktree_merge", { message: "Add new" }],
  ];
  const above = [["task_spawn", { prompt: "Do the part", title: "Part" }], ["sleep", { seconds: 20 }]];
  const part = [["shell", { script: "touch below" }]];
  const p = await fakeProvider((body) => {
    if (isReview(body)) return verdict(JSON.stringify(body).includes("touch below") ? "ask" : "allow");
    const said = JSON.stringify(body.messages), done = said.split('"tool_result"').length - 1;
    const [plan, end] = said.includes("Hand it on") ? [above, "all done"] : said.includes("Merge it") ? [merging, "merged"] : [part, "part done"];
    return done < plan.length ? anthropic({ tool: { id: `t${done}`, name: plan[done][0], input: plan[done][1] } }) : anthropic({ text: end });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  git("init", "-qb", "main");
  git("commit", "-qm", "first", "--allow-empty");
  const { call, state } = await connect(s, "laptop");
  assert.equal((await pleico(state, ["project", "add", "demo", s.workspace, "--name", "Demo"])).code, 0);
  const saved = (await s.get("/api/projects"))[0];
  assert.equal((await s.post("/api/projects", { ...saved, merge: "approve", env: [{ name: "SECRET", value: "hush" }] })).status, 200);
  const projects = await call("project_list");
  assert.deepEqual([projects.length, projects[0].id, projects[0].name], [1, "demo", "Demo"]);

  const { task } = await call("task_start", { prompt: "Merge it", project: "demo" });
  const asks = await call("task_wait", { task, timeout_s: 30 });
  assert.deepEqual([asks.requests[0]?.kind, asks.requests[0]?.name], ["merge", "work into main"], JSON.stringify(asks));
  assert.match(asks.requests[0].input, /new file/);
  await call("task_decide", { task, request: asks.requests[0].id, decision: "allow" });
  assert.equal((await call("task_wait", { task, timeout_s: 30 })).report, "merged");
  assert.match(git("log", "--format=%s"), /Add new/);

  const top = (await call("task_start", { prompt: "Hand it on", project: "demo" })).task;
  const below = await call("task_wait", { task: top, timeout_s: 30 });
  assert.equal(below.state, "running");
  assert.deepEqual(below.subtasks.map((t) => [t.title, t.state]), [["Part", "waiting"]]);
  const sub = await call("task_get", { task: below.subtasks[0].id });
  assert.match(sub.requests[0].input, /touch below/);
  await call("task_cancel", { task: top });
  assert.equal((await call("task_get", { task: sub.id })).state, "cancelled");
  await assert.rejects(call("task_message", { task: top, text: "x" }), /was cancelled/);

  await s.post("/api/memory/write", { project: "demo", file: "topics/build.md", text: "Use make.", about: "Building" });
  assert.deepEqual((await call("knowledge_list", { id: "demo" })).memory, ["topics/build.md"]);
  assert.equal((await call("memory_read", { project: "demo", file: "topics/build.md" })).text, "Use make.");
  assert.match((await call("memory_read", { project: "demo" })).text, /build/);
  await assert.rejects(call("memory_read", { file: "../pleico.db" }), /memory file/);
  await assert.rejects(call("knowledge_list", { id: "nope" }), /no project/);
  assert.ok((await call("config_get")).config.profiles.some((x) => x.name === "anthropic"));
});

test("the command line starts, follows and ends tasks", async () => {

  const p = await fakeProvider((body) => {
    if (isReview(body)) return verdict("ask");
    const said = JSON.stringify(body.messages), last = body.messages.at(-1).content.at(-1);
    if (said.includes("Break")) return { status: 400, error: { error: { message: "no" } } };
    if (said.includes("Ask me") && last.type !== "tool_result") return anthropic({ tool: { name: "shell", input: { script: "touch x" } } });
    if (said.includes("Take long") && last.type !== "tool_result") return anthropic({ tool: { name: "sleep", input: { seconds: 60 } } });
    return anthropic({ text: `Read: ${last.text ?? "a result"}` });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url }), state = path.join(s.root, "state");
  const env = { PLEICO_PORT: new URL(s.base).port };
  const run = (args, more = {}) => pleico(state, args, { env, ...more });
  const begin = async (...a) => { const r = await run(["task", "start", ...a], { cwd: s.workspace }); assert.equal(r.code, 0, r.err); return r.out.trim(); };

  const status = await run(["status", "--json"]);
  assert.equal(status.code, 0);
  assert.deepEqual([JSON.parse(status.out).running, JSON.parse(status.out).password], [true, false]);
  assert.equal((await run(["status"], { env: { PLEICO_PORT: "1" } })).code, 3);

  const id = await begin("Hello there", "--title", "Greeting", "--cost", "2");
  const done = await run(["task", "wait", id, "--timeout", "20"]);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /done {2}Greeting\n[^]*Read: Hello there/);
  const shown = JSON.parse((await run(["task", "show", id, "--json"])).out);
  assert.deepEqual([shown.origin, shown.budget.cost, shown.workspace], ["cli", 2, s.workspace]);
  const piped = JSON.parse((await run(["task", "start", "-", "--json", "--folder", s.workspace], { input: "From a pipe" })).out).task;
  assert.match((await run(["task", "wait", piped])).out, /From a pipe/);
  await run(["task", "message", id, "And now"]);
  assert.match((await run(["task", "wait", id])).out, /Read: And now/);

  const asks = await run(["task", "wait", await begin("Ask me"), "--timeout", "20"]);
  assert.equal(asks.code, 3);
  assert.match(asks.out, /Needs you: approval shell/);
  assert.equal((await run(["task", "wait", await begin("Break"), "--timeout", "20"])).code, 4);
  const long = await begin("Take long");
  assert.equal((await run(["task", "wait", long, "--timeout", "1"])).code, 5);
  assert.equal((await run(["task", "stop", long])).code, 0);
  assert.equal((await run(["task", "wait", long])).code, 4);
  assert.equal((await run(["task", "cancel", long])).code, 0);
  assert.match((await run(["task", "show", long])).out, /cancelled/);
  assert.match((await run(["task", "list"])).out, new RegExp(`${long} {2}cancelled`));
  assert.equal(JSON.parse((await run(["task", "list", "--json", "--limit", "2"])).out).length, 2);

  for (const [args, code, says] of [[["task", "show", "c1"], 1, /no task c1/], [["task", "start", " "], 1, /needs a prompt/], [["task"], 2, /subcommand/], [["task", "start"], 2, /PROMPT/], [["nonsense"], 2, /usage/], [["project", "remove", "x"], 1, /no project/], [["project", "add", "x", "/no/such"], 1, /no folder/]]) {
    const r = await run(args);
    assert.equal(r.code, code, args.join(" "));
    assert.match(r.err, says);
  }
  assert.match((await run(["task", "--help"])).out, /wait/);
  assert.equal((await run(["project", "add", "demo", s.workspace])).code, 0);
  assert.equal((await run(["project", "add", "demo", s.workspace])).code, 1);
  assert.equal(JSON.parse((await run(["project", "list", "--json"])).out)[0].id, "demo");
  assert.equal((await run(["project", "remove", "demo"])).code, 0);
  assert.equal(JSON.parse((await run(["config"])).out).default_profile, "anthropic");
});

test("a task can't use the command line to speak for the user", async () => {
  const p = await fakeProvider((body) => {
    if (isReview(body)) return verdict("allow");
    const last = body.messages.at(-1).content.at(-1);
    const script = JSON.stringify(body.messages).includes("sly") ? "env -u PLEICO_TASK true" : `${process.env.PLEICO_BIN} token add mine; echo status $?`;
    return last.type === "tool_result" ? anthropic({ text: "end" }) : anthropic({ tool: { name: "shell", input: { script } } });
  });
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  await s.say("go");
  // It goes to the user first; even if they allow it, the command line itself refuses.
  const request = (await s.until("the question", (r) => r.events.at(-1).kind === "approval_request")).at(-1);
  assert.match(request.text, /pleico's own command line/);
  await s.post(`/api/chats/${s.id}/decisions`, { id: request.id, decision: "allow" });
  const events = await s.idle();
  const result = events.find((e) => e.kind === "tool_result").text;
  assert.match(result, /command line is for the user/);
  assert.match(result, /status 1/);
  assert.deepEqual((await s.get("/api/access")).tokens, []);
  // Getting around that is for the user to allow, whatever the approver thinks.
  const { id } = await s.post("/api/chats", { workspace: s.workspace, prompt: "be sly" });
  for (let i = 0; i < 150; i++) {
    const r = await s.get(`/api/chats/${id}/events/0`);
    if (r.events.some((e) => e.kind === "approval_request")) return;
    await sleep(60);
  }
  assert.fail("nobody was asked");
});

test("with a token an agent can do what the page can", async () => {
  const p = await fakeProvider((body) => (isReview(body) ? verdict("ask") : body.messages.at(-1).content.at(-1).type === "tool_result" ? anthropic({ text: "end" }) : anthropic({ tool: { name: "shell", input: { script: "touch made" } } })));
  const s = await start({ ANTHROPIC_BASE_URL: p.url });
  const { call, client } = await connect(s, "laptop");
  const { tools } = await client.listTools();
  const schema = (name) => tools.find((t) => t.name === name).inputSchema;
  // From the route's own type: with what is needed, and inside of it.
  assert.deepEqual(schema("trigger_save").required, ["project", "name", "def"]);
  assert.ok(schema("trigger_save").properties.def.properties.script);
  assert.deepEqual([schema("job_input").required, schema("mcp_add").properties.origin], [["job"], undefined]);

  await call("project_save", { id: "demo", folder: s.workspace, devshell: "off" });
  await assert.rejects(call("project_save", { id: "demo", folder: "/no/such" }), /there is no folder/);
  await call("trigger_save", { project: "demo", name: "ci", def: { mode: "webhook", title: "T", prompt: "Look" } });
  assert.match((await call("trigger_action", { project: "demo", name: "ci", action: "secret" })).secret, /^\w{20,}/);
  await call("secret_set", { project: "demo", name: "TOKEN", value: "hush-4711" });
  assert.deepEqual([(await call("secret_list")).map((x) => x.name), (await call("secret_show", { project: "demo", name: "TOKEN" })).value], [["TOKEN"], "hush-4711"]);

  const { config } = await call("config_get");
  config.max_tasks = 3;
  await call("config_save", config);
  assert.equal((await call("config_get")).config.max_tasks, 3);

  const { task } = await call("task_start", { project: "demo", prompt: "go" });
  const { requests } = await call("task_wait", { task, timeout_s: 15 });
  await call("task_decide", { task, request: requests[0].id, decision: "always" });
  await call("task_wait", { task, timeout_s: 15 });
  assert.deepEqual((await call("project_list"))[0].rules[0], { action: "allow", tool: "shell", command: "touch made", target: "" });
  await call("task_rename", { task, text: "Another name" });
  assert.equal((await call("task_get", { task })).title, "Another name");
  await assert.rejects(call("task_rename", { task: "../x", text: "y" }), /not an id/);
  await assert.rejects(call("task_diff", { task }), /no worktree of its own/);
  await assert.rejects(call("nonsense"), /no tool|nonsense/i);
  const other = (await call("token_add", { name: "second" })).token;
  await call("token_revoke", { name: "second" });
  assert.equal((await fetch(`${s.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${other}` }, body: "{}" })).status, 401);
});

test("a client that sends every argument as text is understood", async () => {
  const s = await start({});
  const { call } = await connect(s, "texts");
  await s.post("/api/chats", { workspace: s.workspace });
  assert.equal((await call("task_list", { limit: "1" })).length, 1);
  await call("project_save", { id: "p", folder: s.workspace, daily_cost: "2.5", budget: { cost: "1" }, env: '[{"name":"A","value":"5"}]' });
  const [p] = await s.get("/api/projects");
  assert.deepEqual([p.daily_cost, p.budget.cost, p.env], [2.5, 1, [{ name: "A", value: "5" }]]);
  await assert.rejects(call("task_list", { limit: "many" }), /limit|bad arguments/);
});

test("a project with tasks that go on stays, whoever wants to remove it", async () => {
  // It answers once it is told to.
  let go;
  const told = new Promise((r) => (go = r));
  const slow = http.createServer(async (req, res) => {
    for await (const _ of req);
    await told;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of anthropic({ text: "done" })) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  cleanups.push(() => { slow.closeAllConnections(); slow.close(); });
  const s = await start({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${slow.address().port}` });
  assert.equal((await s.post("/api/projects", { id: "web", name: "The site", folder: s.workspace })).status, 200);
  const { id } = await s.post("/api/chats", { project: "web", title: "Long work", prompt: "work" });
  const { call, state } = await connect(s, "outside");
  const state_of = async (task) => (await call("task_list", {})).find?.((t) => t.id === task)?.state ?? (await s.get(`/api/chats/${task}/events/0`)).task.state;
  const becomes = async (task, want) => { for (let i = 0; i < 300; i++) { if ((await state_of(task)) === want) return; await sleep(30); } assert.fail(`${task} never was ${want}`); };
  const refused = async (what) => {
    const want = new RegExp(`The site can't be removed while tasks of it go on: "Long work" \\(${id}, ${what}\\)`);
    assert.match((await s.post("/api/projects/remove", { id: "web" })).error, want);
    await assert.rejects(call("project_remove", { id: "web" }), want);
    const cli = await pleico(state, ["project", "remove", "web"]);
    assert.equal(cli.code, 1);
    assert.match(cli.err, want);
    assert.deepEqual((await s.get("/api/projects")).map((p) => p.id), ["web"]);
  };
  await becomes(id, "running");
  await refused("running");
  assert.equal((await s.post(`/api/chats/${id}/pause`)).status, 200);
  go();
  await becomes(id, "paused");
  await refused("paused");
  await s.post(`/api/chats/${id}/retry`);
  await becomes(id, "done");

  assert.equal((await s.post("/api/projects/remove", { id: "web" })).status, 200);

  // One starts in the moment the project is removed: it works in it to its end, or isn't there at all.
  const db = new DatabaseSync(path.join(state, "pleico.db"), { timeout: 5000 });
  for (let round = 0; round < 8; round++) {
    assert.equal((await s.post("/api/projects", { id: "web", name: "The site", folder: s.workspace })).status, 200);
    const removing = sleep(round * 4).then(() => pleico(state, ["project", "remove", "web"]));
    const [started, removed] = await Promise.all([pleico(state, ["task", "start", "work", "--project", "web"]), removing]);
    if (started.code === 0) await becomes(started.out.trim(), "done");
    else assert.match(started.err, /no project called web|project web was just removed/);
    if (removed.code !== 0) {
      assert.match(removed.err, /can't be removed while tasks of it go on: "work"/);
      assert.equal((await s.post("/api/projects/remove", { id: "web" })).error, undefined);
    }
    assert.deepEqual(db.prepare("SELECT phase, report FROM tasks WHERE project = 'web' AND phase <> 'done'").all(), []);
  }
  // What had ended can be read, and says why it doesn't go on.
  assert.match((await s.post(`/api/chats/${id}/messages`, { text: "more" })).error, /its project web was removed/);
  assert.match((await s.post(`/api/chats/${id}/retry`)).error, /its project web was removed/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
  db.close();
  assert.match((await s.post("/api/projects/remove", { id: "web" })).error, /there is no project called web/);
});

test("it listens where it is told to, also with IPv6, and answers to the names in the list and no other", async (t) => {
  if (!Object.values(networkInterfaces()).flat().some((i) => i.address === "::1")) return t.skip("this machine has no IPv6");
  const state = path.join(folder(), "state");
  assert.equal((await pleico(state, ["passwd"], { input: PASSWORD })).code, 0);
  const s = await start({ PLEICO_DATA: state, PLEICO_LISTEN: "::", PLEICO_HOST: "box.lan, Pleico.example" }, undefined, true);
  const port = new URL(s.base).port, six = `http://[::1]:${port}`;
  // Both kinds of address reach the same socket.
  for (const base of [s.base, six]) assert.equal((await ask(base, "/healthz")).status, 200);
  for (const [host, status] of [["box.lan", 200], [`pleico.example:${port}`, 200], ["evil.example", 403], ["box.lan.evil.example", 403], ["*", 403], ["[fd00::1]", 403]]) assert.equal((await ask(six, "/healthz", { headers: { host } })).status, status, host);
  // Who comes over IPv6 is counted as such, and IPv4 visitors by their own address.
  for (let i = 0; i < 5; i++) assert.equal((await logIn(six, "wrong password")).status, 403);
  assert.equal((await logIn(six, PASSWORD)).status, 429);
  const cookie = cookieOf(await logIn(s.base, PASSWORD));
  const { sessions } = JSON.parse((await ask(s.base, "/api/access", { headers: { cookie } })).text);
  assert.equal(sessions[0].address, "127.0.0.1");
  const env = { PLEICO_PORT: port, PLEICO_LISTEN: "::" };
  assert.match((await pleico(state, ["status"], { env })).out, new RegExp(`The server runs at http://\\[::1\\]:${port}`));

  // One address alone, which needs no password while it is this machine's own.
  const alone = path.join(folder(), "state"), only = await freePort();
  const child = spawn(bin, ["serve"], { env: { PATH: process.env.PATH, HOME: path.dirname(alone), PLEICO_DATA: alone, PLEICO_SHARE: path.resolve(import.meta.dirname, ".."), PLEICO_PORT: String(only), PLEICO_LISTEN: "::1" }, stdio: "ignore" });
  cleanups.push(() => child.kill("SIGKILL"));
  for (let i = 0; ; i++) { try { assert.equal((await ask(`http://[::1]:${only}`, "/healthz")).status, 200); break; } catch (e) { if (i > 100) throw e; await sleep(50); } }
  await assert.rejects(ask(`http://127.0.0.1:${only}`, "/healthz"), /ECONNREFUSED/);
  assert.match((await pleico(alone, ["serve"], { env: { PLEICO_LISTEN: "box.lan" } })).err, /has to be an IP address/);
});
