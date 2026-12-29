// Remote MCP servers (Streamable HTTP) with no auth, a bearer token, or OAuth. The official SDK
// does the protocol and all of OAuth: discovery, client registration, PKCE and token refresh.
//
// mcp.json        servers and their credentials; only this service reads it
// mcp-tools.json  the tools as of the last connect or refresh; pleico builds its requests from it,
//                 so a server that is down for a moment doesn't change the prompt
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

const CALL_TIMEOUT_MS = 10 * 60 * 1000;
const SIGN_IN_WITHIN_MS = 10 * 60 * 1000;

/** An error whose message is meant for the user. */
export class McpError extends Error {}

function isLocal(url) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function checkUrl(text) {
  let url;
  try { url = new URL(text); } catch { throw new McpError("That is not a valid URL."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url))) throw new McpError("The URL must start with https:// (http:// only for this computer).");
  if (url.username || url.password) throw new McpError("Put credentials in the token field, not in the URL.");
  return url.href;
}

/** Unique function names that both model APIs accept, with room for the Agent SDK's prefix. */
export function toolNames(server, names) {
  const used = new Set();
  return names.map((name) => {
    const clean = `${server}__${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    let out = clean.slice(0, 50);
    for (let i = 2; used.has(out); i++) out = `${clean.slice(0, 46)}_${i}`;
    used.add(out);
    return out;
  });
}

/** What the model gets to read of a tool result. */
export function resultText(result) {
  const parts = (result.content ?? []).map((c) => {
    if (c.type === "text") return c.text;
    if (c.type === "resource" && c.resource.text !== undefined) return c.resource.text;
    if (c.type === "resource_link") return `${c.name}: ${c.uri}`;
    return `[${c.type} left out]`;
  });
  if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  return parts.join("\n");
}

export function createMcp(dir) {
  const file = path.join(dir, "mcp.json");
  const toolsFile = path.join(dir, "mcp-tools.json");
  const clients = new Map(); // name -> Promise<Client>
  const signIns = new Map(); // state -> {name, provider, expires}
  const busy = new Set();
  const signInUrls = new Map(); // name -> the page the user has to open

  // Read every time: during a deploy, two of these services run side by side.
  const read = (f, empty) => {
    let text;
    try { text = readFileSync(f, "utf8"); } catch (e) { if (e.code === "ENOENT") return empty; throw e; }
    return JSON.parse(text);
  };
  const write = (f, data) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${f}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
    renameSync(tmp, f);
  };
  const servers = () => read(file, {});
  const server = (name) => servers()[name] ?? (() => { throw new McpError(`There is no MCP server called ${name}.`); })();
  const update = (name, change) => {
    const all = servers();
    if (!all[name]) return;
    all[name] = { ...all[name], ...change };
    write(file, all);
  };
  const saveTools = (name, tools) => write(toolsFile, [...read(toolsFile, []).filter((t) => t.server !== name), ...tools].sort((a, b) => (a.name < b.name ? -1 : 1)));

  /** The SDK's view of one server's OAuth state. `redirect` is set only while the user signs in. */
  function provider(name, redirect) {
    const state = randomUUID();
    const p = {
      authorizationUrl: null,
      stateValue: state,
      get redirectUrl() { return redirect ?? server(name).redirect; },
      get clientMetadata() {
        return { client_name: "pleico", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: server(name).clientSecret ? "client_secret_post" : "none" };
      },
      state: () => state,
      clientInformation: () => {
        const s = server(name);
        if (s.clientId) return { client_id: s.clientId, ...(s.clientSecret ? { client_secret: s.clientSecret } : {}) };
        // A registration is only good for the redirect address it was made with.
        return s.registration && s.redirect === p.redirectUrl ? s.registration : undefined;
      },
      saveClientInformation: (registration) => update(name, { registration, redirect: p.redirectUrl }),
      tokens: () => server(name).tokens,
      saveTokens: (tokens) => update(name, { tokens }),
      redirectToAuthorization: (url) => {
        // In the middle of a turn there is nobody to redirect.
        if (!redirect) throw new McpError(`${name} needs you to sign in again, under MCP servers.`);
        p.authorizationUrl = url.href;
      },
      saveCodeVerifier: (verifier) => { p.verifier = verifier; },
      codeVerifier: () => p.verifier,
      discoveryState: () => p.discovery,
      saveDiscoveryState: (d) => { p.discovery = d; },
      invalidateCredentials: (scope) => {
        if (scope === "all" || scope === "tokens") update(name, { tokens: undefined });
        if (scope === "all" || scope === "client") update(name, { registration: undefined });
        if (scope === "all" || scope === "discovery") p.discovery = undefined;
      },
    };
    return p;
  }

  async function connect(name) {
    const s = server(name);
    const options = { requestInit: { redirect: "error" } };
    if (s.auth === "bearer") options.requestInit.headers = { Authorization: `Bearer ${s.token}` };
    if (s.auth === "oauth") options.authProvider = provider(name);
    const client = new Client({ name: "pleico", version: "0.1.0" });
    client.onclose = () => clients.delete(name);
    await client.connect(new StreamableHTTPClientTransport(new URL(s.url), options), { timeout: 30000 });
    return client;
  }

  function drop(name) {
    const old = clients.get(name);
    clients.delete(name);
    old?.then((c) => c.close()).catch(() => {});
  }

  function explain(name, e) {
    if (e instanceof McpError) return e;
    if (e instanceof UnauthorizedError || e?.code === 401) {
      return new McpError(server(name).auth === "oauth" ? `${name} needs you to sign in, under MCP servers.` : `${name} refused the credentials.`);
    }
    return new McpError(`${name}: ${e?.cause?.message ?? e?.message ?? e}`);
  }

  async function withClient(name, use) {
    for (let attempt = 0; ; attempt++) {
      if (!clients.has(name)) clients.set(name, connect(name));
      try {
        return await use(await clients.get(name));
      } catch (e) {
        drop(name);
        // 404 means the server forgot our session, so it didn't act on the request. Nothing else
        // is tried twice: the call may have had its effect.
        if (e?.code === 404 && attempt === 0) continue;
        throw explain(name, e);
      }
    }
  }

  async function refresh(name) {
    const s = server(name);
    try {
      const found = await withClient(name, async (c) => {
        const all = [];
        let cursor;
        do {
          const page = await c.listTools({ cursor }, { timeout: 30000 });
          all.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor);
        return all;
      });
      const names = toolNames(name, found.map((t) => t.name));
      saveTools(name, found.map((t, i) => ({ name: names[i], description: (t.description ?? t.title ?? t.name).slice(0, 4000), schema: JSON.stringify(t.inputSchema), server: name, tool: t.name, url: s.url })));
      update(name, { problem: undefined });
    } catch (e) {
      update(name, { problem: e.message });
      throw e;
    }
  }

  /** Runs something slow without anyone waiting; how it went shows up in `list`. */
  function background(name, work) {
    if (busy.has(name)) throw new McpError(`${name} is still busy.`);
    busy.add(name);
    signInUrls.delete(name);
    update(name, { problem: undefined });
    return Promise.resolve().then(work).catch((e) => {
      if (!(e instanceof McpError)) console.error(e);
      update(name, { problem: e.message });
    }).finally(() => busy.delete(name));
  }

  const api = {
    list: () => {
      const tools = read(toolsFile, []);
      return Object.entries(servers()).map(([name, s]) => ({
        name, url: s.url, auth: s.auth, signedIn: s.auth !== "oauth" || !!s.tokens, problem: s.problem ?? "", busy: busy.has(name), signInUrl: signInUrls.get(name) ?? "",
        tools: tools.filter((t) => t.server === name).map((t) => t.tool),
      }));
    },

    /** Checks and saves a server. */
    save: ({ name, url, auth: kind, token, clientId, clientSecret }) => {
      if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(name ?? "")) throw new McpError("The name may have up to 20 lowercase letters, digits and dashes.");
      if (!["none", "bearer", "oauth"].includes(kind)) throw new McpError("Unknown kind of authentication.");
      if (kind === "bearer" && !/^[\x21-\x7e]+$/.test(token ?? "")) throw new McpError("Enter the token, without spaces.");
      const all = servers();
      if (all[name]) throw new McpError(`There already is a server called ${name}.`);
      all[name] = { url: checkUrl(url), auth: kind };
      if (kind === "bearer") all[name].token = token;
      if (kind === "oauth" && clientId) Object.assign(all[name], { clientId, clientSecret: clientSecret || undefined });
      write(file, all);
    },

    /** The slow steps, for the page: they return at once. */
    start: {
      add: (b) => {
        api.save(b);
        background(b.name, () => (b.auth === "oauth" ? api.start.askUser(b.name, b.redirect) : api.refresh(b.name)));
      },
      refresh: (name) => void background(name, () => api.refresh(name)),
      signIn: (name, redirect) => void background(name, () => api.start.askUser(name, redirect)),
      askUser: async (name, redirect) => {
        const url = await api.signIn(name, redirect);
        if (url) signInUrls.set(name, url);
      },
      finish: (query) => {
        const q = new URLSearchParams(query);
        const pending = api.take(q.get("state"));
        background(pending.name, () => api.complete(pending, q.get("code"), q.get("error_description") ?? q.get("error")));
      },
    },

    remove: (name) => {
      const all = servers();
      delete all[name];
      signInUrls.delete(name);
      write(file, all);
      saveTools(name, []);
      drop(name);
    },

    refresh: (name) => { drop(name); return refresh(name); },

    /** Starts a sign-in; returns the page to send the user to, or "" if none is needed. */
    signIn: async (name, redirect) => {
      const s = server(name);
      if (s.auth !== "oauth") throw new McpError(`${name} doesn't use OAuth.`);
      update(name, { tokens: undefined });
      const p = provider(name, redirect);
      try {
        const result = await auth(p, { serverUrl: s.url });
        if (result === "AUTHORIZED") { await refresh(name); return ""; }
      } catch (e) { throw explain(name, e); }
      for (const [k, v] of signIns) if (v.expires < Date.now()) signIns.delete(k);
      signIns.set(p.stateValue, { name, provider: p, expires: Date.now() + SIGN_IN_WITHIN_MS });
      const url = new URL(p.authorizationUrl);
      // The user's browser is about to open this; a server must not turn it into javascript: or file:.
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url))) throw new McpError(`${name} wants to sign you in on a page that isn't secure.`);
      return url.href;
    },

    /** The user is back. `state` proves that this answers a sign-in started here; it works once. */
    take: (state) => {
      const pending = signIns.get(state);
      signIns.delete(state);
      if (!pending || pending.expires < Date.now()) throw new McpError("This sign-in is unknown or too old. Start it again from pleico.");
      return pending;
    },

    complete: async (pending, code, error) => {
      const { name, provider: p } = pending;
      if (!code) throw new McpError(`${name} did not sign you in: ${error || "no code was sent"}`);
      try { await auth(p, { serverUrl: server(name).url, authorizationCode: code }); } catch (e) { throw explain(name, e); }
      update(name, { redirect: p.redirectUrl });
      drop(name);
      await refresh(name);
      return name;
    },

    call: async ({ server: name, tool, input }) => {
      const result = await withClient(name, (c) => c.callTool({ name: tool, arguments: input }, undefined, { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true }));
      return { text: resultText(result), error: !!result.isError };
    },
  };
  return api;
}
