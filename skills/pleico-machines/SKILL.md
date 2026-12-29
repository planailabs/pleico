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

`pleico local list` shows folders and limits, `status` whether the connection works, `remove` takes a folder back, `logout` forgets the server. On the server there are `pleico machine list`, `renew` (a new token) and `remove`.

## What the machine decides itself

Its settings are in `~/.config/pleico-local/config.json`. Nothing that comes from the server can change them, whoever has allowed a call:

- `folders`: where tasks may work. File tools stay inside.
- `closed`: what file tools never touch, at first `~/.ssh`, `~/.gnupg`, `~/.aws`, and always its own settings.
- `never`: commands that are never run, with `*` for anything, such as `git push*`.

They guard against accidents. An approved command has all of your rights there, as on the server.

**Secrets** of the project don't go to a machine, unless you say so: `pleico machine secrets laptop shop on`.

## While it is away

A call waits until the machine is back, and after a minute you hear of it. Nothing fails and nothing is done twice: a command goes on through a lost connection, and its result is delivered later. If the machine itself went down in the middle of a call, the task hears "Command interrupted".

## Worktrees and planners

They work there as on the server:

- **A task's own worktree** is in the machine's state folder, `~/.local/state/pleico-local/worktrees`, or in the repository's `.worktrees` if the project says so. The reviewer works on the same machine. You decide on merges on the page as always.
- **Persistent worktrees:** choose the machine when you make or adopt one, on the page or with `pleico worktree add NAME --project shop --machine laptop`. A task that is started in one works on its machine. One that you adopt has to be in a folder that the machine offers.
- **A planner** has its goals worked on and checked there. If the machine doesn't let a check run, that says nothing about the goal.
- Nothing is merged into a branch that is checked out in a folder that the machine doesn't offer.

While the machine is away, the page can't show changes, and says so. What you ask for then (a merge, discarding, removing) is done once it is back; a cancelled task's worktree also stays until then. If the machine goes down in the middle of a merge, the merge isn't made twice. One that was cut off in the middle of a squash may leave changes in the checkout, and the task tells you.

`pleico machine remove` forgets what is on the machine, and deletes nothing there.

## Not there yet

The page doesn't show the terminals and jobs of other machines live. Triggers, services, cron entries and git sync always run on the server.
