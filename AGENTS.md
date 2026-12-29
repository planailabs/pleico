# pleico

A coding agent for one user, written in [Blood](https://github.com/anomalyco/blood) (pre-alpha; pinned in `nix/blood.nix` and `package.blood`), with a web page and a small Node service for Claude subscriptions.

Work inside `nix develop`. Learn the language with `blood guide`, `blood guide language` and `blood guide traps`; look up signatures with `blood map --sig 'std.sys.*'`.

## Checks

```sh
blood check && blood test
blood build pleico.main -o /tmp/pleico && PLEICO_BIN=/tmp/pleico node --test test/*.test.mjs   # needs `npm ci --omit=optional` in claude-service
(cd claude-service && node --test)
nix build          # all of the above but the browser tests, in the sandbox; this is what a deploy runs
nix flake check    # the browser tests as well; run it before you deploy a change to web/
```

`test/browser.test.mjs` drives the page in Chromium. It takes `PLEICO_CHROMIUM` or a browser on `PATH`, and is skipped without one.

`nix build` only sees files that git tracks.

## Design

- **A turn is a process** (`pleico turn CHAT`), detached from the server. A Blood trap ends the whole process, so it must not be the server's; and a turn has to survive the restart its own deploy causes.
- **The log is the state.** Server and turns share only `chats/ID/`: `events.jsonl` is append-only, `lock` is held while a turn runs, `decisions/` holds the user's answers.
- **Requests only grow at the end** (`context.blood`). Claude refuses replayed thinking if the history before it changed. Compacted history, and history from another model, goes in as text before the first message.
- **Models** (`config.blood`, `provider.blood`): a profile names a provider, and a provider speaks one of four protocols. `Fault.fallback` marks errors that are the provider's trouble; only those move a turn to the fallback profile. Extra questions (approver, compaction) go through `ask_once`.
- **Projects** (`project.blood`) and **policy** (`policy.blood`): rules come before the approver. The matcher doesn't try to understand shell syntax: only plain command lines can be allowed by a pattern, and any fragment is enough to ask or deny. Keep it that way.
- **Knowledge** (`knowledge.blood`): `AGENTS.md`, rules, the skills list and the memory index are `context` events, logged once and again when they change. They are not in the system prompt, because every change there would cost the chat its native history.
- **The page** (`web/`) is plain ES modules without a build step. Model output is only ever set as `textContent`.
- [docs/ROADMAP.md](docs/ROADMAP.md) lists what is still to come from reagent. Tick things off in the commit that builds them.
- **Tasks** (`task.blood`): every chat is one. All messages go through `inbox/`, and `wake/ID` asks the server to start it if there is room (`tend`, every half second). `active/ID` marks a turn at work, so that one that died is noticed. Change `meta.json` only through `change_meta`; the server and the turn both do.
- **Jobs** (`job.blood`): every shell command, background job and terminal runs under its own detached `pleico job ID`, so nothing depends on the server. A shell call is a job somebody waits for; past its time limit it stays as a background job.
- **`vendor/pty`** is Blood's own `pty` package, unchanged but for its tests. Blood refuses C code of external packages when the system's headers are in the Nix store.
- **Approval** (`approve.blood`): reads inside the workspace are free, the rest goes to a reviewer model that sees only the user's messages and the call. Anything unclear goes to the user.
- **Deploy** (`deploy.blood`, `up` in `main.blood`): build a commit, smoke-test it, switch the `current` link, restart; `up` goes back to `previous` if the release doesn't get healthy.
- **Everything in front of the history is part of its identity** (`Ask.key`): provider, model, system prompt, tools. Changing a prompt or a tool turns existing chats into text once; that is intended.
- **MCP servers** (`claude-service/mcp.mjs`): the Node service holds the credentials, does OAuth and makes the calls, for all providers. The agent builds its tool list from `mcp-tools.json`, which changes only when a server is added, refreshed or removed. MCP calls always go through approval; a server's own "read-only" hints are not trusted.
- **Subscription Claude** (`claude.blood`, `claude-service/`): the Agent SDK runs the loop, but its tools call back into pleico, so approval and logging are the same.

`ponytail:` comments mark deliberate shortcuts and when to replace them.
