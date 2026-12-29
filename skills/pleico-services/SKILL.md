---
name: pleico-services
description: Commands that pleico keeps running for a project (services), named locks between tasks, and the sweeper that looks through old unfinished tasks.
---

# Services

A service is a script of a project that should always run: a dev server, a database, a tunnel. pleico starts it, checks it, and starts it again when it ends or stops answering, waiting longer after each failure. After five failures in a row a task tries to repair it.

- `service_add` with `name`, `script` (runs in the foreground and doesn't end), and if wanted `health` (a command that succeeds while all is well), `interval`, `ready_timeout`, `stop_timeout`, `worktree`, `devshell`, `description` and `notes` for whoever repairs it.
- **It starts only after the user has allowed exactly this script**, in the inbox or under Services in the project. Any change to the script, the health check or the place needs that again.
- `service_list` (with a name: all about one), `service_logs`, `service_start`, `service_stop`, `service_restart`, `service_remove`.

In a repository, a service is `.agents/services/NAME/SERVICE.md` with the same settings as front matter and the notes below; `script` names a file beside it, `run` by default.

Services go on when pleico restarts. For something a single task needs, use `job_start` (`pleico-jobs`).

# Locks

A lock keeps tasks out of each other's way: two must not deploy at once.

- `lock_acquire` takes one and waits until it is free. `deploy` is the project's; `global:staging` is shared by all projects; `shared` lets others hold it too if they share it as well.
- A task holds it together with its subtasks, until it ends or calls `lock_release`. `lock_list` shows who has what.
- A wait that could never end, because the other one waits for a lock of yours, is refused.
- `locks` in `task_spawn`, in a template or on the form for a new task keep a task in the queue until it has all of them.

They only bind those who ask for them. The user can take one away.

# Sweeper

Off until the user switches it on. On a schedule, a task reads through old tasks that never finished and proposes for each to close it, to go on with it, or to give up its worktree. Nothing happens until the user accepts.
