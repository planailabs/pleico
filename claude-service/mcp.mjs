// MCP servers: remote ones (Streamable HTTP) with no auth, a bearer token, a header of their own, or
// OAuth, and programs that run here (stdio). The official SDK does the protocol and all of OAuth:
// discovery, client registration, PKCE and token refresh.
//
// Servers with their credentials are in `mcp_servers`; only this service reads those. `mcp_tools` has
// the tools as of the last connect or refresh. pleico builds its requests from it, so a server that
// is down for a moment doesn't change the prompt.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError as ProtocolError } from "@modelcontextprotocol/sdk/types.js";
import { readSecrets } from "./secrets.mjs";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

const CALL_TIMEOUT_MS = 10 * 60 * 1000;
const SIGN_IN_WITHIN_MS = 10 * 60 * 1000;

/** An error whose message is meant for the user. */
export class McpError extends Error {}

/** Puts secrets in for `$NAME` and `${NAME}`. */
function fill(text, secrets) {
  return text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, a, b) => secrets.get(a ?? b) ?? (() => { throw new McpError(`There is no secret called ${a ?? b} that this server may use. Add it in the settings, or under Secrets in the project.`); })());
}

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

/** What a script gets: the data itself, if the server sends any, also as text. */
export function resultValue(result) {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = resultText(result);
  if (/^\s*[[{]/.test(text)) try { return JSON.parse(text); } catch { /* then it is only a text */ }
  return text;
}

export function createMcp(dir) {
  const clients = new Map(); // name -> {key, client: Promise<Client>}
  const signIns = new Map(); // state -> {name, provider, expires}
  const works = new Map(); // name -> what is being done with it right now; anything else that ends has no say any more
  const signInPages = new Map(); // name -> {url, expires}: the page the user has to open

  /**
   * How a server stands: busy (something slow is being done), off, problem, signing-in (the user has to
   * open a page), signed-out, or ready.
   */
  function phaseOf(name, s) {
    if (works.has(name)) return "busy";
    if (!s.enabled) return "off";
    if (s.problem) return "problem";
    if (s.auth !== "oauth" || s.tokens) return "ready";
    return signInPages.get(name)?.expires > Date.now() ? "signing-in" : "signed-out";
  }
  const mustBeIdle = (name) => { if (works.has(name)) throw new McpError(`${name} is still busy.`); };

  // pleico makes the database and its tables; it may be a moment later than this service.
  let opened;
  const db = () => (opened ??= new DatabaseSync(path.join(dir, "pleico.db"), { timeout: 15000 }));
  const COLUMNS = { url: "url", auth: "auth", token: "token", clientId: "client_id", clientSecret: "client_secret", registration: "registration", redirect: "redirect", tokens: "tokens", problem: "problem", project: "project", enabled: "enabled", description: "description", offer: "offer", scopes: "scopes", header: "header", headerValue: "header_value", command: "command", args: "args", env: "env" };
  const JSON_FIELDS = ["registration", "tokens", "args", "env"];
  /** Fields that are empty or NULL in the database are undefined here. */
  const fromRow = (row) => Object.fromEntries(Object.entries(COLUMNS).map(([field, column]) => [field, row[column] === "" || row[column] === null ? undefined : JSON_FIELDS.includes(field) ? JSON.parse(row[column]) : row[column]]));
  // Read every time: during a deploy, two of these services run side by side.
  const find = (name) => { const row = db().prepare("SELECT * FROM mcp_servers WHERE name = ?").get(name ?? ""); return row && fromRow(row); };
  const server = (name) => find(name) ?? (() => { throw new McpError(`There is no MCP server called ${name}.`); })();
  const update = (name, change) => {
    for (const [field, value] of Object.entries(change)) {
      db().prepare(`UPDATE mcp_servers SET ${COLUMNS[field]} = ? WHERE name = ?`).run(value === undefined ? "" : JSON_FIELDS.includes(field) ? JSON.stringify(value) : value, name);
    }
  };
  const saveTools = (name, tools) => {
    db().exec("BEGIN IMMEDIATE");
    try {
      db().prepare("DELETE FROM mcp_tools WHERE server = ?").run(name);
      const add = db().prepare("INSERT INTO mcp_tools (name, server, tool, description, schema, reads, destructive, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const t of tools) add.run(t.name, name, t.tool, t.description, t.schema, t.reads ? 1 : 0, t.destructive ? 1 : 0, t.output);
      db().exec("COMMIT");
    } catch (e) { db().exec("ROLLBACK"); throw e; }
  };

  /** The SDK's view of one server's OAuth state. `redirect` is set only while the user signs in. */
  function provider(name, redirect) {
    const state = randomUUID(), { url } = server(name);
    // Tokens and clients are only for the address they came from, which may have changed since.
    const here = () => { const s = server(name); if (s.url !== url) throw new McpError(`${name} was changed meanwhile.`); return s; };
    const p = {
      authorizationUrl: null,
      stateValue: state,
      get redirectUrl() { return redirect ?? here().redirect; },
      get clientMetadata() {
        return { client_name: "pleico", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: here().clientSecret ? "client_secret_post" : "none", scope: here().scopes };
      },
      state: () => state,
      clientInformation: () => {
        const s = here();
        if (s.clientId) return { client_id: s.clientId, ...(s.clientSecret ? { client_secret: s.clientSecret } : {}) };
        // A registration is only good for the redirect address it was made with.
        return s.registration && s.redirect === p.redirectUrl ? s.registration : undefined;
      },
      saveClientInformation: (registration) => { here(); update(name, { registration, redirect: p.redirectUrl }); },
      tokens: () => here().tokens,
      saveTokens: (tokens) => { here(); update(name, { tokens }); },
      redirectToAuthorization: (url) => {
        // In the middle of a turn there is nobody to redirect.
        if (!redirect) throw new McpError(`${name} needs you to sign in again, on the MCP page.`);
        p.authorizationUrl = url.href;
      },
      saveCodeVerifier: (verifier) => { p.verifier = verifier; },
      codeVerifier: () => p.verifier,
      discoveryState: () => p.discovery,
      saveDiscoveryState: (d) => { p.discovery = d; },
      invalidateCredentials: (scope) => {
        here();
        if (scope === "all" || scope === "tokens") update(name, { tokens: undefined });
        if (scope === "all" || scope === "client") update(name, { registration: undefined });
        if (scope === "all" || scope === "discovery") p.discovery = undefined;
      },
    };
    return p;
  }

  /** All that a connection is made from. `key` tells whether an open one is still the right one. */
  function settings(name) {
    const s = server(name);
    if (!s.enabled) throw new McpError(`${name} is switched off, on the MCP page.`);
    const secrets = readSecrets(db(), dir, s.project);
    const headerValue = s.auth === "header" ? fill(s.headerValue, secrets) : undefined;
    const env = Object.fromEntries((s.env ?? []).map((v) => [v.name, fill(v.value, secrets)]));
    return { ...s, headerValue, env, key: JSON.stringify([s.url, s.auth, s.token, s.header, headerValue, s.command, s.args, env, s.project]) };
  }

  async function run(name, s, client) {
    const folder = s.project && db().prepare("SELECT folder FROM projects WHERE id = ?").get(s.project)?.folder;
    // The SDK passes on PATH, HOME and the like, but none of our own keys.
    const transport = new StdioClientTransport({ command: s.command, args: s.args, env: s.env, cwd: folder ?? homedir(), stderr: "pipe" });
    let said = "";
    transport.stderr.on("data", (d) => { said = (said + d).slice(-1500); });
    try { await client.connect(transport, { timeout: 60000 }); } catch (e) {
      await client.close();
      throw new McpError(`${name} did not start: ${e.message}${said.trim() ? `\n${said.trim()}` : ""}`);
    }
    return client;
  }

  async function connect(name, s, client) {
    if (s.auth === "command") return run(name, s, client);
    const options = { requestInit: { redirect: "error" } };
    if (s.auth === "bearer") options.requestInit.headers = { Authorization: `Bearer ${s.token}` };
    if (s.auth === "header") options.requestInit.headers = { [s.header]: s.headerValue };
    if (s.auth === "oauth") options.authProvider = provider(name);
    await client.connect(new StreamableHTTPClientTransport(new URL(s.url), options), { timeout: 30000 });
    return client;
  }

  function open(name) {
    const s = settings(name), old = clients.get(name);
    if (old?.key === s.key) return old.client;
    if (old) drop(name);
    const client = new Client({ name: "pleico", version: "0.1.0" });
    const mine = { key: s.key, client: connect(name, s, client) };
    client.onclose = () => { if (clients.get(name) === mine) clients.delete(name); };
    clients.set(name, mine);
    return mine.client;
  }

  /** Closing ends a local server's process. */
  function drop(name) {
    const old = clients.get(name);
    clients.delete(name);
    return old?.client.then((c) => c.close()).catch(() => {});
  }

  // Servers also change behind our back: a project is removed with its servers, a secret is replaced,
  // or the service of the next release does the work. No program may go on running after that.
  const sweep = setInterval(() => {
    for (const [name, c] of clients) {
      let same = false;
      try { same = settings(name).key === c.key; } catch {}
      if (!same) drop(name);
    }
  }, 5000);
  sweep.unref();

  /** An error's message goes to the page, the log and the model, so it must not repeat credentials. */
  function withoutSecrets(name, text) {
    const s = find(name);
    let values = [s?.token];
    try { values.push(...readSecrets(db(), dir, s?.project).values()); } catch {}
    for (const v of values) if (v?.length >= 4) text = text.replaceAll(v, "***");
    return text;
  }

  function explain(name, e) {
    if (e instanceof McpError) return new McpError(withoutSecrets(name, e.message));
    if (e instanceof UnauthorizedError || e?.code === 401) {
      return new McpError(server(name).auth === "oauth" ? `${name} needs you to sign in, on the MCP page.` : `${name} refused the credentials.`);
    }
    return new McpError(withoutSecrets(name, `${name}: ${e?.cause?.message ?? e?.message ?? e}`));
  }

  async function withClient(name, use) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await use(await open(name));
      } catch (e) {
        // A program that merely refused a call may have work of others going on, so it stays.
        if (!(find(name)?.auth === "command" && e instanceof ProtocolError && e.code !== ErrorCode.ConnectionClosed)) drop(name);
        // 404 means the server forgot our session, so it didn't act on the request. Nothing else
        // is tried twice: the call may have had its effect.
        if (e?.code === 404 && attempt === 0) continue;
        throw explain(name, e);
      }
    }
  }

  async function refresh(name) {
    server(name);
    let key;
    // Another server may have taken its name since, or it another address.
    const changed = () => { try { return key !== undefined && settings(name).key !== key; } catch { return true; } };
    try {
      ({ key } = settings(name));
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
      if (changed()) throw new McpError(`${name} was changed meanwhile; refresh it again.`);
      const names = toolNames(name, found.map((t) => t.name));
      saveTools(name, found.map((t, i) => ({ name: names[i], description: (t.description ?? t.title ?? t.name).slice(0, 4000), schema: JSON.stringify(t.inputSchema), tool: t.name, output: t.outputSchema ? JSON.stringify(t.outputSchema) : "", reads: t.annotations?.readOnlyHint === true,
        // What it doesn't say counts as destructive, as MCP has it.
        destructive: t.annotations?.readOnlyHint !== true && t.annotations?.destructiveHint !== false })));
      update(name, { problem: undefined });
    } catch (e) {
      if (!changed()) update(name, { problem: e.message });
      throw e;
    }
  }

  /** Runs something slow without anyone waiting; how it went shows up in `list`. */
  function background(name, work) {
    mustBeIdle(name);
    const mine = {};
    works.set(name, mine);
    signInPages.delete(name);
    update(name, { problem: undefined });
    return Promise.resolve().then(() => works.get(name) === mine && work()).catch((e) => {
      if (!(e instanceof McpError)) console.error(e);
      if (works.get(name) === mine) update(name, { problem: e.message });
    }).finally(() => { if (works.get(name) === mine) works.delete(name); });
  }

  /** Ends every sign-in to a server that was begun. */
  function forget(name) {
    signInPages.delete(name);
    for (const [state, s] of signIns) if (s.name === name) signIns.delete(state);
  }

  const api = {
    list: () => {
      const tools = db().prepare("SELECT server, tool FROM mcp_tools ORDER BY name").all();
      return db().prepare("SELECT * FROM mcp_servers ORDER BY name").all().map((row) => [row.name, fromRow(row)]).map(([name, s]) => ({
        name, url: s.url ?? "", auth: s.auth, project: s.project ?? "", enabled: !!s.enabled, description: s.description ?? "", offer: s.offer, scopes: s.scopes ?? "",
        header: s.header ? `${s.header}: ${s.headerValue}` : "", command: s.command ? [s.command, ...s.args].join(" ") : "", env: (s.env ?? []).map((v) => v.name),
        // For who changes it. What isn't just the name of a secret may be one, so that isn't shown.
        form: { header: s.header ?? "", headerValue: s.headerValue ?? "", command: s.command ?? "", args: s.args ?? [], env: (s.env ?? []).map((v) => (/^\$(\w+|\{\w+\})$/.test(v.value) ? v : { name: v.name })), clientId: s.clientId ?? "", token: !!s.token, clientSecret: !!s.clientSecret }, signedIn: s.auth !== "oauth" || !!s.tokens, problem: s.problem ?? "", busy: works.has(name), phase: phaseOf(name, s), signInUrl: phaseOf(name, s) === "signing-in" ? signInPages.get(name).url : "",
        tools: tools.filter((t) => t.server === name).map((t) => t.tool),
      }));
    },

    /**
     * Checks and saves a new server, or with `old` what the user made of that one. What isn't shown to them
     * stays if it is left out (`keepEnv` names variables), but never for another address or program: those
     * don't get the old one's credentials. Returns whether it has to be signed in to anew.
     */
    save: ({ name, url, auth: kind, token, clientId, clientSecret, project, description, scopes, header, headerValue, command, args = [], env = [], keepEnv = [], offer }, old) => {
      if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(name ?? "")) throw new McpError("The name may have up to 20 lowercase letters, digits and dashes.");
      if (!["none", "bearer", "oauth", "header", "command"].includes(kind)) throw new McpError("Unknown kind of authentication.");
      const href = kind === "command" ? "" : checkUrl(url);
      const same = !!old && old.auth === kind && (kind === "command" ? old.command === command?.trim() && JSON.stringify(old.args ?? []) === JSON.stringify(args) : old.url === href);
      if (kind === "bearer" && !token) { if (same) token = old.token; else if (old) throw new McpError("Enter the token. The old one is only for the old address."); }
      if (kind === "bearer" && !/^[\x21-\x7e]+$/.test(token ?? "")) throw new McpError("Enter the token, without spaces.");
      if (project && !db().prepare("SELECT 1 FROM projects WHERE id = ?").get(project)) throw new McpError(`There is no project called ${project}.`);
      const secrets = readSecrets(db(), dir, project);
      if (kind === "header") {
        if (!/^[A-Za-z0-9-]+$/.test(header ?? "")) throw new McpError("Enter the header's name, such as X-Api-Key.");
        if (!/\$\w|\$\{\w/.test(headerValue ?? "")) throw new McpError("The header's value has to take its credential from a secret, such as: Token $MY_KEY");
        if (!/^[\x20-\x7e]+$/.test(fill(headerValue, secrets))) throw new McpError("The header's value has characters that aren't allowed there.");
      }
      if (kind === "oauth" && !/^[\x21\x23-\x5b\x5d-\x7e ]*$/.test(scopes ?? "")) throw new McpError("Scopes are words with spaces between them.");
      if (kind === "command") {
        if (!command?.trim() || [command, ...args].some((a) => /[\0\n]/.test(a))) throw new McpError("Enter the program to run.");
        env = [...env, ...keepEnv.map((n) => {
          const kept = old?.env?.find((v) => v.name === n);
          if (!kept) throw new McpError(`Not a NAME=value line: ${n}`);
          if (!same) throw new McpError(`Enter the value of ${n} again. The old one is only for the old program and its arguments.`);
          return kept;
        })];
        for (const v of env) {
          if (!/^[A-Za-z_]\w*$/.test(v.name)) throw new McpError(`${v.name} is not a variable's name.`);
          fill(v.value, secrets);
        }
      }
      if (!old && find(name)) throw new McpError(`There already is a server called ${name}.`);
      const id = kind === "oauth" ? clientId ?? "" : "", sameClient = same && (old.clientId ?? "") === id;
      const secret = !id || clientSecret === "-" ? "" : clientSecret || (sameClient ? old.clientSecret : "") || "";
      const asked = kind === "oauth" ? (scopes ?? "").split(/\s+/).filter(Boolean).join(" ") : "";
      const row = {
        url: href, auth: kind, token: kind === "bearer" ? token : "", client_id: id, client_secret: secret, project: project || null, description: (description ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
        scopes: asked, header: kind === "header" ? header : "", header_value: kind === "header" ? headerValue : "",
        command: kind === "command" ? command.trim() : "", args: JSON.stringify(kind === "command" ? args : []), env: JSON.stringify(kind === "command" ? env : []), offer: offer ?? "auto",
      };
      const anew = !sameClient || (old.scopes ?? "") !== asked;
      if (old && anew) Object.assign(row, { tokens: "", registration: "", redirect: "" });
      const columns = Object.keys(row);
      if (old) db().prepare(`UPDATE mcp_servers SET ${columns.map((c) => `${c} = ?`).join(", ")}, problem = '' WHERE name = ?`).run(...Object.values(row), name);
      else db().prepare(`INSERT INTO mcp_servers (name, ${columns.join(", ")}) VALUES (?${", ?".repeat(columns.length)})`).run(name, ...Object.values(row));
      // Those of another server would be offered and then not be there.
      if (old && !same) saveTools(name, []);
      return anew;
    },

    /** The slow steps, for the page: they return at once. */
    start: {
      add: (b) => {
        mustBeIdle(b.name);
        api.save(b);
        background(b.name, () => (b.auth === "oauth" ? api.start.askUser(b.name, b.redirect) : api.refresh(b.name)));
      },
      change: (b) => {
        mustBeIdle(b.name);
        const old = server(b.name), anew = api.save(b, old);
        // Nobody may come back to the new address with a code from the old one.
        if (anew) forget(b.name);
        drop(b.name);
        if (!old.enabled) return;
        if (b.auth !== "oauth") api.start.refresh(b.name); else if (anew) api.start.signIn(b.name, b.redirect); else if (old.tokens) api.start.refresh(b.name);
      },
      refresh: (name) => void background(name, () => api.refresh(name)),
      signIn: (name, redirect) => void background(name, () => api.start.askUser(name, redirect)),
      enable: (name) => {
        const s = server(name);
        update(name, { enabled: 1 });
        if (s.auth !== "oauth" || s.tokens) api.start.refresh(name);
      },
      askUser: async (name, redirect) => {
        const url = await api.signIn(name, redirect);
        if (url) signInPages.set(name, { url, expires: Date.now() + SIGN_IN_WITHIN_MS });
      },
      finish: (query) => {
        const q = new URLSearchParams(query);
        // First of all, because a state works only once.
        mustBeIdle(signIns.get(q.get("state"))?.name);
        const pending = api.take(q.get("state"));
        background(pending.name, () => api.complete(pending, q.get("code"), q.get("error_description") ?? q.get("error")));
      },
    },

    remove: (name) => {
      // Its tools go with it.
      db().prepare("DELETE FROM mcp_servers WHERE name = ?").run(name ?? "");
      forget(name);
      works.delete(name);
      drop(name);
    },

    /** Its tools stay known, but no task gets them. */
    disable: (name) => { server(name); update(name, { enabled: 0 }); drop(name); },

    /** Ends all connections and programs. */
    close: () => { clearInterval(sweep); return Promise.all([...clients.keys()].map(drop)); },

    refresh: (name) => { drop(name); return refresh(name); },

    /** Starts a sign-in; returns the page to send the user to, or "" if none is needed. */
    signIn: async (name, redirect) => {
      const s = server(name);
      if (s.auth !== "oauth") throw new McpError(`${name} doesn't use OAuth.`);
      update(name, { tokens: undefined });
      const p = provider(name, redirect);
      try {
        const result = await auth(p, { serverUrl: s.url, scope: s.scopes });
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

    /** `whole`: a script asks, which gets the data and not only a text. */
    call: async ({ server: name, tool, input, whole }) => {
      const result = await withClient(name, (c) => c.callTool({ name: tool, arguments: input }, undefined, { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true }));
      if (whole && !result.isError) return { value: resultValue(result), error: false };
      return { text: resultText(result), error: !!result.isError };
    },
  };
  return api;
}
