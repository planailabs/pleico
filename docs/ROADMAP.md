# Porting reagent

pleico replaces [reagent](https://git.plan.ai/plan-ai/reagent): every feature below gets built, in Blood, in stages that each work, are tested and are pushed. There is no import of reagent's data. reagent's `DESIGN.md` describes how each feature behaves there.

## 1. LLM profiles

- [x] Providers: Anthropic, OpenAI, any OpenAI-compatible endpoint, Claude subscription; keys kept in pleico or taken from the environment
- [x] Profiles: model, effort, context window, prices; one per chat, changeable at any time
- [x] Fallback when a provider fails, escalation to a stronger profile
- [x] Roles: approver, compaction, and kinds of task with their own prompt and tools
- [x] Cost per chat

## 2. Projects and tasks

- [x] Projects: folder, default profile, budget, environment, dev shell; `AGENTS.md` and rules
- [x] Tasks instead of chats: states, reports, queue and limits, subtasks, messages while running, pause, retry, clone
- [x] Budgets: tokens, cost, minutes per task; cost per day and project
- [x] Policy: allow, ask or deny by tool, command and target, in front of the approver
- [x] Asking the user; todo lists; working memory
- [x] Everything in one SQLite database, with migrations
- [x] Jobs in the background and terminals that outlive restarts
- [x] Worktrees: per task and persistent; merge by review, approval or automatically
- [x] Memory, global and per project; skills
- [x] Task checkpoints in the memory; search through old tasks and long results
- [x] pleico's own documentation as skills; reading its own source
- [x] MCP servers of a single project; checks for loops and duplicate calls

## 3. Automation

- [x] Cron, triggers and webhooks, services, git sync, locks, the sweeper
- [x] What happens when a lock is busy (wait, skip, fail), and locks held by merges, syncs and trigger scripts
- [x] Triggers that watch, and moving triggers and services between pleico and the repository
- [x] Prompt templates, the designer, plugins
- [x] Notifications: Web Push and Apprise

## 4. Remote use

- [x] Password login and sessions; API tokens
- [x] pleico's own MCP API
- [x] Secrets per project, masked in what models see
- [x] Command line for all of it

## 5. Smaller things that were still missing

- [x] Buttons on push notifications; news of a sync that fails and of a secret that a task changes
- [x] A live terminal with colours, and live job logs
- [x] A review that is asked for again without a change isn't repeated, and the next one knows of it; repairs wait until a project is otherwise idle
- [x] Fuller tools: files by pattern, more ways to search and edit, histories of other tasks, sleeping until a time, a command's folder and input
- [x] Changing a message that isn't read yet, pausing after a turn, tasks without a project's limits, the usual kind of work, sharing a worktree or not
- [x] The designer creates several things at once; the sweeper closes what is outdated by itself
- [x] Other settings of a model; the reason for a call, for whoever approves it

## 6. Other machines

- [x] Tasks on the user's other machines, with a program there that connects out, worktrees there and a terminal interface: [MACHINES.md](MACHINES.md)

## 7. Agent systems

- [x] State machines: a function that decides before every request how a task goes on, with contexts of its own
- [x] State machines on the page: write, try and allow them, and see a task's states and contexts
- [x] The planner: goals with checks, which only pleico marks as proven
- [x] The planner on the page: the goals of a task, how they stand and what the checks said

## 8. Ideas by voice

After section 6. A **component** is a piece of work that came out of ideas; a task is an agent's run, and its todo list is something else again.

- [x] Speech to text in the Node service, with a choice of engine: `whisper-server` of whisper.cpp, which pleico starts itself, or DeepSeek. Neither takes a live stream (DeepSeek: whole files of 120 seconds and 8 MB at most, WAV or Ogg Opus), so the page cuts the recording at pauses and shows the text piece by piece
- [x] A microphone in the text box for prompts
- [x] Ideas (title, markdown, the task that collected them) and components (title, description, dependencies, done, priority, other fields, repositories as projects or git URLs, ideas)
- [x] The collector: finds similar ideas, links them, and clears up what contradicts. It makes no work
- [x] Reflecting on an idea, again and again: makes components and splits them, or says that there is nothing to do yet; asks little and only in the inbox
- [x] Noting a thought on any page, with where one is
- [x] The recorder, a page of its own: a large round microphone, the text as it is spoken, sent by itself; or typed, with a button to send it
- [x] Starting a task or a planner on a component; the user does
- [x] Last of all: a page for ideas and components, with what there is and what is being worked on right now

## 9. A map of the system

- [x] A graph for each project, with types and fields: a starter set that a project can extend, against which entries are checked; hierarchies; edges with types
- [x] A kind of work that maps the system on demand, architecture and important code, and updates what is there
- [x] Tools for every agent, and over `/mcp`: search, read, change
- [x] Mermaid diagrams of the whole or a part, on the page and as text

## 10. Critics

- [x] A critic: an agent that looks at a result with another model than its author's. It sees what was asked for and what came out, not the author's reasons
- [x] A review profile for a task, chosen when it starts, for its critics and its merge review
- [x] The author answers each finding, fixed or rejected with a reason; serious ones that were rejected are in the report
- [x] Critics as a step of a state machine, and asked for on a task's page
- [x] A skill that says when one is worth it, when several, and on which models

## 11. What a comparison with reagent's code still found

- [x] Server: a copy of the database before an upgrade, no removing a project under its tasks, any address and several host names, a NixOS module, logs, `.env`
- [x] Agents: files in the workspace changed without approval, calls that only look side by side, comments with a yes, whole results of MCP servers, broken replies continued
- [x] Tools: a memory search that stays in its project, patterns, worktrees from another branch and for subtasks, a worktree's own dev shell
- [x] Page: a second press before what is final, pages that refresh themselves, editing MCP servers and repository definitions, the order of rules, templates as they come out
- [x] Other machines and the terminal: the server's rules and skills there, whole requests before a yes, patterns for closed paths, unknown folders

## 12. Code mode

- [x] Scripts of a task that call all its tools, in a sandbox, with each call judged; looking tools up with code
- [x] The calls that a script makes together are judged together
- [x] The same for agents outside, at `/mcp/code` and `/mcp`
- [x] The user of an agent's program is asked before something is destroyed or allowed (MCP elicitation)

## Different on purpose

- A project has a folder on the server; its rules, memory and git start from there. An empty one will do.
- `.agents/sync.md` can't switch sync on or say where it goes: a repository doesn't decide that for itself.
- MCP tools aren't marked as safe to repeat. The model hears that a call was interrupted and decides.
- Which folders a machine offers is said on the machine, not on the page.
- The terminal interface signs in with a token that the user makes, not with the web password.
- The approver decides by itself or asks; there is no mode in which it only advises. A project that wants to be asked has "Ask me" as its default.
- No risk rules: the policy's rules say what may run, and the approver judges the rest.
- Only the user allows a script; no rule can. It runs later and unwatched, and a pattern can't judge what is in it.
