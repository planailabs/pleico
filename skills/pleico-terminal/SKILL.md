---
name: pleico-terminal
description: pleico's terminal interface, `pleico tui` and `pleico local tui` - its keys, starting and answering tasks from a terminal, signing in from another machine, and what its token can do.
---

# The terminal interface

A full-screen interface for the user: the tasks, what waits for them, and each task's conversation as it goes on. Not for tasks: it refuses to run in a task's shell.

- **On the server:** `pleico tui`. It works on the database, like the rest of the command line; tasks need a running `pleico up`.
- **On another machine:** `pleico local tui`, after signing in once:

```sh
pleico token add laptop --terminal                       # on the server, or on its settings page
pleico local login https://pleico.example --interactive  # on the machine; asks for that token
```

Started in a folder of a project, it lists that project's tasks (`a` shows all), and a new task is for that project. A task that works in the folder you are in is told to change the checkout as it is, where you see it, and to make a worktree of its own only if you ask for one.

On another machine that is connected (`pleico-machines`):

- **In a folder that isn't offered yet** it asks first which project that is, and offers it: one of the server's, or a new one by its id, for which the server makes an empty folder `~/pleico/ID` of its own. If the project had another folder here, its tasks begin in the new one and may still work in the old one. Only Enter leaves the folder alone.
- **If `pleico local serve` doesn't run,** it starts that, or the installed service, because tasks could not work here otherwise. It says so before and after: that goes on when you leave. `pleico local stop` ends it.

## Keys

| Where | Keys |
|---|---|
| List | Up/Down, Enter opens, `n` new task, `a` all projects or only the folder's, `q` leaves |
| New task | Tab goes through project, kind and machine, Left/Right change them, Enter starts |
| Task | Enter sends, PgUp/PgDn and Up/Down scroll, Ctrl-O unfolds thinking, calls and results, Tab next task, Esc list, Ctrl-B shows or hides the tasks beside the conversation (from 100 columns on) |
| | Ctrl-P pauses after the running call, Ctrl-X stops at once, Ctrl-R resumes (or raises a budget that is used up by as much again), Ctrl-K twice cancels for good |
| Everywhere | Ctrl-N new task, Alt-Enter or Ctrl-J a new line, Ctrl-U clears what is typed, Ctrl-C leaves |

What is typed for a task that waits is the answer:

- **A call:** `y` this once, `s` this MCP tool for the rest of the task (offered if it destroys nothing), `a` from now on, `n` and why. `y: and a comment` tells the task something along with the yes. It can only be allowed once all of it has been on the screen, from its beginning to its end.
- **A question:** the number of an option, once all of the question was on the screen, or words.
- **A merge:** `y`, once all of the change was on the screen, with a comment after a colon if you like, or `n` and what to change. A change of more than 200 kB can only be merged on the page.

Drafts stay with their task. Without a connection nothing is lost, and it goes on by itself.

## Its token

It acts as the user, but only for what the interface does: looking at tasks, starting them, adding a project with the usual settings, writing, deciding, pausing, stopping and cancelling. It is no API token and opens no other route. The machine's own token can't do any of this.

It is in `~/.config/pleico-local`, which the machine keeps from file tools and commands. That guards against accidents: a command that is allowed and sets out to find it could read it. Whoever doesn't want that on a machine doesn't sign in there. If a machine is lost, `pleico token revoke laptop` and `pleico machine remove laptop` end both.
