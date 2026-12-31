# Design

What pleico is made of, how the parts work together, and why. What each part offers its user is in the [README](README.md) and in `skills/pleico*`.

pleico runs coding agents for one user on their own machine, and is developed by one of them: it builds, tests and deploys itself. Three things follow from that. A crash or a restart must never take running work along. Nothing may give a task more rights than the user gave it. And a bad release has to undo itself.

## Processes

| Command | What it does | Ends with |
|---|---|---|
| `up` | Supervisor: runs `serve` and the Node service, starts them again, switches releases | the user |
| `serve` | The web server, one thread. Twice a second its tick starts what is due | a deploy |
| `turn ID` | One turn of a task: asks the model and runs its calls until it has nothing more to do | itself |
| `aside ID` | One call that runs beside others of its reply | its call |
| `code ID` | One script of an agent outside | itself, within a minute after nobody waits for it |
| `job ID` | One shell command, background job or terminal | its command |
| `attend RUN` | Looks after one run of a service | its command |
| `automation ID`, `fetch ID`, `send`, `seek KEY` | One run of a trigger, sync or merge that had to wait or happens on another machine, one fetch, one round of sending, one search | itself; for a trigger that watches, its script |
| `claude-service` | Node: Claude subscriptions, MCP servers, Web Push, state machines, scripts of code mode, speech to text | a deploy, after its open turns |

Everything but `up`, `serve` and the Node service is detached. systemd ends a unit with all its processes, detached or not, so the unit needs `KillMode=process`; `up` warns if it has another. A Blood trap (an index out of bounds) ends the whole process, so it must not be the server's, and a turn has to survive the restart that its own deploy causes.

The server's tick has to be quick, because the same thread answers requests: it only looks at the database, and starts and collects processes. A process proves that it lives by holding a lock on `run/ID.lock`, which the kernel frees when it dies, however it dies. Process numbers are only used while such a lock is held.

## State

Everything is in the state folder, `~/.local/state/pleico` or `PLEICO_DATA`.

- **`pleico.db`**: SQLite in WAL mode, opened by every process for itself. `db.blood` is a small driver over the real libsqlite3 for Blood's `sql` package.
- **Files**: `run/` (locks, process groups), `backups/` (the database before an upgrade), `jobs/ID.log` (output), `memory/`, `plugins/`, `worktrees/`, `releases/`, `secret.key`.

**Settings from the environment** can stand in the state folder's `.env`: `main` starts itself anew with them (`enter_env`), because all that it starts reads them from its environment.

**Migrations** (`schema.blood`) are numbered in the order they were released; a number that was committed never changes, and none is added below the highest. Only `up` and `serve` migrate; `smoke` never does, because it tries builds that aren't live. A migration must leave the release before it working: its turns are still running, and it may be gone back to.

**A copy before each upgrade** (`upgrade.blood`): if a database with data in it needs a migration, `VACUUM INTO` writes it to `backups/before-N.db` first, where N is that migration, with all that is still in the WAL. Under a lock, because several processes may start at once; `up` doesn't count the time that a server holds it as a failed start. Without the copy nothing is migrated and the server ends, so that a full disk makes a deploy go back instead of leaving no way back. The last three are kept.

What is guaranteed: `up` goes back to `previous` without touching the database, which works because of the rule above, so nothing is lost by that. It holds for one release back. Whoever goes further needs the copy, by hand, and loses what came after it. What turns of the old release write between the copy and the migration is in the database but not in the copy.

Several processes write the same task, so a change names only its own columns (`set_task`), and whatever is decided and done has to be one statement.

## Tasks

Every chat is a task (`task.blood`). Its log, `events`, is append-only, and everything a model gets to see is computed from it.

- **Messages** go through the `messages` table, from whomever they are. `sender` is empty only for the user's own words.
- **What a task is doing** is its `phase`, a generated column: new, queued, starting, running, waiting, paused, done, failed, stopped or cancelled. `lifecycle.blood` has the one table of what may follow what. `advance` makes a move in a single statement that names the phases it is allowed from, and says whether it happened; nothing else writes the columns behind the phase, and a test looks for that. Ask for `phase`, or `at_work()`, `in_turn()` and `unfinished()`, never for the columns.
- **Starting:** a message or "start" makes a task `starting`. The tick starts its turn if there is room (`why_wait`, then locks), else it is `queued` with a reason. The turn itself says that it has begun, so a task never looks idle in between.
- **A name of its own:** a task that wasn't given a title names itself with `_title`, a field of the tools a task usually begins with. It comes with a call that is made anyway, so it costs no request. `meant` takes it out like the reason, and `take_title` only replaces a title that is the beginning of the prompt.
- **The order in the queue** is in `why_wait`. Repairs come last: they wait until nothing else goes on in their project.
- **Its project stays:** one with unfinished tasks, also paused ones, can't be removed, and a task whose project is gone can't start or go on (`can_go_on`). Each of the two is one statement that looks for the other, so nothing comes in between.
- **Ending:** the first `End` counts. A turn that is being stopped may just have ended by itself, and its parent must hear of it once.
- **A turn** (`turn.blood`) takes the messages, asks the model, runs the calls, and starts over. How a request went is a `Step` or a `Fault`; `after_step` and `after_fault` say what is `Next`, without touching anything, so every case is tested:
  - The model has answered: finish, unless somebody wrote or work isn't merged.
  - The reply was cut off at the output limit: let the model go on, three times at most. The report joins the parts.
  - The connection broke in the middle of a reply (`Broken`): the text so far is kept and the model goes on from there. A call in it doesn't count, because it may lack a part. After five in a row it is the provider's failure.
  - It doesn't fit into the context window: compact from a part that fits for sure, once; if it still doesn't fit, fail.
  - The provider fails: the fallback profile takes over for the rest of the turn.
  - A limit on use, and no fallback: the turn ends and the task is queued until the limit ends (`held_until`), so it holds no place meanwhile. The provider says when that is, or the pauses grow to an hour. A balance or a cap that is used up is no such limit.
- **Calls of one reply run side by side** if they only look or wait (`beside.blood`):
  - `side_of` has the lists. Whatever isn't on them runs alone, after all before it and before all after it: everything that changes something, and the shell, because nobody can tell what a command does. `sleep` too, since it is there to put time between two calls. What looks doesn't start before a wait in front of it is over, because it is meant to see what was waited for.
  - An MCP tool counts if its server marks it read-only. That is believed for this only, never for approval, and such a call is not repeated if it was cut off.
  - **Approval stays one at a time and in order.** `judge_call` goes through them; one that may run starts at once, while the next is judged or waits for the user.
  - Each slow one is a process, `pleico aside`, with a row in `asides` from its approval until its result is in the log; eight at most. Not a thread, because Blood gives one neither the machine nor a database connection, and a trap would take the turn along. What is quick is done by the turn itself. `run/` has files for each call (`files_of`), so two searches don't share their output.
  - **Results are logged in the order of the calls,** by the turn alone, so requests grow as always and each call has one result. If the turn dies, the next finds the rows and waits for those still at work, or takes their answers. Stop ends them (`kill_asides`).
  - On another machine they are calls like any others, if it has the server's version: an older one would mix up their output.
  - With a subscription, Claude Code runs the calls of tools marked read-only at the same time. They carry that mark by the same lists, and the Node service passes those that come within 40 ms on together (`tool_calls`), because the log needs them in one event.
- **If a turn dies,** the tick notices, because the task is `running` and nobody holds the lock. Another turn takes over at once (`Revive`), up to three times an hour; then the task fails. It begins with `recover_calls`, because a provider wants a result for every call:
  - A command outlives its turn. `jobs.call` says which call it belongs to, so the new turn waits for it, or takes the result if it has ended meanwhile.
  - A merge is asked for again, because it either has not begun or left nothing to merge. On another machine, what was asked for already isn't asked for twice (`was_asked`): the turn that takes over gets the answer to the first time.
  - `running_call` is written before a call runs. A call that isn't that one never began, such as one that waited for approval, and runs now. What only reads runs again, and a question still stands. So does `sleep`: its seconds are counted anew, but `until` means the time it meant when the call was logged (`made_at`), or a turn that dies just before 15:30 would sleep until tomorrow.
  - For anything else the model hears "Command interrupted" and has to look itself. An interrupted `secret_set` is never run again, because the log doesn't have the value.
