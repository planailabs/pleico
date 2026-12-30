---
name: pleico-jobs
description: Shell commands, background jobs and terminals in pleico - time limits, output, input, and typing special keys.
---

# Jobs and terminals

- `shell` waits for a script. After `timeout_s` (default 600) it goes on as a background job, and the result names it.
- Both `shell` and `job_start` take `cwd`, the folder to run in, and `stdin`, all of the input: no quoting, and the command sees its end.
- `job_start` starts one in the background at once: a server, a watcher, a long build. When it ends, a message says so, with the end of its output.
- `job_output` shows the last lines, those that fit a regular expression (in any case), or a range by number (`from`, `to`). `job_wait` waits for the end. `job_input` writes to its input, unless that came with the call. `job_kill` ends it with everything it started; with `signal` it only sends that one, such as `INT`, or `HUP` to read its settings again.
- `terminal_open` is for programs that need a terminal: prompts, REPLs, debuggers. `terminal_send` types and shows the screen; special keys are `<enter>`, `<tab>`, `<esc>`, `<up>`, `<C-c>` and so on, and `<lt>` is a plain `<`. `terminal_screen` only looks; `scrollback` brings lines that have gone off the top. `terminal_open` takes `cwd` and `devshell` as well.

The user sees all of them under Jobs and Terminals of the task, can type into terminals and open some of their own. There:

- A terminal takes the size of its window, which can be dragged taller. Shift+Tab leaves it with the keyboard. "For screen readers" has its lines read out.
- Ctrl+C copies while something is selected and interrupts otherwise; Ctrl+Shift+V pastes.
- A job's output starts with the last 1000 lines; "Show earlier lines" brings more.
- After a lost connection or a restart both go on where they were. What is typed while the connection is lost is not sent.

Jobs don't depend on the server or the turn: they go on across restarts and deploys, after the turn ends, and also if it dies: the next one waits for the same command and gets its result. "Command interrupted" means that the command itself was cut off, such as by a reboot. It may have run in part, so look what it has done before you run it again. Stopping a task ends what it waits for; cancelling it ends all of its jobs.

Commands run in the task's folder, in the project's dev shell and with its variables; `$PLEICO_PROJECT` is the project's id. In a worktree it is the dev shell of that branch. Results say how a command ended and how long it took. Nothing can ask at a terminal there: pagers and editors are switched off, and git doesn't prompt. Temporary files go into `$PLEICO_SCRATCH`, which is also `$TMPDIR`.

To wait for something outside, use `sleep`: some `seconds`, or `until` a time, `15:30` (the next one on this machine's clock) or `2026-10-09T15:00:00+02:00`, at most a week. A message ends it early.
