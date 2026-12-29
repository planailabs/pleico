// Stand-ins for the tests: the Agent SDK's side of the tool server, and a remote MCP server that
// can want nothing, a bearer token, or OAuth with registration, PKCE and short-lived tokens.
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** Makes a database the way pleico does, from the migrations in its source. */
export function createDatabase(dir) {
  const source = readFileSync(new URL("../src/schema.blood", import.meta.url), "utf8");
  const db = new DatabaseSync(path.join(dir, "pleico.db"));
  for (const [, sql] of source.matchAll(/^const [A-Z_0-9]+: str = r#"(.*?)"#/gms)) db.exec(sql);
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

/** @param {"none" | "bearer" | "oauth"} kind */
export async function fakeMcp(kind) {
  const log = { calls: [], tokens: 0, refreshes: 0, registrations: [] };
  const codes = new Map();
  let access = kind === "bearer" ? "sesame" : null;
  let refreshToken = null;

  const mcp = () => {
    const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, (r) => (r.params?.cursor
      ? { tools: [{ name: "fail", description: "Always fails", inputSchema: { type: "object" } }] }
      : { tools: [{ name: "echo.item", description: "Echoes", inputSchema: ECHO_SCHEMA }], nextCursor: "2" }));
    s.setRequestHandler(CallToolRequestSchema, (r) => {
      log.calls.push(r.params);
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
    if (kind !== "none" && (!access || req.headers.authorization !== `Bearer ${access}`)) return json(401, {}, { "www-authenticate": kind === "oauth" ? `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` : "Bearer" });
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
