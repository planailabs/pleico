// Stand-ins for the tests: the Agent SDK's side of the tool server, and a remote MCP server that
// can want nothing, a bearer token, a header, or OAuth with registration, PKCE and short-lived tokens.
// Run as a program, it is an MCP server on stdio. And a push service.
import http from "node:http";
import https from "node:https";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createDecipheriv, createECDH, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** Makes a database the way pleico does, from the migrations in its source. */
export function createDatabase(dir) {
  const source = readFileSync(new URL("../src/schema.blood", import.meta.url), "utf8");
  const db = new DatabaseSync(path.join(dir, "pleico.db"));
  // At once, or the disk is waited for after each statement.
  db.exec("BEGIN");
  for (const [, sql] of source.matchAll(/^const [A-Z_0-9]+: str = r#"(.*?)"#/gms)) db.exec(sql);
  db.exec("COMMIT");
  return db;
}

/** Connects to the tools in Agent SDK options the way the SDK does. */
export async function sdkClient(options) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fake-sdk", version: "1" });
  await Promise.all([options.mcpServers.pleico.instance.connect(a), client.connect(b)]);
  return client;
}

export const ECHO_SCHEMA = { type: "object", properties: { item: { type: "object", properties: { tags: { type: "array", items: { type: "string", enum: ["a", "b"] } } } } }, required: ["item"] };

/**
 * @param {"none" | "bearer" | "header" | "oauth"} kind
 * `slow`: it has the tools look, which says that it only reads, and change, which says that it destroys nothing; both take `ms`. `most` is how many ran at once.
 * With `together`, a call ends only once so many have run at once: that shows it on a busy machine too, where one may begin late.
 */
export async function fakeMcp(kind, { slow = false } = {}) {
  let busy = 0;
  const log = { most: 0, order: [], calls: [], tokens: 0, refreshes: 0, registrations: [], scopes: [] };
  const codes = new Map();
  let access = kind === "bearer" ? "sesame" : null;
  let refreshToken = null;

  const mcp = () => {
    const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, (r) => (r.params?.cursor
      ? { tools: [{ name: "fail", description: "Always fails", inputSchema: { type: "object" } }, ...(slow ? [{ name: "look", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "change", inputSchema: { type: "object" }, annotations: { destructiveHint: false } }] : [])] }
      : { tools: [{ name: "echo.item", description: "Echoes", inputSchema: ECHO_SCHEMA }], nextCursor: "2" }));
    s.setRequestHandler(CallToolRequestSchema, async (r) => {
      log.calls.push(r.params);
      const { ms, n, together = 1, lines, text = lines ? Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") : `did ${n}` } = r.params.arguments ?? {};
      if (ms) {
        log.most = Math.max(log.most, ++busy);
        log.order.push(`+${n}`);
        for (let i = 0; log.most < together && i < 1500; i++) await new Promise((done) => setTimeout(done, 10));
        await new Promise((done) => setTimeout(done, ms));
        busy--;
        log.order.push(`-${n}`);
        return { content: [{ type: "text", text }] };
      }
      if (r.params.name === "fail") return { isError: true, content: [{ type: "text", text: "it failed" }] };
      return { content: [{ type: "text", text: `echo ${JSON.stringify(r.params.arguments)}` }] };
    });
    return s;
  };

  const server = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, base);
    let raw = "";
    for await (const c of req) raw += c;
    const json = (status, body, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (kind === "oauth") {
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], grant_types_supported: ["authorization_code", "refresh_token"] });
      if (url.pathname === "/register") {
        const wanted = JSON.parse(raw);
        log.registrations.push(wanted);
        return json(201, { ...wanted, client_id: `client-${log.registrations.length}` });
      }
      if (url.pathname === "/authorize") {
        // The user says yes at once.
        const q = url.searchParams, code = randomUUID();
        log.scopes.push(q.get("scope"));
        codes.set(code, q.get("code_challenge"));
        return res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${q.get("state")}` }).end();
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(raw);
        if (form.get("grant_type") === "refresh_token") {
          if (form.get("refresh_token") !== refreshToken) return json(400, { error: "invalid_grant" });
          log.refreshes++;
        } else {
          const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
          if (!codes.has(form.get("code")) || codes.get(form.get("code")) !== challenge) return json(400, { error: "invalid_grant" });
          codes.delete(form.get("code"));
        }
        access = `access-${++log.tokens}`;
        refreshToken = `refresh-${log.tokens}`;
        return json(200, { access_token: access, refresh_token: refreshToken, token_type: "Bearer", expires_in: 3600 });
      }
    }
    if (url.pathname !== "/mcp") return json(404, {});
    if (kind === "header" && req.headers["x-api-key"] !== "Token sesame") return json(403, { error: `not ${req.headers["x-api-key"]}` });
    if (["bearer", "oauth"].includes(kind) && (!access || req.headers.authorization !== `Bearer ${access}`)) return json(401, {}, { "www-authenticate": kind === "oauth" ? `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` : "Bearer" });
    if (req.method !== "POST") return res.writeHead(405).end();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp().connect(transport);
    await transport.handleRequest(req, res, JSON.parse(raw));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    log,
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    /** The access token stops working; the refresh token still does, unless `all`. */
    expire: (all) => { access = null; if (all) refreshToken = null; },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

// Only for 127.0.0.1 in these tests; web-push speaks nothing but https.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgeS7gGJS69IGDb0OF
V9lnFdSFygoewKbFCm6B3lWptaShRANCAARk1VLbyYr6ubLWoGFEBlApPyly9VUQ
fDYRbuzku9gOD5Q/ltRh1kDsghPWD4ZfqvAiNgRuOSr8JT68+AAkY3g0
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIURDQ9SQ4AYc7G/kgtbWVhzFVVviowCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIyOTExMzAzNVoYDzIxMjYxMjA1
MTEzMDM1WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARk1VLbyYr6ubLWoGFEBlApPyly9VUQfDYRbuzku9gOD5Q/ltRh1kDs
ghPWD4ZfqvAiNgRuOSr8JT68+AAkY3g0o2QwYjAdBgNVHQ4EFgQUsMM0te124cDn
Kn/5x6aFP1RDk18wHwYDVR0jBBgwFoAUsMM0te124cDnKn/5x6aFP1RDk18wDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC
IGxgNXvn/NdLoAM3gJUzTaCgVpiy9tIb5S1tOmql8jFZAiEA5JhigQfXHPX2kTos
qz1eE0Fgbn034durZ3coYyni50k=
-----END CERTIFICATE-----`;

/** What a browser does with a push message: RFC 8291 and RFC 8188. */
function decrypt(body, ecdh, auth) {
  const hmac = (key, ...data) => data.reduce((h, d) => h.update(d), createHmac("sha256", key)).digest();
  const salt = body.subarray(0, 16), size = body[20], sender = body.subarray(21, 21 + size), text = body.subarray(21 + size);
  const ikm = hmac(hmac(auth, ecdh.computeSecret(sender)), "WebPush: info\0", ecdh.getPublicKey(), sender, Buffer.from([1]));
  const prk = hmac(salt, ikm);
  const open = createDecipheriv("aes-128-gcm", hmac(prk, "Content-Encoding: aes128gcm\0\x01").subarray(0, 16), hmac(prk, "Content-Encoding: nonce\0\x01").subarray(0, 12));
  open.setAuthTag(text.subarray(-16));
  const plain = Buffer.concat([open.update(text.subarray(0, -16)), open.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString("utf8");
}

/** A push service with one subscribed browser. `status` is what it answers. */
export async function fakePush() {
  const ecdh = createECDH("prime256v1"), auth = randomBytes(16);
  ecdh.generateKeys();
  const push = { status: 201, got: [] };
  const server = https.createServer({ key: KEY, cert: CERT }, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    push.got.push({ headers: req.headers, message: JSON.parse(decrypt(Buffer.concat(chunks), ecdh, auth)) });
    res.writeHead(push.status).end("so be it");
  });
  https.globalAgent.options.ca = CERT;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  push.subscription = { endpoint: `https://127.0.0.1:${server.address().port}/push/1`, keys: { p256dh: ecdh.getPublicKey("base64url"), auth: auth.toString("base64url") } };
  push.close = () => { server.closeAllConnections(); server.close(); };
  return push;
}

/** On stdio: a tool that tells what the program was given, and one that only fails. */
async function stdioServer() {
  if (process.env.REFUSE) { console.error(`I refuse ${process.env.REFUSE}`); process.exit(1); }
  const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: "about", description: "Tells about itself", inputSchema: { type: "object" } }] }));
  s.setRequestHandler(CallToolRequestSchema, (r) => {
    if (r.params.name !== "about") throw new Error("no such tool");
    return { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), env: process.env }) }] };
  });
  await s.connect(new StdioServerTransport());
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await stdioServer();
