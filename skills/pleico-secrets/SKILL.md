---
name: pleico-secrets
description: Tokens and keys for commands in pleico, how their values are kept out of sight, and the notifications that reach the user when the page is closed.
---

# Secrets

The user keeps tokens and keys in the settings, for every project, or under Secrets in a project; a project's own wins on a name. Every command, job, terminal, service and trigger of the project has them as environment variables, so write `$GITHUB_TOKEN` in a script and never the value.

- `secret_list` names them. The values are replaced by `***` in results, logs and messages.
- `secret_get` gives the value itself. It is for the rare case that a tool needs it in its input; the value is then in the conversation, and goes to the model's provider.
- `secret_set` and `secret_remove` change the project's own, after approval. The user is told.
- Hiding works on the value as it is and as JSON has it. Encoded in another way, such as base64, it would show: don't print it.
- Names that change how programs work, such as `PATH` or `LD_PRELOAD`, are refused.

They are encrypted with `secret.key` in the state folder. A backup needs both that file and `pleico.db`, better not in the same place.

# Notifications

The user hears of a task that is done, failed or waiting for them, that used up its budget or moved to another model, of cron entries, triggers and services that need a look, of a git sync that fails or is stuck (once, not with every round), of a worktree that wasn't merged, and of secrets that a task set or removed. They come as Web Push in browsers that subscribed (needs https or localhost), and through the `apprise` program, if it is installed, to whatever it supports. In the settings the user chooses which channel gets what; the inbox has what is new. Subtasks only send one when they wait for the user.

In a browser the user can answer from the notification: allow or deny a call, take one of the first two options of a question, merge. So put the likeliest options first, and keep them short: an option of more than 60 bytes, or of a question longer than about 500, gets no button. Nor can a call that long be allowed there.
