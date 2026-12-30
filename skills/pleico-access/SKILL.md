---
name: pleico-access
description: Using pleico from elsewhere - the password, sessions, a reverse proxy, API tokens and the MCP API for other agents, and the command line.
---

# Access

Without a password pleico only listens on its own machine, and refuses to start with `PLEICO_LISTEN` (the IP address to listen on; `::` is every one, IPv6 and IPv4) for others to reach, or with `PLEICO_HOST`. `pleico passwd` sets one and ends all sessions. A login lasts 30 days in that browser; the settings show the sessions and end them. After five wrong passwords in a minute an address has to wait.

Behind a reverse proxy with TLS, set `PLEICO_HOST` to the host name people use, or several with commas between them; under any other name pleico doesn't answer. Set `PLEICO_PROXY` to the proxy's address, so that login tries are counted for each visitor and not for the proxy.

`.env` in the state folder has settings for pleico, one `NAME=VALUE` in a line. What the environment has already goes first, and `pleico up` reads it when it starts. Tasks' commands get these variables as well, except those with a provider's key; for other tokens use secrets.

# API tokens and the MCP API

`pleico token add NAME`, or the settings page, makes a token for another agent of the user's. It is shown once. The agent connects to `/mcp` (Streamable HTTP) with it as a bearer token, and can do everything the page can (at `/mcp/code` with only two tools, for scripts; see below): start, follow, answer and stop tasks, and change projects, rules, scripts, secrets and settings.

A long request (`more` in `task_get`) has to be read with `task_request` to its end before `task_decide` allows it.

- **What it writes counts as the user's own words**, and it may allow calls. Give a token only to an agent that may do all of that.
- `--terminal` makes one that is only good for the terminal interface (`pleico-terminal`).
- Secrets show as `***` in what tasks said and printed; `secret_show` gives a value.
- `task_wait` answers when a task has ended or needs a decision, or when its time is up.

# Command line

It is for the user: in a task's shell it refuses to work, so tell them the command instead. `--help` explains each.

- `task start` (also with `--template NAME --value FIELD=TEXT`, `--skill`, `--lock`), `design`, `proposal` (`--make all` or `1,3` creates it), `list`, `show`, `transcript`, `message`, `answer`, `allow`, `deny`, `stop`, `cancel`, `wait`; `search TEXT`
- `project list|show|add|set|remove`; `set` takes `NAME=VALUE` as `show` prints them, such as `merge=approve` or `budget.cost=5`
- `worktree list|status|add|adopt|diff|merge|remove`, `sync list|set|run`, `lock list|release`
- `cron list|add|run|on|off|remove`, `trigger list|show|add|allow|deny|run|on|off|secret|remove`, `service list|show|add|allow|deny|start|stop|restart|logs|remove`
- `trigger add` and `service add` take options (`--script-file`, `--prompt-file` and so on) or a JSON file
- `kill JOB` or `kill --all` ends commands and terminals at once; tasks go on
- `memory list|read|write|remove`, `template list|show`, `plugin list|add|update|rules-off|remove`
- `secret set|list|get|remove`, `mcp list|add|enable|disable|refresh|sign-in|remove`, `notify list|test`
- `token add|list|revoke`, `passwd`, `config`, `status`

What belongs to a project takes `--project ID`; without it, lists have those of every project. Lists and `show` print JSON with `--json`.

- `cron add`, `trigger add NAME` and `service add` read a definition from a file or standard input: JSON with the fields that the tools `cron_add`, `trigger_add` and `service_add` have. `--replace` changes one.
- `trigger allow` and `service allow` print exactly what would run and allow that version, after a yes at the terminal or with `--yes`. So does `task allow`, unless `--request` names the question.
- Secret values, tokens and passwords are typed without echo or come from standard input.
- They work on the state folder that `PLEICO_DATA` names, and a running server picks changes up at once. Without one they say that something has to wait for it. `mcp` needs `pleico up`.

Exit status: 0 it worked, 1 it didn't, 2 wrong usage, 3 it needs the user (or, for `status`, no server answers), 4 a task, run or sync ended badly, 5 `task wait` ran out of time.

## Scripts of an agent outside

`/mcp/code` has two tools, and `/mcp` has them besides all others. `code_search` runs code that looks at `api.tools` and `api.types(...)`; `code_run` runs a script in which every tool of `/mcp` is a function that takes one object and gives its JSON:

```ts
const tasks = await task_list({ state: "waiting" });
return await Promise.all(tasks.map(async (t) => ({ title: t.title, requests: (await task_get({ task: t.id })).requests.map((r) => r.name) })));
```

A failed call throws. At most 200 calls and a minute of computing; waiting, such as with `task_wait`, doesn't count. If the client goes away, the script ends within a minute; what it did stays done.

## Questions to the client's user

Before a call that removes something for good or allows something (`*_remove`, `task_discard`, `job_kill`, `token_revoke`, `task_decide` unless it denies, `trigger_action` with `allow`, and the like), pleico asks the user of the agent's program, if the program supports MCP elicitation. A no makes the call fail with "The user declined this call." A script asks once for what it does together. With a program that can't ask, the calls are made at once, as the token allows.
