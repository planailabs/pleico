---
name: pleico
description: What pleico is and how its parts fit together. Start here for questions about pleico itself, then load the pleico-* skill for the part.
---

# pleico

pleico runs coding agents for one user, on their own machine, through a web page (`http://localhost:7717` unless `PLEICO_PORT` says otherwise). Every chat is a **task**: an agent that reads and edits files, runs commands, asks when it must, and reports.

## The parts

| Part | What it is | Skill |
|---|---|---|
| Tasks | Chats, goals, forks, subtasks, the queue, budgets, questions | `pleico-tasks` |
| Projects | A folder with rules for tool calls, an environment, a model | `pleico-projects` |
| Worktrees | A task's own copy of a git repository, merged after a review | `pleico-worktrees` |
| Memory | Markdown notes that later chats see | `pleico-memory` |
| Map | A graph of what a project's system is made of, for people and agents | `pleico-graph` |
| Skills, rules, templates, plugins | Instructions that are loaded, applied, or started from | `pleico-skills` |
| MCP servers | Tools of outside services | `pleico-mcp` |
| Scripts | Many calls in one, and working with long results: `code_run`, `code_search` | `pleico-scripts` |
| Sending files | Giving a file to such a tool without writing out its base64 | `pleico-sending-files` |
| Models | Providers, profiles, kinds of work, costs | `pleico-models` |
| Ideas and components | What you have in mind, and the pieces of work that come out of it | `pleico-ideas` |
| Other machines | Tasks that work on a laptop or another server of yours | `pleico-machines` |
| Terminal interface | `pleico tui`: the tasks full screen in a terminal, also from another machine | `pleico-terminal` |
| State machines | A function that decides before every request how a task goes on | `pleico-state-machines` |
| Critics | Another model that looks for what is wrong with a task's work | `pleico-critics` |
| Planner | Goals with checks, reached by workers and proven by pleico | `pleico-planner` |
| Automation | Tasks that start by the clock, by a script or a webhook; git sync | `pleico-automation` |
| Services, locks, sweeper | Commands that always run; tasks that wait for each other | `pleico-services` |
| Secrets, notifications | Tokens for commands; news when the page is closed | `pleico-secrets` |
| Speech to text | Dictating prompts: engines, models, what happens to the audio | `pleico-speech` |
| Access | Password, API tokens, the MCP API, the command line | `pleico-access` |
| Jobs | Commands in the background, and terminals | `pleico-jobs` |
| Deploy | pleico building and replacing itself | `pleico-deploy` |
| Prompts | What makes a prompt clear, and the designer | `pleico-prompts` |

Other parts have skills of their own if this version has them; the list in the context is complete. The page shows all of them under Docs. On the page, Ctrl and K goes to anything by its name.

## How a call is decided

1. A call that repeats itself or throws away work unseen is refused (`pleico-projects`).
2. The project's rules allow, ask or deny.
3. Reading in the workspace and the agent's own notes are free.
4. A reviewer model allows the rest or passes it to the user. It sees the user's messages and the call, not what the agent says about it.

This is a convenience, not a sandbox: approved commands run with all of the user's rights.

## Where things are

Everything is in the state folder, `~/.local/state/pleico` unless `PLEICO_DATA` says otherwise: `pleico.db` (SQLite: tasks, logs, settings, keys), `memory/`, `jobs/` (output), `plugins/`, `worktrees/`, `releases/`. Tasks shouldn't touch it; any call that names it needs the user.

A turn is a process of its own, so it goes on when the server restarts. The code itself can be read with `source_list` and `source_read`.
