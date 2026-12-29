# pleico

A small web-based coding agent written in Blood. It works with the Anthropic API, the OpenAI API and your own Claude subscription, compacts long conversations, and can develop and deploy itself.

```sh
export ANTHROPIC_API_KEY=...   # and/or OPENAI_API_KEY
nix run . -- up                # then open http://localhost:7717
```

A binary from `blood build` works too when started in this checkout, once you have run `npm ci --omit=optional` in `claude-service`.

Run from this checkout, the agent works on its own source by default. For the Claude subscription, install Claude Code 2.1.327 or newer and log in with `claude`, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. It is meant for your own use only: Anthropic doesn't allow offering a claude.ai login to others without approval.

A reviewer model approves safe tool calls and asks you about the rest. It is a convenience, not a sandbox: approved commands run with your full permissions. Turn it off in Settings to approve every call yourself.

## Projects

A project is a folder with its own rules, memory, environment, dev shell and model profile.

- **Rules** allow, ask or deny tool calls by tool, command and target. The first that fits decides, and what none covers goes to the approver, or wherever you set it. "Always allow this" on a question adds a rule for exactly that call.
- **Instructions:** `AGENTS.md` files (in the folder, in subfolders the agent works in, in `~/.agents`) and rules in `.agents/rules` are given to the model when they apply.
- **Skills** are found in `.agents/skills`, `.claude/skills` and `.codex/skills`, in the project and in your home folder.
- **Memory** is markdown the agent keeps for later chats, one for everything and one per project. You can read and edit it under Knowledge.

## Tasks

Every chat is a task. You can write to it while it works, and it reads your message before its next step.

- **Subtasks:** the agent can hand work to subtasks, which report back to it. The approver judges their calls by what *you* asked for.
- **Queue:** limit how many tasks run at once, for everything or per project.
- **Budgets:** tokens, dollars or minutes per task pause it when they are used up; a project can also have a price per day.
- **Pause** lets running calls finish, **Stop** kills them, and **Cancel** ends the task and its subtasks for good.

## LLM profiles

Under **Settings** you define providers (Anthropic, OpenAI, a Claude subscription, or anything that speaks Chat Completions: DeepSeek, OpenRouter, Ollama, vLLM and so on) and profiles on them: model, effort, context window, prices. Each chat has a profile, which you can change at any time in its header.

- **Fallback:** when a profile's provider fails or is out of credit, another profile takes over for the rest of the turn. A request the provider rejects as wrong is not sent elsewhere.
- **Escalation:** a chat moves to a stronger profile for good, when the model asks for it or after a number of failed tool calls in a row.
- **Roles:** the approver and compaction can have profiles of their own.
- **Kinds of work** give a chat instructions, a profile and a limited set of tools. `explore`, `review`, `code` and `research` are there from the start. The limit is on tools: a kind that has the shell can still change files with it.

API keys entered there are stored unencrypted in the state folder, readable only by you. Without one, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or the variable you name is used.

## MCP servers

Add remote MCP servers (Streamable HTTP) under **MCP servers**: with an OAuth sign-in, a bearer token, or no authentication. Their tools work with every provider and go through the same approval. For OAuth servers that can't register clients by themselves, create a client there with the redirect address `http://localhost:7717/oauth/callback` and enter its ID. Credentials are stored unencrypted in the state folder, readable only by you. Local (stdio) servers and the old SSE transport are not supported.

## Settings from the environment

| Variable | Meaning |
|---|---|
| `PLEICO_PORT` | Port, default 7717 |
| `PLEICO_DATA` | State folder, default `~/.local/state/pleico`. Everything but memory files and job output is in `pleico.db`, a SQLite database |
| `PLEICO_SOURCE` | The checkout to deploy from; set by itself when started inside one |
| `PLEICO_CLAUDE_BIN` | Path of `claude` if it isn't on `PATH` |
| `PLEICO_LISTEN_ALL=1`, `PLEICO_HOST` | Listen on all interfaces, and the host name to accept. **There is no login**: only do this behind something that has one |
| `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` | Other endpoints |

Blood and its TLS are pre-alpha and unaudited. API keys for Anthropic and OpenAI travel over that TLS.

`nix develop` gives you Blood, Clang 19, lld and Node. See [AGENTS.md](AGENTS.md) for the design and the checks.
