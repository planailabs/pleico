---
name: pleico-tasks
description: How a pleico task lives - states, messages, goals (/goal), forks, subtasks, the queue, budgets, pausing, questions, todo lists, notes, compaction and reports.
---

# Tasks

A task works in turns. A turn starts with a message and ends when the agent answers without calling a tool. The task is then `done`, and any message starts it again.

**States:** new, running, waiting (for the user: an approval, a question, a merge), queued, paused, stopped, failed, done, cancelled. Only cancelled is for good; clone such a task to go on.

## The user's side

- **Messages** sent during a turn are read before the next step, and can be taken back until then. Until then the user can also change theirs.
- **Pause** lets running calls finish. **Stop** kills them. **Cancel** ends the task and its subtasks, with their jobs. **Resume** starts a turn without a message. **Clone** makes a new task with the same first message and settings. "Pause after this turn" lets the task come to its own end first; then only the user gets it going again.
- **Fork here**, on any entry of the conversation, makes a new task that knows everything up to there and waits for a message. Its files are, as the user chooses, as they were at that point (only in a git repository, and not what git ignores), as they are now, or it works in the same folder. The first two give it a worktree of its own. Working memory and goal are those of that point, the goal paused; subtasks, jobs and a plan stay with the original.
- **Queue:** the settings and each project may limit how many tasks run at once. The rest wait, oldest first; Start now skips the queue. Subtasks don't count and never wait for a place. A task also waits here while its provider's limit is reached, and says until when. A task that repairs a trigger or a service waits until nothing else goes on in its project; Start now starts it anyway.
- **Side by side:** calls of one reply that only look or wait run at the same time, such as searches or `task_wait` for several subtasks. So make them in one reply. Commands and all that changes something run one after the other, in order.
- **Interruptions:** if a turn dies, another one takes over by itself, up to three times an hour. A call that never began is made then, a question still stands, and a call that was cut off returns "Command interrupted".
- **Budgets:** tokens, dollars, or minutes since the start. A task over one is paused; raising it lets it go on. A project may also have a price per day. The user can start a task without a limit of its project (`unlimited`), and its subtasks then don't have that limit either, unless `task_spawn` gives them one in `budget`. Leave `budget` out if the user didn't ask for a limit. A subtask in another project has that project's limits.

## Goals

A task with a goal is kept at it: whenever its turn would end, another round begins, until the goal is reached, blocked or paused.

- The user writes `/goal` and what is to be reached, or `/goal:verified` for one that another agent has to confirm, as a message or as the prompt of a new task. `/goal edit ...`, `/goal pause`, `/goal resume` and `/goal clear` are about the one there is. The page has buttons for the same, and the number of rounds (25 at first, 0 for any number). Agents outside have `task_keep_at`.
- The model sets one with `goal_set` for a request that clearly takes many steps; it can't change one of the user's. `goal_update` says how it stands:
  - `reached`: all of it is, and that was seen. For a verified goal a verifier looks for itself. If it says no, the result says what is missing.
  - `blocked`: something only others can change. It counts when the same is still in the way a round later. A question for the user goes through `ask`.
  - `resume`: only after the user has written that it should go on. `drop`: only one's own.
- While subtasks are at work, no round begins; their reports start the task again. Wait for a job with `job_wait`.
- Rounds that are used up block the goal. Resume, by the user, gives as many again.
- Planners set goals of another sort (`pleico-planner`), and state machines decide themselves how a task goes on, so neither has this one.

## Subtasks

`task_spawn` hands a piece of work to a subtask that runs beside its parent, in the same folder, or in another project if one is named. It sees nothing of the parent's conversation, so its prompt has to say everything (`pleico-prompts`). A prompt template can take the prompt's place: `template` and `values`. `worktree` puts it into one of the project's persistent worktrees; if another task works alone there, it waits.

- `project_list` shows the projects (`project`), and for each whether a subtask may start there, or the user is asked first. "Always allow this" on that question allows it from this project to that one for good. The subtask works in that project's folder, with its rules, secrets, MCP servers and limits.
- `kind_list` shows the kinds of work (`kind`), with the profile and the tools each gets, and `profile_list` the models (`profile`), with effort, window and prices, and which can't be used for lack of a key. Without a choice the subtask gets the usual ones, which both lists mark. A cheap model is enough for looking things up.
- Its report comes to the parent as a message, or as the result of `task_wait`.
- `task_message` writes to it, `task_raise_budget` gives it more, `task_cancel` ends it.
- `task_list`, `task_wait` and `task_message` work for the project's other tasks as well (`all` lists them), and for those of another project once that is approved. A message that would start a task of another project again always asks the user.
- At most 12 at work at a time, and four levels deep.
- Its calls are judged by what the *user* asked for, not by what the parent says.

Subtasks in the same folder see each other's changes. For changes side by side, have each start its own worktree.

## For the agent

- `ask` for what only the user can decide, with likely answers as options.
- `todo` for work with several steps: the user sees it, and it survives compaction.
- `note_set` for ids, decisions and results you will need later; `note_get` after a compaction.
- At 80% of the model's window the conversation is compacted into a summary and the last messages. `search_history` still finds everything from before, by a regular expression in any case, with `all` in every task of the project, or with `task` in one. `project` (an id, or `all`) looks through another project's tasks, which has to be approved; their secrets stay hidden.
- `history_read` shows what was found as a whole: `message` is the number after `#`, `from` the line to go on at, `around` how many messages before and after to show too. With only `task` it shows that task's last answer, with `result` a long result that another task was shown cut. Don't look into pleico's database for any of this: that is refused the first time, and then takes the user.
- A result that was cut names an id: `read_result` reads the rest, or the lines that fit a `pattern`, with `context`.
- A task without a title is called like the beginning of its prompt until its agent names it, with `_title` in its first call or `task_title`.
- End with a short report: what you did, what you checked, what is left.
