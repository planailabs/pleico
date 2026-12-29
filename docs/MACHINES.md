# Tasks on other machines

A project's tasks can work on another of the user's machines, such as a laptop, instead of where pleico runs. The model, the policy, the approver, memory and the database stay on the server. Files, commands, terminals and git are the machine's. reagent has this as `reagent-local`; its DESIGN.md, "Machines", describes the behaviour in full, and holds here unless this page says otherwise.

The user has decided: the machine connects out to pleico; it runs on Linux with Nix, other Linux (x86-64 and ARM, as one static file) and macOS; it has the terminal interface, persistent worktrees and self-update. Services and git sync stay on the server, and so do the clock of cron entries and the scripts of triggers; the tasks that these start may work on a machine.

This page is the plan. What is built moves to DESIGN.md.

## Shape

- **One program.** The machine runs `pleico local …`, from the same source: the same code that works on files, commands and git here works there. It has a state folder and a small database of its own, for its jobs.
- **A mailbox, not a socket.** A turn is a process of its own and the server has one thread, so a call for a machine is a row in `machine_calls`, as everything between pleico's processes goes through the database. The machine asks for its calls with a request that the server holds open (`Site`, as `task_wait` does), and brings the answers with the next one. That works through any proxy, survives restarts of the server, the turn and the machine, and needs no protocol of its own. A terminal's output travels the same way.
- **A call happens once.** Its id is its key. The machine writes down that it begins a call, and then its answer, before it sends it; asked again, it repeats the answer. A command's id is kept with its job, so asking again finds the job. If the machine died in between, the task hears "Command interrupted", as it does here.
- **A machine that is away isn't an error.** The call waits, and the task says for which machine. The user hears of it once after a minute, and can stop the task. What is unreachable is never taken for gone: no worktree is forgotten and no job is called lost.
- **Whole operations.** One tool call is about one round trip. What decides about approval and needs the machine's files (where a path really leads) is asked of the machine and never guessed here.

## Trust

- Whoever controls the server can run commands as the machine's user, as with ssh. The machine's own limits stop accidents, not an attacker.
- A machine's token only lets it take its calls and answer them. It is no API token and no session. It is shown once, kept as a hash, and can be revoked, which also ends what is waiting.
- `~/.config/pleico-local/` belongs to the machine; the server can't change it. It names the folders that may be used, the paths that file tools may never touch (`~/.ssh`, `~/.gnupg`, `~/.aws` and itself, from the start) and commands that are never run. They are checked there, before anything is done.
- The project's secrets go along only if its checkout says so, which it doesn't at first. What comes back is masked on the server like everything else.
- Starting a subtask on another machine than one's own always asks the user, and so does a cron entry or trigger that a task makes for a machine.
- The terminal interface acts as the user, with a token for that device that only serves it. The file tools can't read it, and commands that name its folder aren't run.

## Data

- `machines`: name, token hash, system, version, when it was last there.
- `checkouts`: a project's folder on a machine, and whether secrets go there. The server's own stays in `projects.folder`, so nothing that exists changes.
- `tasks.machine`, `worktrees.machine`: empty for the server. Subtasks and merge reviews run where their task does.
- `machine_calls`: a state machine like the others: waiting, taken, done, dropped.

## Order

- [x] Static builds for Linux and a build for macOS (`nix build .#downloads`)
- [x] The server offering them for download
- [x] The mailbox, tokens, `pleico local login|add|remove|list|status|serve`, the machine's limits
- [x] File tools, search and the context (AGENTS.md, rules, skills) there; approval by the machine's real paths
- [x] Commands, background jobs and terminals there, also across a lost connection
- [x] Their terminals and job logs live on the page
- [x] Cron entries, triggers and templates that name a machine for their tasks
- [x] A task's worktree, merge reviews and persistent worktrees there; planners
- [x] The page: machines, checkouts, where a task works, a machine that is away
- [x] `install`, `uninstall`, `stop` and `update`
- [x] The terminal interface
