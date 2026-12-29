# pleico

A small web-based coding agent written in Blood. It works with the Anthropic API, the OpenAI API and your own Claude subscription, compacts long conversations, and can develop and deploy itself.

```sh
export ANTHROPIC_API_KEY=...   # and/or OPENAI_API_KEY
nix run . -- up                # then open http://localhost:7717
```

A binary from `blood build` works too when started in this checkout, once you have run `npm ci --omit=optional` in `claude-service`.

Run from this checkout, the agent works on its own source by default. For the Claude subscription, install Claude Code 2.1.327 or newer and log in with `claude`, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. It is meant for your own use only: Anthropic doesn't allow offering a claude.ai login to others without approval.

A reviewer model approves safe tool calls and asks you about the rest. It is a convenience, not a sandbox: approved commands run with your full permissions. Turn it off in Settings to approve every call yourself.

## MCP servers

Add remote MCP servers (Streamable HTTP) under **MCP servers**: with an OAuth sign-in, a bearer token, or no authentication. Their tools work with every provider and go through the same approval. For OAuth servers that can't register clients by themselves, create a client there with the redirect address `http://localhost:7717/oauth/callback` and enter its ID. Credentials are stored unencrypted in the state folder, readable only by you. Local (stdio) servers and the old SSE transport are not supported.

## Settings from the environment

| Variable | Meaning |
|---|---|
| `PLEICO_PORT` | Port, default 7717 |
| `PLEICO_DATA` | State folder, default `~/.local/state/pleico` |
| `PLEICO_SOURCE` | The checkout to deploy from; set by itself when started inside one |
| `PLEICO_CLAUDE_BIN` | Path of `claude` if it isn't on `PATH` |
| `PLEICO_LISTEN_ALL=1`, `PLEICO_HOST` | Listen on all interfaces, and the host name to accept. **There is no login**: only do this behind something that has one |
| `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` | Other endpoints |

Blood and its TLS are pre-alpha and unaudited. API keys for Anthropic and OpenAI travel over that TLS.

`nix develop` gives you Blood, Clang 19, lld and Node. See [AGENTS.md](AGENTS.md) for the design and the checks.
