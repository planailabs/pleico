# Porting reagent

pleico replaces [reagent](https://git.plan.ai/plan-ai/reagent): every feature below gets built, in Blood, in stages that each work, are tested and are pushed. There is no import of reagent's data. Its machines, checkouts on them, devices and `reagent-local` are left out on purpose. reagent's `DESIGN.md` describes how each feature behaves there.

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
- [ ] What happens when a lock is busy (wait, skip, fail), and locks held by merges, syncs and trigger scripts
- [ ] Triggers that watch, and moving triggers and services between pleico and the repository
- [x] Prompt templates, the designer, plugins
- [x] Notifications: Web Push and Apprise

## 4. Remote use

- [x] Password login and sessions; API tokens
- [x] pleico's own MCP API
- [x] Secrets per project, masked in what models see
- [ ] Command line for all of it (tasks, projects and tokens are done)

## Different on purpose

- The approver decides by itself or asks; there is no mode in which it only advises. A project that wants to be asked has "Ask me" as its default.
- No risk rules: the policy's rules say what may run, and the approver judges the rest.
- `/mcp` is a chosen set of tools and not the whole web API. An outside agent works with tasks; it doesn't change projects, rules or scripts.
- MCP tools are all offered from the start, instead of being loaded when needed.
- Only the user allows a script; no rule can.
- The designer proposes one prompt with its settings, not cron entries, triggers or skills.
- Model output is shown as plain text, not as rendered markdown.
