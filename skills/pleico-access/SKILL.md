---
name: pleico-access
description: Using pleico from elsewhere - the password, sessions, a reverse proxy, API tokens and the MCP API for other agents, and the command line.
---

# Access

Without a password pleico only listens on its own machine, and refuses to start with `PLEICO_LISTEN_ALL` or `PLEICO_HOST`. `pleico passwd` sets one and ends all sessions. A login lasts 30 days in that browser; Access on the page shows the sessions and ends them. After five wrong passwords in a minute an address has to wait.

Behind a reverse proxy with TLS, set `PLEICO_HOST` to the host name people use, and `PLEICO_PROXY` to the proxy's address, so that login tries are counted for each visitor and not for the proxy.

# API tokens and the MCP API

`pleico token add NAME`, or Access on the page, makes a token for another agent of the user's. It is shown once. The agent connects to `/mcp` (Streamable HTTP) with it as a bearer token, and can start tasks, follow them, send messages, answer questions, allow or deny what tasks ask for, and stop them.

- **What it writes counts as the user's own words**, and it may allow calls. Give a token only to an agent that may do all of that.
- It can't change projects, rules or settings, and secrets show as `***`.
- `task_wait` answers when a task has ended or needs a decision, or when its time is up.

# Command line

`pleico task start|list|show|message|stop|cancel|wait`, `project list|add|remove`, `token add|list|revoke`, `passwd`, `config` and `status`; `--help` explains each. They work on the state folder that `PLEICO_DATA` names, and a running server picks changes up at once. `pleico task wait` exits with 0 when the task is done, 3 when it needs the user, 4 when it failed or was stopped, and 5 when time ran out.

They are for the user: in a task's shell they refuse to work.
