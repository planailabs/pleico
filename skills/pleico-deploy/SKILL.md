---
name: pleico-deploy
description: How pleico develops and deploys itself - its checkout, the build, the smoke test, restart and rollback, and how to read its source without a checkout.
---

# pleico works on itself

If pleico was started in its own checkout (or `PLEICO_SOURCE` names one), tasks can change it there. The system prompt says where it is. Read its `AGENTS.md` first: it has the design and the checks. The code is written in Blood, a young language, so look things up (`blood guide language`, `blood guide traps`) rather than guess.

1. Make the change, in a worktree if it is of any size, with its tests. `test/run.sh` runs them all inside `nix develop`.
2. Commit it, and merge it back. New files have to be in git, or the build doesn't see them.
3. Call `deploy`. It refuses a checkout with uncommitted changes.

`deploy` builds the commit with Nix, which runs the tests; tries the result on a spare port; and switches to it. If a step fails, nothing changes. The server then restarts into the new release. Turns that are running go on, with the old program, until they end, and jobs aren't touched. If the new release doesn't come up healthy, `pleico up` goes back to the one before.

Deploying needs `pleico up`; a server started with `pleico serve` alone doesn't restart.

## Without a checkout

`source_list` and `source_read` show the source that the running version was built from, for questions about how pleico does something. Nothing can be changed there.
