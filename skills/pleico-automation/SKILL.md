---
name: pleico-automation
description: Tasks that start by themselves in pleico - cron entries, triggers (scripts that watch something, webhooks), and keeping a folder in sync with its git remote.
---

# Automation

All of it belongs to a project, and has tabs on the project's page: Cron, Triggers and Sync. What waits to be allowed is in the inbox.

## Cron entries

`cron_add` takes five fields (`expr`, such as `0 7 * * 1-5`), a time zone (`tz`, default UTC), `title` and `prompt`, and if wanted `profile`, `kind`, `skills` and `budget`. While the last run is still going, the next is skipped, queued or run beside it (`overlap`: `skip`, `queue`, `parallel`). With `catch_up` a run that was missed while pleico was off is made up for once. `cron_list` and `cron_remove` do the rest.

The prompt of a task's own cron entry never counts as the user's words, so its calls are judged more strictly than those of an entry the user wrote.

## Triggers

A trigger is a script that finds out whether something happened, and what to do then. Mode `poll` runs it `every` so often (`5m`, `1h`) or by `cron`; mode `webhook` runs it when somebody calls `POST /hook/PROJECT/NAME` with the secret the page shows (GitHub's signature, GitLab's token, or a bearer token). A webhook's script gets `{key, headers, body}` on its input; without a script, the call itself is the event.

The script prints one JSON object per line for each event:

```json
{"key": "ci-812", "title": "Fix CI run 812", "message": "what happened", "vars": {"url": "https://ci/812"}}
```

- `key`: an event with the same key is delivered only once in 30 days.
- `to`: `new` (the default) starts a task, `running` tells the trigger's last task, `close` cancels it, and a task's id tells that one. `of` picks the task that a certain key started.
- The trigger's `title` and `prompt` may have `{{key}}` or `{{vars.url}}` in them. The prompt reaches the task as it was written, and what the names stand for comes beside it, as data from outside.

It has the project's environment and secrets, and `PLEICO_STATE` (a folder of its own), `PLEICO_LAST_RUN` (seconds), and `PLEICO_TASKS` (its open tasks as JSON).

**A trigger runs only after the user has allowed exactly this version.** Any change needs that again. A failing one runs ever more rarely, and after five failures in a row a task tries to repair it.

In a repository, a trigger is `.agents/triggers/NAME/TRIGGER.md`: the front matter has `description`, `mode`, `every` or `cron` and `tz`, `script` (a file beside it, default `run`), `timeout`, `devshell`, `title`, `profile`, `kind`, `skills`, `budget` and `overlap`; the text below it is the prompt.

## Git sync

Keeps the project's folder, or a persistent worktree, level with its remote: fetch, then rebase, merge or fast-forward, then push. It waits while a task works there. Conflicts and uncommitted changes go to a task. Only the user switches it on. `.agents/sync.md` in the checkout may set `every` and `strategy`, and has notes for that task below.
