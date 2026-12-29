# pleico

A coding agent for one user, written in [Blood](https://github.com/anomalyco/blood) (pre-alpha; pinned in `nix/blood.nix` and `package.blood`), with a web page and a small Node service for Claude subscriptions.

Work inside `nix develop`. Learn the language with `blood guide`, `blood guide language` and `blood guide traps`; look up signatures with `blood map --sig 'std.sys.*'`.

## Checks

```sh
test/run.sh          # all of these at once, in about a minute
blood check && blood test
blood build pleico.main -o /tmp/pleico && PLEICO_BIN=/tmp/pleico node --test test/*.test.mjs   # needs `npm ci --omit=optional` in claude-service
(cd claude-service && node --test)
nix build          # all of the above but the browser tests, in the sandbox; this is what a deploy runs
nix flake check    # the browser tests as well; run it before you deploy a change to web/
```

`test/*browser.test.mjs` drive the page in Chromium through `test/cdp.mjs`. They take `PLEICO_CHROMIUM` or a browser on `PATH`, and are skipped without one.

`nix build` only sees files that git tracks.

## Design

- **A turn is a process** (`pleico turn CHAT`), detached from the server. A Blood trap ends the whole process, so it must not be the server's; and a turn has to survive the restart its own deploy causes.
- **State is in `pleico.db`** (`db.blood`: a small driver over the real libsqlite3 for Blood's `sql` package; `schema.blood`: migrations). Server, turns, jobs and the Node service each open it for themselves. `events` is append-only. Only `up` and `serve` migrate, never `smoke`: it tries builds that aren't live. A migration must leave the release before it working, because its turns are still running and it may be rolled back to.
- **Still files:** `run/` (locks and process groups; only the kernel frees a lock when its holder dies), `jobs/ID.log` (output), `memory/`, `releases/`.
- **Requests only grow at the end** (`context.blood`). Claude refuses replayed thinking if the history before it changed. Compacted history, and history from another model, goes in as text before the first message.
- **Models** (`config.blood`, `provider.blood`): a profile names a provider, and a provider speaks one of four protocols. `Fault.fallback` marks errors that are the provider's trouble; only those move a turn to the fallback profile. Extra questions (approver, compaction) go through `ask_once`.
- **Projects** (`project.blood`) and **policy** (`policy.blood`): rules come before the approver. The matcher doesn't try to understand shell syntax: only plain command lines can be allowed by a pattern, and any fragment is enough to ask or deny. Keep it that way.
- **Knowledge** (`knowledge.blood`): `AGENTS.md`, rules, the skills list and the memory index are `context` events, logged once and again when they change. They are not in the system prompt, because every change there would cost the chat its native history.
- **The page** (`web/`) is plain ES modules without a build step. Model output is only ever set as `textContent`.
- [docs/ROADMAP.md](docs/ROADMAP.md) lists what came from reagent, and what was left out.
- **Tasks** (`task.blood`): every chat is one. All messages go through the `messages` table, and `wake` asks the server to start a task if there is room (`tend`, every half second). `active` marks a turn at work, so that one that died is noticed. Change tasks only with `set_task` and only the columns you mean: the server and the turn both write.
- **Jobs** (`job.blood`): every shell command, background job and terminal runs under its own detached `pleico job ID`, so nothing depends on the server. A shell call is a job somebody waits for; past its time limit it stays as a background job.
- **Worktrees** (`worktree.blood`): `home`, `branch` and `base` of a task say where its worktree goes back to. Merge only through `merge_branch`: it locks the repository, merges the commit that was decided on, and takes conflicts back. A review is a subtask with origin `review`; its verdict is never a message. Claude sessions resume only from the folder in their `session` event.
- **Starting** (`tend`, `begin_turn`): the turn itself turns `wake` into `active`, in one statement. Whoever asks if a task is at work has to look at both.
- **Automation** (`automation*.blood`): the tick only starts and collects runs; each is a `pleico automation ID` process. A trigger runs only if `approved` is the hash of its definition. Start tasks with `start_from`, which keeps each message's sender: text from outside must never have an empty one, or it counts as the user's word. `/hook/` is the only route without the Host, `x-pleico` and login checks; the trigger's secret guards it.
- **Services** (`services_run.blood`): the tick only starts what is due, and `pleico service RUN` looks after one run. Only text whose digest is in `approved` may run. **Locks** (`services_locks.blood`) are held by the top task of a tree, taken all or none in one statement, and freed by the tick when the tree is over. The **sweeper** (`services_sweep.blood`) must not get a tool that changes state.
- **Library** (`library*.blood`): `skills/pleico*` documents pleico for users and tasks; change it together with the behaviour. Plugins are files, `plugins/ID` and `plugins/ID.json`. A design task is one by its origin, `design`. `library_check.blood` judges repeated and destructive calls from the log; tools that only read should have names that fit its `LOOKS`.
- **Secrets** (`outreach_secrets.blood`): anything that shows command output to a model, the log or the page goes through `mask`, before it is cut. **Notifications** (`outreach_notify.blood`): `notify` only writes rows; `pleico notify` sends them.
- **Access** (`access*.blood`): `refuse` guards every route; those without a session are in `OPEN`, and `/hook/` is answered before it. `Noting` records which connection a request came on, because `http` doesn't say. `Site` holds `task_wait` responses open and asks again. The command line refuses to run in a task's shell (`PLEICO_TASK`), and `needs_person` sends any command to the user that could use the page's own routes. The MCP API hides secrets like the page (`without_secrets`).
- **Migrations** (`schema.blood`) are numbered in the order they were released; Blood refuses one that is lower than the last applied. Never change one that was pushed.
- **`vendor/pty`** is Blood's own `pty` package, unchanged but for its tests. Blood refuses C code of external packages when the system's headers are in the Nix store.
- **Approval** (`approve.blood`): reads inside the workspace are free, the rest goes to a reviewer model that sees only the user's messages and the call. Anything unclear goes to the user.
- **Deploy** (`deploy.blood`, `up` in `main.blood`): build a commit, smoke-test it, switch the `current` link, restart; `up` goes back to `previous` if the release doesn't get healthy.
- **Everything in front of the history is part of its identity** (`Ask.key`): provider, model, system prompt, tools. Changing a prompt or a tool turns existing chats into text once; that is intended.
- **MCP servers** (`claude-service/mcp.mjs`): the Node service holds the credentials, does OAuth and makes the calls, for all providers. The agent builds its tool list from the `mcp_tools` table, which changes only when a server is added, refreshed or removed. MCP calls always go through approval; a server's own "read-only" hints are not trusted.
- **Subscription Claude** (`claude.blood`, `claude-service/`): the Agent SDK runs the loop, but its tools call back into pleico, so approval and logging are the same.

`ponytail:` comments mark deliberate shortcuts and when to replace them.
