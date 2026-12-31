---
name: pleico-projects
description: pleico's projects and their rules for tool calls - allow, ask, deny, how command lines are matched, the approver, the checks for loops, the environment and dev shell.
---

# Projects

A project is a folder with settings. The user makes and changes them under Projects; a task can't change its own. A chat without a project works in a plain folder with the defaults.

- **Model profile** and **budget** for tasks that don't bring their own, a **price per day**, and how many tasks run at once.
- **Environment:** variables for every command. The agent can read them, so they are not for secrets.
- **Nix dev shell:** commands run in it if the folder has a `flake.nix` (auto), always, or never. In a worktree its own `flake.nix` counts first. A single call can go without: `devshell: false`.
- **Memory:** kept by pleico, or in `.pleico/memory` to be committed.
- **Merges** of worktrees: decided by a reviewing task, by the user, or not at all (auto).

## Rules

The first rule that fits decides: `allow`, `auto` (the reviewer model), `ask` (the user) or `deny`. Without one, the project's default does. A rule has patterns in which `*` stands for anything:

- `tool`: `shell`, `*_file`, `github__*`. Background jobs and terminals go by the shell's rules.
- `command`: compared with each command in a command line.
- `target`: a file's path (relative inside the workspace), an MCP server's URL, or `project:ID` for what looks into another project: `search_history` (which counts for `history_read` as well), `task_list`, `task_wait`, `task_message` and the map, and for what starts work there: `task_spawn` and `prompt_design`. Those two are allowed only by a rule that names exactly the tool and `project:ID` (or `project:*`); without one the user is asked, whatever else is allowed.

A command line is **allowed** only if it is plain (no substitution, grouping, escapes or redirection) and every command in it is allowed: `cargo test && curl x` is not covered by `cargo *`. To **ask** or **deny**, one fragment anywhere is enough. A folder to run in counts as `cd FOLDER` in front, and text for standard input as more lines. "Always allow this" on a question adds a rule for exactly that call; "Allow for this session" is for MCP tools (`pleico-mcp`).

**Files in the workspace** are changed without asking, unless a rule fits, or the project asks about or denies what no rule covers. A few are judged like any other call, because they run by themselves later or tell agents what to do: `.git`, `.agents`, `.agent`, `.claude`, `.codex`, `.pleico`, `.github`, `.husky`, `.vscode`, `.envrc`, every `.nix` file, `flake.lock`, `AGENTS.md`, `CLAUDE.md`, and whatever is a git repository. The same goes for work in the home folder itself.

## Checks

Before the rules, calls that change something are checked against what the task did before:

- the same call a fourth time in a row: a loop;
- the same call among the last three, if it worked. Not commands, merges and the like, where doing it again is normal;
- throwing something away (`rm`, `git reset --hard`, `git clean`, a forced push, removing memory) before anything was read.

A project refuses these (the default), runs them with a warning in the result, or doesn't check. A new message of the user clears the first two.

## For the agent

A declined call is an answer, not an obstacle. Don't look for another way to the same effect: say what you wanted and why, or find an approach that respects the reason. One clear command is judged better than a long chain.
