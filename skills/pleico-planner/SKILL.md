---
name: pleico-planner
description: The planner in pleico - a kind of work that sets goals with criteria, has workers reach them, and lets pleico prove them. Use when a request is large, or has to be shown to work.
---

# The planner

Choose the kind of work **planner** for a new task, on the page or with `pleico task start --kind planner "..."`. It doesn't change anything itself. It works out what you want to have in the end, splits that into goals, gives them to workers, and has every goal checked.

## Goals and criteria

A goal has a title, criteria, and if need be parts and other goals that it needs first. Each criterion says how it is checked:

| Kind | Who checks | Good for |
|---|---|---|
| `command` | pleico runs it; exit status 0 means that it is met | Everything that a command can show |
| `verifier` | Another agent looks at the result. It isn't told what the planner or the workers say about it | What takes judgement |
| `user` | You | Taste and wishes |

- **A command has to fail before the work,** or it shows nothing. pleico runs it first. `fails_first: false` is for what works already and has to stay so.
- **Commands run in a clean checkout** of the commit, with nothing in it but what git ignores, so that packages and builds can be used again. They have 30 minutes, and have to bring what they need.
- A command that can't run at all says nothing about the goal, and is no failure of the worker.

## How goals stand

| State | |
|---|---|
| `draft` | You haven't agreed to it yet |
| `open`, `working`, `checking` | On the way |
| `proven` | All criteria are met. Only pleico says so, after its checks |
| `disproven` | It can't be reached, or isn't so. A verifier has to agree |
| `blocked` | Something is missing. That is not an answer, and the report says what has to happen |
| `dropped` | Not wanted any more |

## What you decide

- **The plan.** You see the outcome, limits, assumptions and every command, and agree or say what to change. Commands that you agreed to run without being judged again; a rule that denies them still counts. With "Start right away" (`--goals-ok`) you aren't asked, and commands are judged like any other.
- **Easier criteria** and **giving up a goal.** The planner can add goals and criteria by itself, but not take any away.
- **A third try** at the same goal.
- On the task's page, under **Goals**, you see every goal with its checks, and can drop one or open it again.

## How it works

1. In a git repository the planner gets a branch and worktree of its own when the first goal is worked on. Each worker gets one too, which goes back into the planner's. Nobody reviews that merge, because the checks follow.
2. A worker gets the goal, its criteria, what you wrote, the limits, and what was found out so far. It notes findings with `finding_add`. One that works through a whole context without a finding is stopped.
3. If a check fails, the planner has to say what is to be different, and either the same worker goes on or a new one starts.
4. Later work can break what was proven, so before the planner's branch is merged, everything has to be proven on its last commit. That merge is reviewed as the project says.
5. The report begins with what was not reached.

Without a repository the work and the checks happen in the folder itself.

`pleico task plan ID` shows the plan. Tools: `plan_set`, `plan_show`, `plan_agree`, `goal_add`, `goal_change`, `goal_work`, `goal_check`, `goal_end`, `finding_add`. Any kind of work with "planner" switched on has them, also one that goes by a state machine (`pleico-state-machines`), which can call them itself.
