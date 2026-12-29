---
name: pleico-machines
description: Tasks in pleico that work on another of the user's machines, such as a laptop - connecting it, its folders and limits, secrets, and what happens while it is away.
---

# Other machines

A project's tasks can work on another machine of yours instead of where pleico runs. The model, the rules, the approver, the memory and the conversation stay on the server; files, commands, instructions and skills are the machine's. The machine connects out, so nothing has to reach it from outside.

## Connecting one

On the server: `pleico machine add laptop` prints a token, only this once.

On the machine, with the same `pleico` program (`nix build .#downloads` makes files for Linux and macOS; it needs `bash`, and for most work `git` and `rg`):

```sh
pleico local login https://pleico.example    # asks for the token
pleico local add ~/code/shop --project shop  # tasks of the project shop may work in this folder
pleico local serve                           # takes their calls until you stop it
```

Then start a task with that machine: `pleico task start --project shop --machine laptop "..."`. Subtasks work where their task does. A task that wants to start work on another machine than its own always asks you.

`pleico local list` shows folders and limits, `status` whether the connection works, `remove` takes a folder back, `logout` forgets the server. `pleico local tui` lets you work with your tasks from there (`pleico-terminal`). On the server there are `pleico machine list`, `renew` (a new token) and `remove`.

## What the machine decides itself

Its settings are in `~/.config/pleico-local/config.json`. Nothing that comes from the server can change them, whoever has allowed a call:

- `folders`: where tasks may work. File tools stay inside.
- `closed`: what file tools never touch, at first `~/.ssh`, `~/.gnupg`, `~/.aws`, and always its own settings.
- `never`: commands that are never run, with `*` for anything, such as `git push*`.

They guard against accidents. An approved command has all of your rights there, as on the server.

**Secrets** of the project don't go to a machine, unless you say so: `pleico machine secrets laptop shop on`.

## While it is away

A call waits until the machine is back, and after a minute you hear of it. Nothing fails and nothing is done twice: a command goes on through a lost connection, and its result is delivered later. If the machine itself went down in the middle of a call, the task hears "Command interrupted".

## Not there yet

On other machines there are no worktrees of a task's own, persistent worktrees or planners, and the page doesn't show their terminals and jobs live. Triggers, services, cron entries and git sync always run on the server.
