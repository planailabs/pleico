---
name: pleico-prompts
description: What makes a prompt for a task clear, and pleico's designer, which works one out from a rough goal by reading the project and asking the user.
---

# A clear prompt

A task starts from its prompt and nothing else, apart from the instruction files, rules, memory index and skills it is shown. So say:

1. **The goal** in a sentence or two, and what it is for.
2. **Where:** files, folders, branch, services, URLs.
3. **What done means:** the tests, build or page that shows it, and what must not change.
4. **Limits:** style, dependencies, things to stay away from, whether to merge or push.
5. **What to report.**
6. **What it can't find out:** decisions already made, what was tried before and how it failed.

Leave out what it can see for itself. Say things plainly and once. One task for one result; if there are several that don't depend on each other, make several tasks.

For work that comes up again, keep the prompt as a template and turn what changes into fields. For a procedure that several prompts share, write a skill and name it in them (`pleico-skills`).

Settings: a **kind** if one fits (it brings tools and instructions), a **profile** only if the usual one is wrong for the job, and a **budget** when the work is open-ended.

# The designer

Give it a rough goal, and a task works out with the user what they actually want. It can only read and ask. It ends with a proposal: usually a task with its prompt and settings, and for what comes up again also cron entries, triggers, and the skills they share.

- **On the page:** "Design a prompt" on the form for a new task and next to the templates. While it asks, "You decide" and "Propose now" are there besides its answers. When the task is done, "Proposal" lists what it proposes, with a note on what it assumed and why each part is there. Each part can be changed; a task can be made a cron entry and back, or kept as a template. "Create the ticked ones" makes them, the skills first, and says what became of each; nothing exists before that. Creating a trigger here allows its script. For another version, write to the task. If its answer has no proposal that can be read, the page says so and can ask for it again.
- **For tasks:** `prompt_design` starts one as a subtask. The user answers its questions, and its report brings the proposal, to be passed to `task_spawn`, `cron_*` or `trigger_*`.
- **For other agents,** over the MCP API: `design_start`, `design_proposal`, `design_create`.
- **On the command line:** `pleico task proposal ID` shows it, `--start` with `--item N` makes one part, and `--make all` or `--make 1,3` makes several. A trigger made that way waits to be allowed.
