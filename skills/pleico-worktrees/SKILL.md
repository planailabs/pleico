---
name: pleico-worktrees
description: Git worktrees in pleico - a task's own worktree and branch, how it is reviewed and merged back, conflicts, dropping it, and a project's persistent worktrees.
---

# Worktrees

## A task's own

1. `worktree_start` makes a worktree on a new branch from the one the folder is on, or from `base`, and moves the task there. Uncommitted changes in the folder stay behind.
2. Work and commit there. `worktree_status` and `worktree_diff` show how it stands.
3. `worktree_merge` asks for the merge, with a message that says what the change does, and as `merge` (default), `squash` or `rebase`. Everything has to be committed.
4. The project decides who looks: a **review** task (default), the **user**, or nobody. Without a project it is the user.
5. Merged: the worktree and its branch are gone, and the task is back in its folder. Sent back: the result says why. Change it, commit, and ask again.

- **A review that sent the change back** says the same again, without a new review, as long as neither the branch nor the merge message has changed. If the reviewer is wrong, say why in the message: the next one sees the earlier review and your answer.
- **Conflicts** are taken back and named. Merge the base into the branch, resolve them there, commit, ask again.
- The project may want locks to be held while anything is merged. `worktree_merge` waits for them, up to an hour, or says who has them.
- The checkout that has the base branch must have no uncommitted changes, or nothing is merged into it.
- A task that ends with unmerged work is reminded of it once.
- `worktree_drop` gives the worktree up. With unmerged work it needs `discard`, and the user has to agree.

Use one for any change of size in a git repository; small fixes the user watches can go into the folder directly.

## Snapshots

In a git repository pleico keeps the files of a task after each call that may have changed them, for forks (`pleico-tasks`). They are commits that only `refs/pleico/TASK` leads to: no branch, index or ordinary push has them, but `git log --all` shows them, and files that git neither knows nor ignores are in them. They go after 30 days. To remove those of a task at once: `git update-ref -d refs/pleico/TASK`.

## Persistent ones

The user can give a project worktrees that stay, for longer lines of work, with a name, a branch and the branch they go back to. One that exists already can be taken on by its path. Tasks can be started in one, by the user, a template, or for a subtask by a task of the same project (`worktree` in `task_spawn`). A branch that begins in one goes back into it. An exclusive one takes one task at a time; others wait in the queue. Unless one says so itself, the project's settings say whether they are. Merging one (on the page or with `pleico worktree merge`) can have a message of its own.

One can also be on another machine of yours; tasks started in it work there (`pleico-machines`). Git sync and services only use those on the server.

Worktrees are in the state folder, or in the project's `.worktrees`, as the project says.