- **If a job's runner dies,** as when the computer goes down, `lost_jobs` notices in the same way. A background job's task gets a message; a call that waits gets "Command interrupted".
- **Whoever starts pleico again asks `own_program`** for its file, never the system directly: a turn or a job outlives restarts, and `blood run` deletes the program it has made when it ends. On Linux a copy in `run/` then takes its place.
- **Why there is no daemon for commands:** each has a runner of its own (`pleico job`), which survives everything that a daemon would, and takes only its own command along when it dies.
- **Subtasks** report to their parent with a message. The move that ends one and that message are one transaction, so a parent that waits for it never gets the report twice. They never wait for a free place, or a parent waiting for them would block it. Only for a persistent worktree in which somebody else works alone: those above and below a task don't count as somebody else (`worktree_taken`). What a task may choose for one it sees with `project_list`, `profile_list` and `kind_list` (`config.blood`). The first says which projects there are, and whether the user is asked before work starts there; ids, names and folders are no secret from a task, but nothing else of another project is shown. The other two name what a subtask would really get in this project, and nothing of how a provider is reached. A kind that is limited to certain tools has the lists if it has a tool that takes such a name (`Kind.allows`), so the settings needn't name them. Where a parent has no limit, its subtasks in the same project have none either, unless one is given (`create_task`): the user lifted it for the whole of the work. A subtask in another project has the limits of that one.

## Forks

`fork.blood`. A fork is a new task with a copy of another's log up to one event. Every event can be the last one.

- **It is a copy**, not a link, because everything about a task is computed from its own log, and the original goes on. Costs stay with the original; of the tokens each context keeps the last count, which says how full it is. The search over all tasks leaves the copied part out (`forked_events`).
- **The conversation stays the same to the byte,** so the model's cache and signed thinking still fit. Only a session of Claude Code can't go on in two tasks: there the fork gets everything as text.
- **Calls without a result get one that says so,** and are never run again: they have happened, only not in this conversation. Notes are worked out from the log, because `notes` only has them as they are now. The goal comes along, paused. Subtasks, jobs, a plan and what was allowed for the session stay with the original.
- **It waits for the user.** A message from pleico tells the model where it works now and what state the files are in.
- **Files:** as they were then, as they are now, both in a worktree of its own on a new branch, or the same folder. The branch goes back to where the original's does.
- **Snapshots** (`keep_files`, `take_snapshot`) are what makes "then" possible: after each call that may have changed files, and at the beginning of a turn, for what the user changed. Each is a commit made with an index of pleico's own (`pleico-index`, beside git's), so neither the user's index nor a branch is touched. HEAD of that moment is its first parent, the snapshot before its second, so one ref for each task, `refs/pleico/TASK`, keeps them from git's clean-up. They stay in the repository, and an ordinary push doesn't take them along; refs without a new snapshot for 30 days go.
- What git ignores isn't in them, nor are new files over 20 MB. Where git needs more than 10 seconds, or there are more than 20,000 new files, that task gets no more snapshots and says so once: a task's work never waits for them, and never fails because of them.
- On another machine the snapshots and the worktree are made there (`tree_snap`, `tree_fork`). The server doesn't wait for it: the fork can't start until it is done (`tree_goes`), and is paused if it fails.

## State machines

What has a life of its own has one list of states, and one function that moves it, in a single statement that names what it is allowed from. The caller learns whether it happened, so of two processes only one goes on. Nothing else writes these columns; `test/lifecycle.test.mjs` looks for that, and each has a test with every move from every state.

| What | States | Moved by |
|---|---|---|
| Task | `phase` | `advance`, `lifecycle.blood` |
| Run of a trigger, sync or merge | `phase`: queued, waiting, running, done, failed | `advance_run`, `automation_run.blood` |
| Trigger | `phase`: off, approval, failing, on | `advance_trigger`, `automation_trigger.blood` |
| Git sync | `status`: waiting, ok, skipped, error, fixing, stuck | `advance_sync`, `automation_sync.blood` |
| Service | `status`: approval, starting, up, stopping, backoff, stopped | `advance_service`, `services_run.blood` |
| Call for another machine | `state`: waiting, taken, done, dropped | `advance_call`, `machines.blood` |
| Goal of a planner | `state`: draft, open, working, checking, proven, disproven, blocked, dropped | `advance_goal`, `goals.blood` |
| Goal of a task | `state`: active, paused, blocked, reached | `advance_aim`, `aim.blood` |
| Job | running or how it ended, and who hears of that | `advance_job`, `job.blood` |
| MCP server | busy, off, problem, signing-in, signed-out, ready | `phaseOf`, `mcp.mjs`; overtaken work has no say |

A `phase` is a generated column, so releases before it can go on writing what it is made from. What only decides, without keeping anything, is a function without side effects: `after_step` and `after_fault` for a turn, `Supervision.after` for `up`, `follow` for what the Agent SDK says of a turn.

Not everything with a flag is one. A cron entry is on or off and may have one run queued; a delivery is waiting, sent or failed and has a single writer; a proposal of the sweeper is decided once, and an item of a design is created once. More would only be more to read. A merge is not kept either: up to the merge itself nothing has an effect, so after an interruption it is simply asked for again. On another machine, how far it has come is noted with its call.

## The goal of a task

`aim.blood`. A task can be kept at a goal: when its turn would end, another round begins in the same conversation. In the code it is an `aim`, because `goals` are the planner's, which hands its goals to workers.

