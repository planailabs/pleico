---
name: pleico-automation
description: Tasks that start by themselves in pleico - cron entries, triggers (scripts that watch something, webhooks), and keeping a folder in sync with its git remote.
---

# Automation

All of it belongs to a project, and has tabs on the project's page: Cron, Triggers and Sync. What waits to be allowed is in the inbox.

## Cron entries

`cron_add` takes five fields (`expr`, such as `0 7 * * 1-5`), a time zone (`tz`, default UTC), `title` and `prompt`, and if wanted `profile`, `kind`, `skills`, `budget` and `machine`, one of the user's other machines for its tasks to work on (see `pleico-machines`; the user is always asked). While the last run is still going, the next is skipped, queued or run beside it (`overlap`: `skip`, `queue`, `parallel`). With `catch_up` a run that was missed while pleico was off is made up for once. If its kind of work goes by a state machine, `state_json` is what that finds in its `state.json`. `cron_list` and `cron_remove` do the rest. Its tasks can need `locks`, with `on_busy` (see `pleico-services`).

The prompt of a task's own cron entry never counts as the user's words, so its calls are judged more strictly than those of an entry the user wrote.

## Triggers

A trigger is a script that finds out whether something happened, and what to do then. Mode `poll` runs it `every` so often (`5m`, `1h`) or by `cron`; mode `watch` runs it for good; mode `webhook` runs it when somebody calls `POST /hook/PROJECT/NAME` with the secret the page shows (GitHub's signature, GitLab's token, or a bearer token). The secret is made up, or one that the sender has already (`pleico trigger secret NAME --own`, or on the page). A webhook's script gets `{key, headers, body}` on its input; without a script, the call itself is the event.

**Mode `watch`** is for scripts that listen to something: `tail -F`, a socket, a long poll. Each line counts as soon as it is printed, so the script has to flush its output. When it ends it is started again, after `every` (default `5s`) and then ever later; a minute of running resets that. It goes on when pleico restarts, and ends when the trigger is changed or switched off.

The script prints one JSON object per line for each event:

```json
{"key": "ci-812", "title": "Fix CI run 812", "message": "what happened", "vars": {"url": "https://ci/812"}}
```

- `key`: an event with the same key is delivered only once in 30 days.
- `to`: `new` (the default) starts a task, `running` tells the trigger's last task, `close` cancels it, and a task's id tells that one. `of` picks the task that a certain key started.
- `state_json`: an object for the state machine of its kind of work, instead of the trigger's own `state_json`.
- The trigger's `title` and `prompt` may have `{{key}}` or `{{vars.url}}` in them. The prompt reaches the task as it was written, and what the names stand for comes beside it, as data from outside.

It has the project's environment and secrets, and `PLEICO_STATE` (a folder of its own), `PLEICO_LAST_RUN` (seconds), and `PLEICO_TASKS` (its open tasks as JSON).

**A trigger runs only after the user has allowed exactly this version.** Any change needs that again. If the user says no, it is off and asks again only once it is another version. A failing one runs ever more rarely, and after five failures in a row a task tries to repair it.

`locks` are held by the script while it runs (not by one that watches), and then by each task it starts. When one is busy, `on_busy` says what happens, usually `skip`: a poll looks again at its next time, and an event whose task was skipped may come again. With `wait` a webhook's call waits up to ten minutes.

`trigger_move` (or a button on the page) moves a trigger into the repository (`repo`) or back (`db`). What the user allowed, a webhook's secret and what the script kept stay with it. The user can also change or remove one in the repository on the page or with `pleico trigger`: that writes or deletes its files, and what they save is allowed by it. A task changes the files itself.

In a repository, a trigger is `.agents/triggers/NAME/TRIGGER.md`: the front matter has `description`, `mode`, `every` or `cron` and `tz`, `script` (a file beside it, default `run`), `timeout`, `devshell`, `title`, `profile`, `kind`, `skills`, `budget`, `overlap`, `locks`, `on_busy`, `machine` and `state_json` (JSON as text, such as `'{"repo": "owner/name"}'`); the text below it is the prompt. (`prompt` in the front matter instead is for one that begins or ends with empty space.)

## Git sync

Keeps the project's folder, or a persistent worktree, level with its remote: fetch, then rebase, merge or fast-forward, then push. It waits while a task works there. A round can hold `locks`; when one is busy it is skipped, unless `on_busy` is `wait` or `fail`. Conflicts and uncommitted changes go to a task. Only the user switches it on. `.agents/sync.md` in the checkout may set `every`, `strategy`, `locks` and `on_busy`, and has notes for that task below.
