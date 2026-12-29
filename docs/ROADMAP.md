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
- [ ] Everything in one SQLite database, with migrations
- [x] Jobs in the background and terminals that outlive restarts
- [ ] Worktrees: per task and persistent; merge by review, approval or automatically
- [x] Memory, global and per project; skills
- [x] Task checkpoints in the memory; search through old tasks and long results
- [ ] pleico's own documentation as skills; reading its own source
- [ ] MCP servers of a single project; checks for loops and duplicate calls

## 3. Automation

- [ ] Cron, triggers and webhooks, services, git sync, locks, the sweeper
- [ ] Prompt templates, the designer, plugins
- [ ] Notifications: Web Push and Apprise

## 4. Remote use

- [ ] Password login and sessions; API tokens
- [ ] pleico's own MCP API
- [ ] Secrets per project, masked in what models see
- [ ] Command line for all of it