- **The user sets it with a message**, `/goal` or `/goal:verified` (`heed_goal`), wherever messages come from: the page, a new task's prompt, a terminal, a cron entry of theirs. The message stays in the conversation as their own word, so the approver judges by it. `/goal pause` and the like are no messages; nobody else's words are looked at for this.
- **The model may set one, too**, regular or verified. It can't replace, change or drop an open one of the user's, nor get rid of the check of one of its own.
- **Who says that it is reached:** of a regular one the model itself. Of a verified one another agent (`have_verified`, the planner's verifier), which gets the goal, the user's words, and from the author only where to look. A "no" or "don't know" keeps the goal open and counts as a round, so claims come to an end as well. `revision` keeps a check of the old wording from counting for a new one.
- **Rounds** (`next_round`, from `turn_is_over`): before everything else that may keep a turn from ending, but after waiting messages. None begins while subtasks are at work, because their reports start the task again. They are capped (25, or as set), and the task's budget counts as always. With the cap reached the goal is `blocked`; the user's Resume gives as many rounds again.
- **Blocked** takes the same claim in two rounds. Resuming takes the user: the model may only do it once they have written something since.
- What the model is told about it is a `context` event without the number of rounds, which stands in the message that begins one, so requests only grow. The end is told once in the report (`told`).
- Every change is an event (`goal`, and the message of a round) with the goal as it was then. A fork takes its goal from there.
- A planner has no such goal, and neither has a task with a state machine: they have something else that says how they go on.

## The planner

A kind of work with `planner` (`goals.blood`) sets goals and has others reach them. It is built around one thing: nobody who has an interest in a goal being reached can say that it is.

- **Only a check makes a goal proven.** `advance_goal` is the one function that writes a goal's state, and `Prove` comes from `checking` alone. The planner's tools have no word for it.
- **How a criterion is checked is set when it is written:** a command, a verifier or the user. Nothing is guessed from its words, and the report names what each goal rests on.
- **A command has to fail before the work** (`failed_first`), or it would prove nothing. Exit status 126 or 127 and an interruption say that the check is broken, which is neither a yes nor a no (`unsure`).
- **Blocked isn't disproven.** What could not be tried is `blocked`; `disproven` takes a verifier that agrees, and it is told that a missing service or right doesn't count.
- **What the user agrees to is written by pleico from what is stored,** with each command in full, and characters that can't be seen are refused. So `agreed` commands run without the approver; only a rule that denies them still counts. Commands added later, or without the user's yes, go through `decide`. Making a criterion easier or giving up a goal asks the user.
- **Branches:** the planner's own, made with the first work, and one for each worker that merges into it without a review, because that branch is nobody's yet and the checks follow. Merging the planner's own is reviewed as always, and refused (`goals_in_the_way`) until all goals are over and proven on its last commit (`stale_goals`).
- **On another machine** all of this happens there: the branches, the checkout for checks, the commands and the verifiers. A check is one operation, the checkout and the command in it. What the machine's own limits refuse is `unsure`. The page can't ask the machine whether goals are stale, so it goes by the commit that pleico last heard of (`plans.head`).
- **Checks run in a checkout of their own** (`TASK-check`), brought to the commit and cleaned before each criterion, but not of what git ignores. It goes with the planner's worktree.
- **Findings** and the goals are in the database, so workers can be thrown away. A worker that fills a context without a finding is stopped (`is_lost`), because each summary would lose what it knows.
- **The planner's turn ends while workers work,** and their reports start it again. That is no news to anybody (`plan_goes_on`). If it ends with the plan open, it is told once (`goals_left`).
- Checks run in the planner's turn. If it dies, `goal_check` runs again, a command left behind is killed first, and a question to the user still stands (`ask_or_wait`).

## Critics

`critic.blood`. A critic is a subtask with origin `critic` on another model than its author's (`critics_for`): the profiles that were named, else the task's `review_profile`, which its merge review uses as well, else the first of the settings with another model.

- **It isn't told the author's reasons.** The order is written by pleico from the user's words, the component that the task was started on, and the result, and `look` is one of a few words, because a free text would be used to explain oneself. In a change it looks itself, with git.
- **Every finding is answered** (`critic_answer`). Whoever ends without is told so twice, not for ever, and nothing is blocked: two models can disagree without end. What stays open, and what is rejected although serious, stands in the report (`critics_report`), so the user has the last word.
- The findings are a JSON block at the end of what it writes; one that has none is shown as it is, and never counts as "found nothing".
- `critic_ask` waits for them within the call, as a merge does for its review.

## Ideas and components

`ideas.blood`. An idea is what the user said, written down; a component is a piece of work that came out of ideas. An idea needn't lead to one: writing down and finding out whether there is something to do are two steps, or every passing thought would become work. "Task" stays the word for an agent's run, and `component_tasks` says which were started on which component.

- **The collector** is a task with origin `ideas`. It writes down, merges and links ideas (`idea_links`), and has else only some tools for reading. It can neither ask nor make components, because it doesn't have the tools for it.
- **Reflecting** (origin `reflect`) looks at one idea again, when the user says so and as often as they like. The task gets the idea, what is linked to it, what came of it, and which ideas are new since the last time (`idea_text`). It makes components, or writes into the idea what is missing; "nothing yet" is a good result. Splitting a component (origin `split`) has the same tools. No other task has any of these.
- **Where it was said:** the page adds its path and the last write of the map it shows (`said_at`), and `idea_tasks` says into which ideas that went. The task gets the place with the sender `pleico`, and only what looks like a path is taken (`is_page`), so that nothing can be said with it.
- **Whose words:** what the user said is theirs. What the collector makes of it is an agent's text, so a task that is started on a component, splits one or reflects on an idea gets it with a sender, and only a fixed sentence as the user's word. Critics and merge reviews get the component as well, marked as an agent's (`component_behind`), because that sentence only points at it.
- **Few questions** is a limit, not only a wish in the prompt: `asked_enough` refuses the fourth.
- **Only the user says that something is done.** A task that ended well may still have missed the point.
- An idea's earlier texts are kept by the database (`idea_versions`), whoever changes it. Components can't need each other in a circle (`needs_deep`); a mistake in one of a component's fields changes nothing.
- Collectors run side by side: one that waits for an answer would hold up everything that is said after it.

## Other machines

A task with `machine` works with the files and commands of another machine (`machines*.blood` on the server, `local*.blood` there). [docs/MACHINES.md](docs/MACHINES.md) has what is still to come.

- **The same program runs there,** as `pleico local`, with a state folder and database of its own. A call is done by `run_tool` like here, for a stand-in of the task and the project (`accept_call`). So a tool needs nothing extra to work there; `THERE` lists those that do. Whatever else a tool does (memory, notes, subtasks) stays on the server. `read_result` looks here first and then there, where a long result was cut.
- **A mailbox, not a socket:** a call is a row in `machine_calls`. The machine asks for calls with a request that `Site` holds open, and says which it `have`s; it is given all others that are open, so a lost response loses nothing. Answers go with a request of their own. While calls come one after the other, the server looks every 20 ms.
- **A call happens once.** Its id is made from the task and the model's call, so a turn that takes over asks for the same one (`recover_calls`). The machine writes a call down before it begins, and keeps the answer until the server has it. A process that died there starts again only for what can be repeated, or for a command, which outlives it (`revive_calls`).
- **Away is not an error.** `on_machine` waits, however long, and tells the user after a minute. The server itself never waits for a machine; only turns, runs and the command line do.
- **Worktrees there** are made, merged and removed by whole operations (`tree_op`, `worktree_ops.blood`), the same function that does it here. It gets all that it needs with the call and knows nothing of tasks. What to do is decided on the server (reviews, the user's yes, locks, who is in the way), and so is what it means for the tasks (`tree_apply`).
  - **An answer counts when it comes in,** not when somebody reads it: `/machine/answer` writes down what has changed before the call is done. So a merge is known even if its turn was stopped, and the page and a cancelled task can ask for something without waiting. It may come twice, so `tree_apply` must be able to.
  - **Stop** takes back what the machine hasn't been given yet (`TakeBack`). An operation that takes effect is never broken off, unlike one that only looks (`is_look`).
  - **If the machine dies in the middle,** the operation begins again, and must find out how far it was. A merge notes where the base was, and `merged_since` looks whether it has reached it: the branch is part of the base, or for a squash the first commit since then has the same message. Only its own `MERGE_HEAD` is aborted. A squash that was cut off before its commit leaves changes in the base's checkout, and the merge then says so instead of clearing them away.
  - **In order:** what changes the worktrees of a project is done one after the other, as it was asked for (`await_turn`), because a cancelled subtask's worktree has to go before the one that it was made from.
  - **The page** gets 202 with the id of a call, and asks `/api/machines/calls/ID` until it is done; `api` in `core.js` does that for everybody. It isn't a held response, because that has to send its status before anybody knows it, and `/mcp` can use the same. If the machine is away, the page says so at once.
  - **A merge of a kept worktree** is always a run (`pleico automation`), because it may need locks. It waits in the queue while the machine is away, and one whose process dies is started again under the same id, so the machine gives it the first answer.
  - **Never taken for gone:** only git on the machine can say that a folder is missing. A discarded worktree is there until the machine has answered, and until then its task doesn't start (`tree_goes`). Only what is on a machine that the user has removed from pleico is forgotten without asking it.
- **The user's instructions for every project go along** (`Given`, `machines_given.blood`): the global `AGENTS.md`, global and plugins' rules and skills, and pleico's documentation. The context question brings the first two and the names of the skills; `load_skill` brings the skill's files.
  - **On equal names the machine's own win,** because they are nearer: the workspace's and project's folder, the home folder there, then the server's. Of the instructions the server's come first, so the machine's have the last word. Only pleico's documentation is always the server's, as nothing may hide it.
  - They are data for one task. What has to be a file lies in the task's scratch folder there, within the machine's limits, and nothing is installed.
  - Nothing of a project's folder on the server is in it. Values of the task's secrets are masked, and a file of a skill that has one stays behind, as does a link out of the skill's folder; the task is told which. A skill's files may have 4 MB.
  - A program there that doesn't know of this leaves it out and answers as before.
- **Facts come from where the files are** (`facts_there`): whether a path is in the workspace, where a link leads, what only a person may allow. The decision is made here, with the machine named to the approver.
- **The machine's limits** (`beyond_limits`) are asked again before each call is done, whoever allowed it. They are in its own settings, and a command that names these isn't run. What is `closed` (`local_closed.blood`) is compared as it is written and as links lead, and without regard to case where the file system has none; reading, writing, searching and listing ask the same function. An entry that can't mean what it looks like makes the settings invalid, and then nothing is done. For worktrees that goes for every folder that git would change, also the one that has the base checked out (`beyond_tree_limits`).
- **A machine's token** is good for `/machine/next`, `/machine/answer` and `/machine/output`, for its own calls, tasks and jobs, and for `/download/`. What it reports unasked is never in the user's name.
- **Secrets** are sent only if the checkout says so, and are encrypted there as here. What comes back is masked on the server.
- **Jobs and terminals on the page** (`machines_jobs.blood`, `local_jobs.blood`): `machine_jobs` has what the machine last said about its jobs, and `far/MACHINE/ID.log` in the state folder a copy of a part of the output. So whoever shows a job reads a file here, as for any other job, and `piece_of` masks it. Output is sent only while somebody watches: a process there (`pleico local watch`) sends pieces, and each answer says whether to go on and from where. The copy grows at both ends; earlier output is fetched when somebody scrolls there, and a flood is skipped. What is typed is a row in `machine_inputs`, and goes in order, once, with the answer to the held question.
- **Cron entries, triggers and templates** may name a machine. The clock and a trigger's script stay on the server, and only the task works there. If it is away, the task starts and waits. A task that wants to create an entry or trigger for a machine always asks the user (`other_machine`), because what starts later is watched by nobody.
- **Which folders a machine offers is decided there,** with `pleico local add` or in the terminal interface. The page only shows the command: with a button for it, whoever controls the server would choose the folders. The server hears of one for each project, where its tasks begin (`checkouts`); those offered beside it (`also`) and for every project only the machine knows, as they matter for its limits only.
- **A folder that is taken back** is refused by the machine from that moment. The server hears of it at once if it can be reached, else with the machine's next question.
- **As a service** (`local_install.blood`) it is a systemd user unit or a launchd agent. Both end only its own process, so commands go on through a restart, and both start it again when it ends, but not once the server has refused its token: systemd goes by the exit status 3, launchd only by whether it ended well, so there it does (`PLEICO_SERVICE`). `login` starts it again. At each start it asks the login shell for its PATH (`service_path`).
- **An update** takes the server's file if its SHA-256 is the one in the server's list, has it try itself in a state folder of its own (`smoke`), and only then puts it in place. The old one stays beside it until the new one has reached the server, and comes back if that doesn't happen. A pleico from the Nix store is updated there.
- **Versions:** `nix/version.nix` makes a digest of all that is compiled, so server and machine have the same version exactly if they do the same. The page says when they differ; nothing is refused for it.

## The map of a system

A graph for each project (`catalog*.blood`): entries in a hierarchy, edges, and types that say what each may have. `skills/pleico-graph` has what it is for its user. Nothing marks an entry as outdated and nothing updates it by itself; the user decided so.

- **Everybody writes the same map,** at the same time. So a write names what it changes and leaves the rest, is checked against the graph as it is inside one immediate transaction, and happens as a whole or not at all. `change_entries` is the only way, also for undoing and importing. It collects everything that is wrong, because an agent that writes a hundred entries should hear of all mistakes at once.
- **What is checked** is the state after the write, not each step, so the order within it doesn't matter. Only what is written is checked against the types: a new version of pleico may bring stricter ones, and old entries must not stop anybody from writing others.
- **Triggers keep what was there** (`graph_changes`), as part of the project's newest write, so nothing can change a row without that. An undo is a write like any other and can be undone. A whole write is only taken back if nothing in it has changed since.
- **Types** come from `STARTER` in the code, and a project stores its differences as a JSON merge patch, in which null says that something was taken away. So new versions improve them for everybody.
- **Contains is no edge** but the parent, or there would be two hierarchies.
- **Approval:** a task's own project's map is free to read and write. Another's goes by the rules and the approver, like its conversations; `graph_scope` says which, for both the decision and the tool. What a task writes is masked first, because others read it.
- **Whose words:** what is in a map was mostly written by agents. A mapping task's prompt (`start_map`) names a key, which can't say anything, and never a title.
- **The kind `map`** is in the code (`map_kind`) and not in the configuration, so it gets better with pleico. It has no shell and can't write files; `task_spawn` gives its subtasks the same kind.
- **Diagrams** (`catalog_mermaid.blood`): Mermaid has no safe way to quote, so in a label only letters, digits and a few signs are written as they are, and all else as numbers (`mermaid_text`). Ids are made from keys, with a prefix, because words like `end` mean something. A test has the real Mermaid read the worst names. What lies deeper than a diagram goes is drawn as what it is in, with its edges; that is what keeps one of a large map readable.
- **Sizes:** answers have pages, diagrams a most of entries and then less depth, and a write 500 things. The whole map is read for each call, which takes milliseconds with the 5000 entries it can have at most.

## The terminal interface

`pleico tui` and `pleico local tui`. `tui_state.blood` has what it knows and what keys and answers do to it, `tui_draw.blood` makes lines of text from that and the size of the terminal, without side effects, and `tui.blood` has the loop around both.

- **Blood's `terminal` package has the terminal:** raw mode, keys, pasting, sizes, colours, and writing only what changed. It publishes how to undo each mode before it sets it, so the terminal is put back on a signal or a trap as well.
- **Two processes.** The one with the terminal only draws. What it asks for goes to `feed`, which has the database or the connection, one question at a time. So a slow server holds up no key, and nothing that goes wrong there prints into the picture.
- **One door** (`terminal_tool`), here and from elsewhere: `TERMINAL_TOOLS` lists all that it can do, and a test asks for everything else. From elsewhere it is `/terminal` with a token from the table `terminals`. That isn't a column of `api_tokens`, because an older release would take such a token for one that can do everything.
- **The user makes the token** and types it in on the machine, as with the machine's own. So there is no route that hands one out, and it works without a password.
- **Text goes through `shown`** before it is measured: on top of `visible` it spells out what nobody could see.
- **A yes is for what was on the screen.** A request begins at its beginning, and `y` counts only once each of its lines was in a picture (`read`). The same goes for an answer that a question offers, such as the "Start" of a plan. An answer that was begun before the request came up has to be sent again. A request of more than 60 kB doesn't come along with its task: the rest is fetched with `task_request`, and none of it counts as seen before all is there.
- **What it starts on a machine:** before the picture it asks in plain text which project an unknown folder is of (`offer_this`), and starts `serve` if none runs (`begin_serving`), by the service if there is one. The lock of `serve` sees to it that there is one at most. It has a session of its own, so it outlives the terminal, and the user is told before and after.
- **Beside the conversation** the list only takes columns away: what was asked, laid out and seen is the conversation's own (`beside`).
- **What may have arrived isn't sent twice:** without an answer from the server, the text comes back with a warning.

## Scripts

`code_run` (`code.blood`, `claude-service/code.mjs`) runs a script that a model wrote. It calls tools, and only what it returns goes into the conversation. `code_search` runs one that looks up what there is to call.

- **The script needs no yes, because it can do nothing itself.** It runs in QuickJS, compiled to WebAssembly, in a process of its own that may read nothing but its own code. The state machines' `node:vm` wouldn't do: that is no boundary, and nobody looks at these scripts before they run. All that QuickJS knows of the world is a function that asks for a call, and `fetch` isn't there, because what it sent nobody would judge.
- **Its calls are calls like any others.** They come back to the turn over the open response, those made together as one batch, and go through `handle_calls`: rules, approver, user, checks, masking, side by side. A script has the tools that its task has at that moment, but for those in `NOT_IN_SCRIPTS`. So every kind of work may have it.
- **Calls made together are judged together** (`approve_batch.blood`), or a script with 50 calls would cost 50 reviews. `look_over` finds those that somebody has to decide about; the approver gets up to 20 at once, 20,000 bytes in all, and gives a verdict for each number (a longer call is judged alone), and the user one question about all that it left open. That happens before the first of them runs. Right before each runs, `look_over` goes again, and the verdict counts only if the call, where it leads and why it is asked about are the same (`about_of`).
- **They are events of their own,** `code_call` and `code_result`, with `code:SCRIPT/N` as id: a provider wants exactly one result for the one call it knows. `running_call` stays the script's.
- **What a call brings is for the script** (`run_coded`): MCP tools' structured data, `shell` as `{code, output}`, a file without line numbers, masked but not cut. While a script runs, its task has `SCRIPT_LIMIT` as its `result_limit`, by which all that cut go. The log keeps the beginning.
- **`{{base64:` or `{{text:` in a text is refused** for MCP tools; only `file()` makes one. A script passes on what other tools brought, which may have such a text in it to get a file sent.
- **A script doesn't outlive its turn.** Running it again would make its calls again, and what it had in mind is gone. The model gets the list of calls that were made (`end_script`), and a command that still runs is waited for.
- **Time** counts only while the script computes, in the child, which is the only one to know. The parent has a limit of its own for a child that doesn't get to it. A script that waits while no call is open would wait forever, and ends.

## State machines of the user's

A kind of work may name a **state machine** (`states.blood`, `claude-service/states.mjs`): a function in JavaScript that is called before every request and says how the task goes on. `skills/pleico-state-machines` has what it gets and returns. It is a function and not a table of states and events, because what matters is mostly in the conversation, and a function can just look.

- **It decides, pleico does.** What it wants done comes back as calls (`action` events), which go through `handle_call` like the model's: rules, approver, secrets, recovery. Its input to the model carries a sender, so it is never taken for the user's word. It can only take rights away.
- **A state is one event** (`state`) with its context, its input, its calls and all that is stored, so a turn that dies leaves no half of a change. A trigger in the database moves the task into the context in the same instant. `follow_states` begins with the calls that have no result yet.
- **Contexts** are a column of `events`. `in_context` makes the conversation of one from the log: a state may clear it or fork it from another, which copies nothing. Use `seen_events` for what the model has in front of it, and `read_events` for what happened in the task.
- **What a state leaves out stays as it was in its context** (`frame_until`), so that coming back to a context finds the same system prompt and keeps its cache and thinking. For the same reason a tool that a state takes away stays in the request and is refused (`kept_from`); the tools in a request only grow.
- **The script stands in the task's log** (`machine`). A task keeps the one it began with, and a new version can't surprise it halfway.
- **The function runs in a process of its own,** new for each call, so nothing can last that isn't stored. Node's permissions keep it from files, programs and the environment. They don't cover the network: `states-net.mjs` only lets sockets go to public addresses, checked when they connect, because the function may well fetch an address from the conversation. All that guards against accidents. Against a wicked script there is the user, who allows its exact text, and the approver, who is asked before a task tries one that isn't allowed.
- **It costs little:** 50 to 100 ms for each request, 300 ms with 20 MB of conversation, which it gets whole. Waiting for `fetch` has a clock of its own. Its answer is kept (`state_answer`) if it is needed again before anything else happens.
- **state.json begins with** what the task was started with: from the user, a subtask's parent, a cron entry or a trigger. A trigger's own is part of what the user allows; one that comes with an event is data from outside, like the rest of it.
- **With a subscription** the SDK runs the loop, so the function is asked after each call (`wants_change`), and a new state ends that loop. Each context has its own session; a fork begins with the conversation as text.

## What the model sees

**Requests only grow at the end** (`context.blood`). That keeps the prompt cache warm, and Claude refuses its own thinking if anything before it changed. So:

- `Ask.key` names everything in front of the history: provider, model, system prompt, tools. When it changes, earlier history goes in as text, once. Changing a prompt or a tool does that to existing tasks; that is intended.
- Compaction replaces history with a summary and the most recent part, as text.
- `AGENTS.md`, rules, the skills list, the memory index and the names of secrets are `context` events: logged once, and again when they change. In the system prompt each change would cost the task its native history.

**Thinking** is kept twice. `raw` has the provider's own items, and goes back to the same model unchanged: Claude's signed blocks, OpenAI's encrypted items, and `reasoning_content`, `reasoning` or `reasoning_details` of Chat Completions servers, under the name it came with. DeepSeek refuses a request that leaves any out. `thinking` has what a person can read, often a summary, for the page only. Another model never gets either. With a subscription, Claude Code's session keeps the thinking.

**Long results** are cut in the middle and kept whole (`keep_result`), MCP tools' as well. `tasks.result_limit` has the limit of the profile at work, so whoever cuts finds it, also on another machine, which gets it with each call. `read_result` asks that machine for what it has kept.

## Models

A profile (`config.blood`) names a provider and a model; a provider speaks the Messages API, the Responses API, Chat Completions, or is a Claude subscription (`provider.blood`, `claude.blood`). The default provider is that of the default profile, for everything or for a project.

`Fault.fallback` marks errors that are the provider's trouble; only those move a turn to the fallback profile. `limit` marks those that pass with time, and `full` a conversation that is too long. The providers have no common code for the last one, so `says_too_long` goes by their words. Short waits happen in `step`, after `retry-after` if there is one; a wait of more than a minute is the task's. Questions beside the conversation (approver, compaction) go through `ask_once`.

With a subscription the Agent SDK runs the loop, but its tools call back into pleico, so approval and logging are the same. Its sessions resume only from the folder in their `session` event.

## Approval

`decide` in `approve.blood`, in this order:

1. The project's rules (`policy.blood`): a denial stands.
2. Starting work in another project goes to the user, because it has other rules, secrets and MCP servers, unless they allowed it for good (`may_begin_in`): with a rule for exactly `task_spawn` or `prompt_design` whose target names the project, which is what "Always allow this" adds. A wider rule, such as one for `task_*`, may not have meant that. One that denies `project:ID` denies this as well.
3. What needs nobody: reading and changing files in the workspace, the task's own notes and subtasks, and conversations of its own project. If the project asks about or denies what no rule covers, that goes for changing files too.
4. What only a person may allow (`only_a_person`): the state folder, `.git`, pleico's own routes and command line.
5. A tool that the user allowed for the session (below), unless the project denies.
6. What the rules say, then the approver, a model that sees the user's words, what another task handed on, and the call. It sees neither what the agent says nor what tools returned, because those can carry instructions. Anything unclear goes to the user, and so does a call of more than 100,000 bytes (`LONGEST_REVIEW`): it is never shortened for the approver, because what is left out could be its worst part. A command that long (`runs_script`) goes back to the model instead, which is told to create files with `write_file`. Not so other tools: a long `write_file` outside the workspace would come back as a write inside and a `cp`, and nobody would see the content. The user can add to its instructions and to those of merge reviews, for all projects and for one (`user_adds`).

**Changing files** (`edit_is_free`) needs nobody because it can be seen and undone. But for what runs later without anybody starting it, or tells agents what to do: `GUARDED` has the names, at any depth, and the approver judges those, and all Nix files, which a flake may read. What decides is the file that really gets written: `real_path` follows links, also one to something that isn't there yet, which writing would create. Names are compared as a file system would that ignores case. A folder with a file called `HEAD` counts as a git repository, whatever its name, and so nobody writes such a file freely. In the home folder or above it nothing is free, because there everything is configuration. On another machine that machine decides this, after its own limits.

The starter rules allow only exact commands, because with arguments even `ls` or `git diff` can reach or write other files. That costs approver calls, and is meant to.

The matcher doesn't try to understand shell syntax: only a plain command line can be allowed by a pattern, and any fragment is enough to ask or deny. Keep it that way. **This is no sandbox.** An approved command has all of the user's rights, and in a project that allows everything the checks on commands only guard against accidents.

**Persistent worktrees** a task may give to its subtasks (`task_spawn`), because that gives no rights: only those of its own project, whose rules apply there as well; an exclusive one is waited for; one on another machine asks the user like any work there; and only the user merges them. A template can't choose one for a subtask, since a repository may bring templates. In somebody's worktree a branch can only start from that worktree's (`only_base`), or work could go past whoever looks at the whole.

**"Allow for this session"** (`allow_for_task`) lets one task use one MCP tool with any input. `allowed_tools` has the tool with its server's address, so another server under that name isn't meant. Only what its server marks as read-only or not destructive can have it; no mark means destructive, which is MCP's own default. `lasting_address` looks at the mark again for each call, so a tool that turns destructive is asked about again. It goes before a rule that asks, because it is the answer to that question, but after a denial, and it doesn't cover files that a call sends (`judge_files`). Subtasks and clones don't get it.

**What is judged is what runs.**

- `path_of` and `history_scope` read a call's arguments both for `decide` and for the tool, also what is meant when one is left out. A call that has a field twice is refused (`said_twice`): one reader takes the first and the page shows the last.
- A file that an MCP call sends is judged as `read_file` would be (`judge_files`), on top of the call. `files_sent` finds them both for that and for sending. A rule that denies reading it denies the call; one that allows the tool isn't enough for a file that may not be read freely, or `github__*` would allow sending any key.
- A command's `cwd` counts as `cd FOLDER` in front of its script, and its `stdin` as more lines after it (`command_of`). So a rule for `git status` doesn't allow it in a folder that brings its own git configuration, and one for `sh` doesn't allow any script. A command with `stdin` can't be allowed for good, because the rule would allow its input as commands.
- A `cwd` in or around the state folder or in `.git` needs a person.
- Links are followed before anything is compared, and the approver and the user are told where a path or folder outside the workspace really is (`leads_outside`).
- `search` and `find_files` don't follow links they find, and leave the state folder out when they look through a folder around it.

**Other projects' conversations** (`search_history` with `task` or `project`, `history_read`) go by the rules and the approver, like files outside the workspace. Starting work there needs the user's yes, once or for good, because it gives a task that project's rights. Reading gives none, but a task that reads what somebody else wrote, such as a repository's issues, must not get to all the user's other work by itself. So does what looks at or writes to its tasks: `task_list`, `task_wait` and `task_message` (`abroad_of`). A message to a task that isn't at work would start it, so that goes to the user each time, whatever the rules say about messages. Their target is `project:ID`, and `project:*` for all, which leaves out those that a rule denies or asks about by its target. Each conversation is masked with the secrets of its *own* project, before it is searched, so that not even a search for a value tells anything. What `secret_get` gave is in the log as it was, and stays out altogether.

**No tool queries pleico's database.** It has the keys, tokens and secrets of everything, and no filter of the output would hold against a query that spells them differently; nor could a query be judged by the project it is about. So there is a tool for each thing that a task needs to know: `search_history` finds a line and gives its message's number, `history_read` shows the message whole. A rule about the first counts for the second. A command that names the database is first told of them (`better_asked`), and goes to the user only when it is made again.

**Whose words** something is decides how it is judged, so text from elsewhere must never get an empty sender: webhooks, script output, skills from a repository, other tasks, also in a clone. `without_tags` keeps such text from posing as another part of a question.

**What runs by itself** (trigger scripts, services) runs only if the user allowed exactly this text: `approved` holds its digest. What a task or a repository brings waits in the inbox.

`library_check.blood` refuses calls that repeat themselves or throw away work unseen, from the log. Tools that only read should have names that fit its `LOOKS`.

`test/boundaries.test.mjs` has every way around this that a review found. Add to it.

What the user writes with their yes goes to the task with the result (`with_comment`).

The model says why it makes a call in `_reason`, a field that `offered` adds to every tool that somebody may have to approve. `meant` takes it out again before anything judges, compares or runs the call. The approver otherwise sees none of the agent's words, because they can repeat what a web page told it; so this one is a single masked line, marked as a claim, and must never make a call acceptable.

A reviewer's "no" is kept (`reviews`, by commit and merge message), so the same question isn't paid for twice. The next reviewer reads it as a quote to check.

## Secrets

`outreach_secrets.blood`. Encrypted with AES-256-GCM under `secret.key`, each bound to its project and name. Commands get them as environment variables. Whatever shows command output to a model, the log, the page or `/mcp` goes through `mask`, before it is cut. `secret_get` is the one way for a value to reach a task's model; the page and `/mcp` can show one on request.

## The parts around tasks

- **Jobs** (`job.blood`): a shell call is a job somebody waits for; past its time limit it goes on as a background job. Input that comes with the call is in the job's row; the command reads it from a file, because a pipe that nobody reads would hold up the runner. A terminal the user opened (`personal`) is not a task's to read.
- **Watching a job** (`live.blood`, `web/live.js`): one response that stays open, with a line of JSON for each piece of output, and input over the ordinary route. It isn't a WebSocket, because this needs no second protocol: the request is guarded like any other, also by the `x-pleico` header, which a WebSocket can't send; it works through any proxy; and `http` would hand a WebSocket's connection over and leave frames, pings and slow readers to pleico. A browser keeps only six such connections to a server, so a page in the background gives its own up. A command is removed as soon as its call has a result, often between two looks at it; whoever watches is then told that it has ended (`gone`), not that a file is missing.
  - The page says how far into the log it has got, so nothing comes twice after a break or a restart, and the server remembers nothing. Whoever begins anew gets the last 1 MB of a terminal's log to replay, or a log's last 1000 lines. Answers of the terminal to questions in replayed output are thrown away, or the shell would find them typed.
  - `piece_of` hides secrets: it looks at more than it sends, so that one across the edge of a piece is found, and holds back what may be the beginning of one. Send output no other way.
  - `Site` asks each viewer in turn, from the server's own thread. A step is one small read. Who is behind gets a few pieces in a row, fewer the more viewers there are; who is far behind skips ahead; a connection that doesn't take what it got isn't asked. `Wakeful` lets the server wake up every 20 ms while somebody watches, and only then.
  - A session that ended ends its streams within half a second.
- **Patterns** (`pattern.blood`) in results, conversations and the output of jobs are regular expressions of Blood's `regex` package, compiled with fixed budgets: it never goes back in the text, and refuses a pattern that would need a large machine. So no pattern can hang a turn or, for `/mcp`, the server, which also counts lines only up to a size. Secrets are masked before the search, so that it can't tell what they are. Files and the memory are searched by ripgrep, in the task's process.
- **The dev shell** (`flake_folder` in `project.blood`) is that of the worktree a command runs in, if it has a `flake.nix`, and else that of the project's folder; never one of a folder that isn't a checkout of the project.
- **Files** (`files.blood`): `change_text` is behind both `edit_file` and `memory_edit`. ripgrep finds files and lines. For it a glob outweighs `.gitignore`, so what fits a glob is compared with the files that aren't ignored.
- **Worktrees** (`worktree.blood`): `home`, `branch` and `base` of a task say where its worktree goes back to. What git does is in `worktree_ops.blood`, the decisions are in `worktree.blood`. A path only means the same on the same machine, so compare both. Merge only through `merge_branch`: it locks the repository, merges the commit that was decided on, and takes conflicts back. A review is a subtask with origin `review`.
- **Automation** (`automation*.blood`): cron entries, triggers and git sync. Start tasks with `start_from`, which keeps each message's sender. The digest of an approved trigger is that of its JSON, so a new field has to be left out while it is empty (`omit_empty`), or every trigger would wait for the user again.
- **Triggers that watch** (`automation_watch.blood`): the script is tied to its `pleico automation` process like a service to its own, so it outlives the server and never its keeper. That process looks twice a second whether the trigger is still the one that was allowed. These runs don't count among the few that may be at work at once.
- **Moving** (`automation_move.blood`): what is written to the repository is read back and compared before the database says that it is there, because an approval is for the exact text. Files come first on the way in and go last on the way out: a row that says `repo` and has no files is taken for removed. Only new files are written, and only the definition's own are removed.
- **Changing one in the repository** (`rewrite_trigger`, `rewrite_daemon`) is for the user alone; a task can write files anyway, and its text then waits like any other. It works in the project's own folder only: a folder that is reached by a link is refused, and so is a file that is one. The files are read back as with a move, and put back if they don't say the same. What the user saves is allowed by that, under the hash or digest of what they had opened, so a change that came in meanwhile isn't overwritten.
- **Services** (`services_run.blood`): a script that always runs, looked after by `pleico attend`.
- **The sweeper** (`services_sweep.blood`): a task with origin `sweeper` that reads old tasks, whose text may try to talk it into something. So its tools are few, and `sweep_close`, the only one that changes anything, doesn't rely on its judgement:
  - It takes only tasks that the sweep was given (`sweep_scope`), untouched since, that wait, failed, are paused, stopped or queued, with no subtask or command still at work. A task that superseded another must be newer, in the same project, and not itself given up. At most ten in one sweep, and none that the user has brought back before.
  - Closing ends a task as `stopped`, not `cancelled` (`Close`): the worktree and the conversation stay, and a message lets it go on. Unlike a paused task it holds no locks and keeps no cron entry from running. So the worst that an injected instruction achieves is a few old tasks to bring back, which the page offers.
  - The rest it proposes. A message to a task that the user passes on unchanged keeps the sender `sweeper`, so the approver never takes it for the user's word.
  - The tool is there even if the user has switched closing off, and then refuses, because the tools are part of every request.
- **Locks** (`services_locks.blood`): taken all or none, in one statement. A tree of tasks holds them in the name of its top task (`locks`) until the tick finds that the tree is over. A run of a trigger, a sync or a persistent worktree's merge holds them while it works (`run_locks`), and loses them when it ends or `collect_runs` finds its process dead. Whoever asks whether a lock is free looks at both, in the view `lock_holders`. What a run needs is settled in `may_run`, before its process starts; a script lets go before its events start tasks, which may need the same lock. A task that skips or fails instead of waiting takes its locks when it is made, so that two can't both find them free. The server never waits for one: a merge from the page whose lock is busy becomes a run.
- **A template on the page** fills the form for a new task, and what then stands there counts (`settled`), also what the user has taken out. Elsewhere what isn't said comes from the template.
- **Library** (`library*.blood`): templates, plugins (files, `plugins/ID` and `plugins/ID.json`), the designer, and `skills/pleico*`, which documents pleico for people and tasks.
- **The designer** (`library_design.blood`): a task with origin `design`. `proposal_of` reads the last JSON block of its answers that has a proposal in it, in whatever shape models write one. `create_items` makes the items by the functions their own forms use, so a proposal can do nothing that a form can't.
  - Whoever sends an item's definition along has read it, so a trigger's script is allowed by that. The page shows every setting of an item and sends what it showed. The command line sends only which item, so a trigger waits to be allowed.
  - An item is known by its digest, not its place, because the design may write another proposal while the user reads this one. `design_made` has what was created, so nothing is made twice.
- **Knowledge** (`knowledge.blood`): skills, rules, memory. A file in the project that is a link leading out of it is not read. The memories of all projects are folders below the global one, so whatever reads that has to leave `projects/` out: a task gets the global memory and its own project's, and there is no tool for another's.
- **MCP servers** (`claude-service/mcp.mjs`): the Node service holds the credentials and makes the calls. The tool list comes from the `mcp_tools` table, which changes only when a server does. A server's "read-only" and "destructive" hints allow nothing by themselves; they only decide whether the user may allow a tool for the session. A server with many tools, or one the user chose, isn't in the list: a task looks with `mcp_find` and calls with `mcp_use`. Both are always the same, so finding tools doesn't change what is in front of the history. `meant` unwraps the call before anything judges, runs or logs it.
  - **Changing one** (`change`): what the page doesn't show, it doesn't send either, and it stays as it is. Tokens, a client's secret and typed-in variables are bound to the address, or to the program with its arguments: with another one they are dropped, with the sign-in, its client and any sign-in that is still under way (`forget`). A refresh of tokens that began before the change may not write its answer (`here`).
- **Files for MCP tools** (`sent_files.blood`): `{{base64:PATH}}` in an argument becomes the file's content in base64, and `{{text:PATH}}` its text, in `with_files`, right before the call goes to the Node service. So the log, the requests, the approver and the page have the path, and no model repeats the content.
  - Only a whole value counts, or the end of a data URL. Else text that a model quotes from a page or an issue could name a file, and it would be sent.
  - A file that has a secret's value in it isn't sent: in base64, `mask` wouldn't find it in what the server answers.
  - From another machine it comes in parts (`file`), because an answer has to fit one request, and several calls may be answered at once. Each part has a mark that changes with the file.
- **Saying no** to a script keeps the digest of what was refused (`denied`) and switches it off. Another text switches it on again, so that it asks (`put_trigger`, `put_daemon`); what the user switched off by hand stays off.
- **Notifications** (`outreach_notify.blood`): `notify` only writes rows; `pleico send` sends them. Through apprise only a report is sent as markdown, because a script or an error message must look as it is; where a service makes HTML of that, `for_html` keeps `<host>` from becoming a tag. What keeps failing is news once, when it begins.
- **Buttons on Web Push:** each has a token of 32 random bytes for one answer to one request, good for a day. `pleico send` makes it for each message, so it is nowhere but in there: not in the log, the page's API or what goes through apprise; `action_tokens` has its hash. `press` checks it, looks whether the task still waits for exactly that request, and decides, in one statement. The trigger `decided` then takes all tokens of the request away, whoever decided. Every refusal is the same answer. The text shows the whole call in front of the reason, masked and with invisible characters spelled out. If it is longer than `SHOWN_WHOLE`, nothing that agrees is offered, only "Deny". A merge shows its branches and message, not the change.

## Speech to text

The page records (`web/speech.js`), pleico passes the audio on (`speech.blood`), and the Node service has it transcribed (`claude-service/speech.mjs`): by `whisper-server`, which it runs itself, by a server elsewhere, or by DeepSeek.

- **Audio and its text are private.** They are only ever in memory: no file, no log, no error message has them, and they go nowhere but to the chosen engine. A redirect is not followed, or the engine could send them on, with the key.
- **In pieces, because no engine takes a stream.** `Cutter` cuts at pauses, and where it is quietest after 25 seconds without one. In doubt sound counts as speech, since a piece too many costs little and a lost word a lot. Whisper makes up words for noises, so its server gets a model that tells speech from other sounds.
- **One piece after the other,** so they come out in order. The page keeps a piece until its text is there. One that fails stays first in line, and is tried again with the next, or when the user says so.
- **The server never waits.** The route gives the audio to the Node service and has an id back; the page asks for the text with it. A service that doesn't know the id is a new one after a deploy, and the page sends the piece again.
- **`whisper-server`** listens on 127.0.0.1, starts with the first piece and ends after ten idle minutes, because a model takes much memory. It is tied to the Node service by a pipe (`KEEPER`), so it ends with it, even if that is killed. What it prints is only looked at until it listens.
- **Models** are only downloaded when the user says so, from whisper.cpp's repository at a fixed commit, and compared with the size and SHA-256 in `MODELS`. What there is of one is read from the disk (`stateOf`), not kept. `whisper-server` isn't part of pleico's package: with ffmpeg and llama.cpp it would add 1 GB.
- **Keys** are with those of the providers, as `speech:ENGINE`. One for a server elsewhere is forgotten when the address changes.
- What is dictated goes into the text box and is never sent by itself. The text boxes use `dictation` in `web/dictate.js`. Only the recorder sends by itself: once the text of the whole recording is there, and not if the page was left while it recorded. Until then it takes no new recording, which would push the words out. What is typed there is sent only with its button, and spoken words that couldn't be sent move into the text field when one changes over to it.
- **It listens exactly while its state is `listening`:** from the first sound that comes in until `stop()`. A stop also takes back a start that still waits for the browser or the user; a microphone that is given later is let go at once. The recorder's ring shows this state and nothing else.
- The recorder asks for the microphone when it is opened, and lets go of it until the first click. A browser that doesn't remember the answer asks again then.
- The microphone needs https or localhost. pleico sends no `Permissions-Policy`, whose default allows the microphone to the page itself; a proxy that sends one has to leave `microphone=(self)`. The recording worklet comes from `web/`, so the page's policy stays as it was.

## Access

`access*.blood`. Without a password pleico only listens on its own machine. `refuse` guards every route; those without a session are in `OPEN` (such as the one for a notification's button, whose token is the authority), and `/hook/`, which has the trigger's secret, is answered before it. "Its own machine" is a loopback address in `PLEICO_LISTEN`; anything else, and any name in `PLEICO_HOST`, needs the password (`check_exposure`). The http package only knows IPv4 addresses but serves any socket, so `listen.blood` opens the one for IPv6 itself. Requests need a known Host, one of the names in `PLEICO_HOST` or this machine's own, never "any", or a foreign page could reach the server by pointing its name here (DNS rebinding); and they need the header `x-pleico` to change anything or to watch a job, so other web pages can't use the server.

`/mcp` takes an API token, whose holder can do **everything the page can**, also change rules, read secrets and make more tokens. Their words are the user's: the user made the token for an agent of theirs. Some clients send every argument as text, so `as_typed` reads `"5"` as a number where the tool's schema wants one. Tasks have tools made for agents (`access_mcp.blood`); every other route is a tool as it is (`access_api.blood`), with its schema from the type the route reads. A test fails for a route that is neither a tool nor left out for a reason. What decides must have been there to read: `task_get` has the first 60 kB of a request and says how much `more` there is, and `task_decide` allows such a one only with the `seen` that comes with the last piece of `task_request` (`unseen`). A merge whose change was cut before it was asked for (200 kB) can only be allowed on the page. `Site` holds the responses of waiting calls, and of those who watch a job, open and asks again, because the server has one thread. `http` doesn't say who is calling, so `Noting` records which connection a request came on.

**Scripts from outside** (`access_code.blood`), at `/mcp/code` and `/mcp`, run in the same sandbox as those of tasks. The server's thread can't look after one, so each is a process, `pleico code ID`, which makes its calls through `run_mcp_tool` as the command line does, with the token's rights. `code_runs` has its answer, and `Site` holds the response until then. A held response says every few seconds that somebody waits (`seen`); a script that nobody waits for, or whose token was revoked, ends before its next calls.

**Before something is destroyed or allowed** (`destroys`), the user of the client is asked by MCP elicitation, in direct calls and in scripts, which ask once for what they do together. An allowing `task_decide` counts, because a script can't have read what it allows; the question shows it. A client that can't ask makes its calls as always: the holder of a token may do what the page can.

- A question is a row in `elicitations`. Only the token that was asked can answer, the first answer stands, and it counts once.
- With the protocols of 2025 the held response is a stream of events in which the question goes out, and the answer is a request of its own. Whether a client can be asked it says only at its start, so the id of its session says it from then on (`CAN_ASK`): the server still keeps no sessions.
- With the one of 2026 the response ends with the question, and the client makes the same call again with the answer. A digest binds it to that very call.

The command line (`access_cli*.blood`) works on the database and calls what the routes call. What only the tick does, it writes down, and says so if no server answers; MCP servers go through the Node service. It refuses to run in a task's shell, and `runs_pleico` sends such commands to the user: a new command goes into `CLI_VERBS`. Names of internal processes (`attend`, `fetch`, `send`, `seek`) must not be those of commands. Text that the user is about to allow is printed through `visible`, so that nothing in it can hide on a terminal, and what they allow is the digest of what was printed.

## The page

`web/` is plain ES modules without a build step. Browsers ask for each file every time (`no-cache`), so a deploy shows at once, and get it only if its `ETag` is another one. Text is set as `textContent`, or goes through `markdown()` in `markdown.js`, the only place that makes HTML of it: raw HTML stays text, links only lead to the web, and pictures aren't loaded, because their address could carry something out. The pictures of a map are the one other thing that is made from text; see below. `markdown-it.js` is that library, unchanged, and so are `xterm.js`, `xterm-fit.js` and `xterm.css`, which are only loaded for a terminal. xterm.js writes styles of its own, which the page's policy allows; scripts still come only from `web/`.

- **The picture of a map** (`graph.js`) is drawn by Mermaid, `mermaid.js`: only its flowcharts, bundled as its first lines say, 700 kB, and loaded only for this. It works under the page's policy, because it neither evaluates code nor loads anything. It is safe without `markdown()` because its SVG never becomes HTML: `drawing` reads it as XML and refuses it if anything but shapes and text is in it, or an attribute that could run, load or lead somewhere. That comes after the names are written as plain text, and after Mermaid's own `strict` level without HTML labels; clicks are the page's, by the ids the server gave. A ```mermaid block in markdown stays text.
- `core.js` has the router: `addPage(name, draw)` draws `#/name/...` into `#page`, and `panel(draw)` makes a part that can be on any page. What a page leaves running stops when it is no longer shown (`keep`).
- **Pages that refresh themselves** (`following`) draw only what is new, and not while somebody types, marks text, is asked something or has a dialog open. `redraw` gives the focus back to what had it, by its name, so everything one can press needs a name of its own.
- **What can't be undone takes two presses** (`sure` in `core.js`): the button itself asks, and nothing is drawn anew around it meanwhile (`isAsking`, which `keep` looks at). A held key or a double click doesn't count as the second. Where more has to be said first, such as what a removal takes along, there is a warning with buttons of its own instead.
- A task's page (`task.js`) asks for new events since the last; what waits for the user is pinned on top and moves into the conversation once it is settled. A task that is paused because its budget is used up waits for the user as well (`over`), in the inbox and its count, though its phase is only `paused`. The command it waits for is shown with its last lines, which come by the stream of any job. Going to another page and back keeps the page with its draft.
- **"Fork here"** (`forkable` in `task.js`) is a button in every entry of the conversation and every call, seen when one points at it or comes to it by keyboard, and always on a touch screen. Its words come from the style sheet, so they are no part of the text. The numbers of the events come beside them (`numbers`).
- **"Go to"** (`palette.js`) is one box for places and commands, because there are few commands and one often doesn't know which of the two one looks for; `>` leaves only the commands. The page has all names and looks through them itself, so typing never waits for the server: `/api/places` brings those in the database, from one statement and never a value of a secret, and `/api/places/PROJECT` those in files, at most once a minute. Skills and rules that several projects share count once. Templates of plugins aren't in it. What comes in later doesn't move what is chosen with the arrows. An entry leads to its tab, where `goThen` waits for the page and `point` looks for the name in it, so a tab needs nothing for it but to show names as text of their own. Commands press the buttons that the task's page shows anyway (`SAFE`): what isn't offered there can't be done here, and one that loses something, merges or approves doesn't belong in that list. While another dialog is open it stays closed, since going somewhere would lose what was typed there. A terminal gets the key first and keeps Ctrl and K while its job runs (`live.js`).
- **Commands in a message** (`commands.js`): while a message box holds the beginning of one, it suggests them, those about a goal that is there only if there is one. What they do is the server's matter.
- **Two views of a task** (`arrange` in `task.js`), chosen for each browser in its `localStorage`: the same parts, moved to another place in the document rather than only by CSS, so that a draft stays and the keyboard goes through them in the order one sees. What is a tool call has the class `call`; choosing a view folds or unfolds all of them, and the ones that come later start that way.
- **Following the end of a page** (`scroll.js`) is one switch for all pages: ↓, or opening or writing to a task in chat mode, turns it on, and scrolling or another page turns it off.
- **Contexts on a task's page:** everything in the conversation knows its context, and choosing one only hides the rest, so what comes later or moves (a settled question) finds its place whatever is shown. What is in view, the state and its profile are kept for each context while the events come in (`follow` in `task.js`), by the same rules as `frame_until`; the facts on top are those of the context the task is in.
- **A task's script in the inbox** (`askMachine` in `states.js`) is shown as a change of the script that is allowed, and the hash sent is that of what was shown. If the server refuses it, the page says so and draws what there is now.
- `overview.blood` has what spans tasks: the list, the inbox, and the names for "Go to".
- **Search** (`overview_search.blood`) may have hundreds of megabytes to read, so a process of its own does it, `pleico seek KEY`. The route answers 202 until it is done, and the page asks the same again; `/mcp` holds the response meanwhile. Regular expressions go to ripgrep, whose engine takes time in proportion to the text whatever the pattern is, with a limit all the same. Texts are masked before anything looks at them.

## Deploy

`deploy.blood`: build a commit with Nix, which runs the tests, try the result (`smoke`), switch the `current` link, ask for a restart. `up` goes back to `previous` if the new release doesn't get healthy.

SQLite is linked into the binary. The linker must not see the shared library, or nothing finds it at run time; hence `nix/sqlite-static.nix`, which the dev shell passes as `-L`: clang looks in `/usr/lib` before `LIBRARY_PATH`. The builds in the sandbox have no `/usr/lib`, so `LIBRARY_PATH` is enough there. `vendor/pty` is Blood's own package, unchanged but for its tests: Blood refuses C code of external packages when the system's headers are in the Nix store.

**On a server** (`nix/module.nix`, `nixosModules.default`): the state folder is where it always is below the user's home, so the projects, which are there as well, are not in it: a task needs a person for everything in the state folder. The `pleico` on `PATH` there runs as that user, or root would leave files that the service can't change. A flake check makes a system with the module, without building it.

## Files for other machines

`nix/static.nix` builds the same program as one file that needs nothing from Nix: static for Linux on x86-64 and ARM, and for macOS on ARM, which only needs `libSystem`. All three are built on x86-64 Linux; `nix build .#downloads` has them with their SHA-256 sums.

- **Clang compiles and zig links.** Blood brings no libc for another system, and Nix's compiler would link this machine's. zig has musl and Apple's `libSystem`, and signs what it links for macOS ad hoc, without which an ARM Mac refuses it. So `BLOOD_CC` is a small script that passes on what Blood asks for. SQLite is compiled by zig for each, with the options that the package for this machine has.
- **The processor is named** (`BLOOD_CPU`). By default Blood uses instructions that x86 before 2013 and a Raspberry Pi 4 don't have, and the program would just die there. macOS has to be 15 or newer, which is what Blood compiles for.
- **Nothing may touch the file afterwards**, or its signature is void; and Nix refuses it if a path of the Nix store is in it.
- **What such a file expects of its machine:** `bash` (3.2 will do), `chmod`, for most work `git` and `rg`. Root certificates come from the usual places under `/etc` on Linux, and from the keychain on macOS; `SSL_CERT_FILE` isn't read. Without any, each HTTPS request fails and says so. Names are looked up by musl on Linux: `/etc/hosts` and the servers in `/etc/resolv.conf`, but no plugins of `nsswitch.conf`, so usually no `.local` names.
- The page and the skills are not in the file; only `serve` needs them (`PLEICO_SHARE`).

The server offers them under `/download/` (`machines_files.blood`), to sessions and to machines' tokens. A deploy doesn't build them, because they take minutes: the user starts that on the page or with `pleico machine build`, in a process that outlives the server, from the source that this pleico brought along. `VERSION` beside them says which version they are, as the next deploy leaves them as they are. The page's command to install one checks the SHA-256 that the page itself was given. The user's own builds, for systems that these aren't for, lie in `local/` in the state folder as `pleico-PROCESSOR-SYSTEM` and count first (`programs`); `file_for` makes the same name from what `uname` says.

While it builds, each Linux file runs `smoke` in an emulator of an old processor, which any newer instruction would end. Nothing here can run the one for macOS. `nix flake check` builds them all, which takes some minutes.

## Tests

End-to-end tests run the real binary against fake providers, a real git, and Chromium. Each server has a state folder and a reserved port of its own. A test must not rely on time passing: when one fails only under load, there is a race, so far as often in pleico as in the test.
