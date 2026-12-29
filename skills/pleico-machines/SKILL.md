---
name: pleico-machines
description: Tasks in pleico that work on another of the user's machines, such as a laptop - connecting it, its folders and limits, secrets, and what happens while it is away.
---

# Other machines

A project's tasks can work on another machine of yours instead of where pleico runs. The model, the rules, the approver, the memory and the conversation stay on the server; files and commands are the machine's, and so are the instructions, rules and skills in the project's folder and the home folder there. Yours for every project on the server (`AGENTS.md`, rules, skills, those of plugins) go along; if both have a rule or skill of the same name, the machine's counts. A skill's files are copied into the task's temporary folder there, without hidden files and those that hold a secret. The machine connects out, so nothing has to reach it from outside.

## Connecting one

On the page: **Settings**, Other machines, "Add a machine". It shows the token, only this once, and the commands to run on the machine. On the command line, `pleico machine add laptop` prints the token.

A machine without Nix gets the program from the server, for Linux on x86-64 and ARM and for macOS on Apple silicon. The files are built once you ask for it, there on the page ("Build them") or with `pleico machine build`; that takes some minutes, and Nix on an x86-64 Linux. The command that the page shows then fetches the right file into `~/.local/bin`, checks it and logs in. For another system, such as a Mac with an Intel processor, build pleico there yourself and put the program into `~/.local/state/pleico/local/` on the server, named after what it is for: `pleico-x86_64-macos`, `pleico-armv7l-linux`. It is then offered like the others, also to `pleico local update`. The program needs `bash`, and for most work `git` and `rg`.

```sh
pleico local login https://pleico.example    # asks for the token
pleico local add ~/code/shop --project shop  # tasks of the project shop may work in this folder
pleico local install                         # runs by itself from now on, as a service of yours
```

`pleico local serve` runs it in the terminal instead, until you stop it. On Linux the service begins when you log in; `loginctl enable-linger` has it run without that. It takes `PATH` from your login shell each time it starts, so after installing a tool in a new place, `pleico local install` again is enough. If the server doesn't take its token any more, it ends, and `pleico local login` with a new one starts it. A service that an earlier version installed learns both with another `pleico local install`.

`add` without a folder takes the one you are in. `--also` offers another folder beside the project's own, such as one with worktrees that you want to adopt: tasks begin in the project's folder and may work there as well. `--every-project` offers a folder to the tasks of all projects on this machine. `remove` takes a folder (or the one you are in), or a project's id for all of its folders; `list` marks folders that are gone.

The address has to be `https://`, or `http://` in your own network. `login --insecure` allows `http://` elsewhere. Without encryption whoever is on the way can read the token and run commands on this machine, so use it only through a tunnel.

Then choose the machine for a new task ("Works on"), or `pleico task start --project shop --machine laptop "..."`. Cron entries, triggers and templates have a field `machine` for their tasks; the script of a trigger still runs on the server. Subtasks work where their task does. A task that wants to start work on another machine than its own, or to make a cron entry or trigger for one, always asks you.

`pleico local tui` lets you work with your tasks from there (`pleico-terminal`). `pleico local list` shows folders and limits, `status` whether the connection works, `remove` takes a folder back, `logout` forgets the server, `stop` pauses the service and `uninstall` removes it (`--forget`: with the settings). `pleico local update` takes the server's version of the program, and goes back to the old one if the new one doesn't connect; one from Nix is updated there. The page says when a machine has another version than the server. On the server there are `pleico machine list`, `renew` (a new token) and `remove`.

## What the machine decides itself

Its settings are in `~/.config/pleico-local/config.json`. Nothing that comes from the server can change them, whoever has allowed a call:

- `folders`: where tasks may work. File tools stay inside. Only you add folders, on the machine itself; the page can't, and shows the command.
- `closed`: what file tools never touch, at first `~/.ssh`, `~/.gnupg`, `~/.aws`, and always its own settings. Folders, files, or patterns: `**/.env` or just `.env` is every file of that name, `~/code/**/*.pem` those below a folder; `*` stays within a name. Searches leave closed files out, and a folder's list says how many there are.
- `never`: commands that are never run, with `*` for anything, such as `git push*`. At first `sudo *`.

They guard against accidents. An approved command has all of your rights there, as on the server.

**Secrets** of the project don't go to a machine, unless you say so: with the switch at the folder, on the page, or `pleico machine secrets laptop shop on`. Then whatever runs there can read them.

## While it is away

A call waits until the machine is back; the task says so, and after a minute you hear of it. A cron entry or trigger starts its task all the same, and that waits. Nothing fails and nothing is done twice: a command goes on through a lost connection, and its result is delivered later. If the machine itself went down in the middle of a call, the task hears "Command interrupted".

The page shows the jobs and terminals there live, as those of the server. While the machine is away it shows what it has of their output, and you can't type.

## Worktrees and planners

They work there as on the server:

- **A task's own worktree** is in the machine's state folder, `~/.local/state/pleico-local/worktrees`, or in the repository's `.worktrees` if the project says so. The reviewer works on the same machine. You decide on merges on the page as always.
- **Persistent worktrees:** choose the machine when you make or adopt one, on the page or with `pleico worktree add NAME --project shop --machine laptop`. A task that is started in one works on its machine. One that you adopt has to be in a folder that the machine offers.
- **A planner** has its goals worked on and checked there. If the machine doesn't let a check run, that says nothing about the goal.
- Nothing is merged into a branch that is checked out in a folder that the machine doesn't offer.

While the machine is away, the page can't show changes, and says so. What you ask for then (a merge, discarding, removing) is done once it is back; a cancelled task's worktree also stays until then. If the machine goes down in the middle of a merge, the merge isn't made twice. One that was cut off in the middle of a squash may leave changes in the checkout, and the task tells you.

`pleico machine remove` forgets what is on the machine, and deletes nothing there.

## Not there yet

Services, git sync and the scripts of triggers always run on the server.
