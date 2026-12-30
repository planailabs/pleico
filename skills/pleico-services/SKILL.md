---
name: pleico-services
description: Commands that pleico keeps running for a project (services), named locks for what must not happen twice at a time, and the sweeper that looks through old unfinished tasks.
---

# Services

A service is a script of a project that should always run: a dev server, a database, a tunnel. pleico starts it, checks it, and starts it again when it ends or stops answering, waiting longer after each failure. After five failures in a row a task tries to repair it.

- `service_add` with `name`, `script` (runs in the foreground and doesn't end), and if wanted `health` (a command that succeeds while all is well), `interval`, `ready_timeout`, `stop_timeout`, `worktree`, `devshell`, `description` and `notes` for whoever repairs it.
- **It starts only after the user has allowed exactly this script**, in the inbox or under Services in the project. Any change to the script, the health check or the place needs that again. If the user says no, it stays off until its text changes, and then asks again.
- `service_list` (with a name: all about one), `service_logs`, `service_start`, `service_stop`, `service_restart`, `service_remove`.
- `service_move` puts one into the repository (`repo`) or has pleico keep it again (`db`). It keeps running and stays allowed. The user can change or remove one in the repository on the page or with `pleico service`, which writes or deletes its files; a task changes the files itself.

In a repository, a service is `.agents/services/NAME/SERVICE.md` with the same settings as front matter and the notes below; `script` names a file beside it, `run` by default. (`notes` in the front matter instead is for text that begins or ends with empty space.)

Services go on when pleico restarts. For something a single task needs, use `job_start` (`pleico-jobs`).

# Locks

A lock keeps tasks out of each other's way: two must not deploy at once.

- `lock_acquire` takes one and waits until it is free. `deploy` is the project's; `global:staging` is shared by all projects; `shared` lets others hold it too if they share it as well.
- A task holds it together with its subtasks, until it ends or calls `lock_release`. `lock_list` shows who has what.
- A wait that could never end, because the other one waits for a lock of yours, is refused.
- `locks` say up front what is needed: in `task_spawn`, a template, the form for a new task, a cron entry, a trigger, or a sync. A script or a round holds them only while it runs.
- `on_busy` says what happens when one of them is busy. `wait`: it waits its turn, a task in the queue. `skip`: not this time; a task isn't started, and the error begins with `skipped:`. `fail`: the same, but it counts as a failure and the user hears of it.
- Without `on_busy` the project decides, by who starts the task; usually cron entries and triggers skip, and everybody else waits.

They only bind those who ask for them. The user can take one away.

Under Locks in the project the user lists the known ones, with what each guards; tasks are told of them. They can also name locks that are held while a branch is merged into its base: `worktree_merge` then waits for them up to an hour, or fails, as the project says.

# Sweeper

Off until the user switches it on. On a schedule, a task reads through old tasks that never finished and decides what each still is.

- **It closes by itself** what a newer task has taken over, or what is clearly no longer useful: ten in a sweep at most, and nothing that still has a subtask or a command at work. A closed task is stopped, and its report says why and what superseded it. Its worktree and conversation stay.
- **Closed by mistake?** The page lists what the last sweep closed, with "Bring back". The task is paused then; a message or Resume lets it go on. A sweep doesn't close it again.
- **Everything else it proposes:** to go on with a task, to close it (for good), or to give up its worktree. The user ticks what they want, changes what a task is told, and does it in one go. Only going on is ticked from the start.

In its settings the user says when it runs, how old a task has to be, which model it uses, and whether it may close tasks itself or only propose it.
