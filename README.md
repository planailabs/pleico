# pleico

A small web-based coding agent written in Blood. It works with the Anthropic API, the OpenAI API and your own Claude subscription, compacts long conversations, and can develop and deploy itself.

```sh
export ANTHROPIC_API_KEY=...   # and/or OPENAI_API_KEY
nix run . -- up                # then open http://localhost:7717
```

A binary from `blood build` works too when started in this checkout, once you have run `npm ci --omit=optional` in `claude-service`.

Run from this checkout, the agent works on its own source by default. For the Claude subscription, install Claude Code 2.1.327 or newer and log in with `claude`, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. It is meant for your own use only: Anthropic doesn't allow offering a claude.ai login to others without approval.

Tasks change files in their own folder freely, but for a few that run by themselves or instruct agents, such as `.github` or `AGENTS.md`. For everything else a reviewer model approves safe tool calls and asks you about the rest. It is a convenience, not a sandbox: approved commands run with your full permissions. Turn it off in Settings to approve those calls yourself, or have a project ask about everything that no rule covers.

To have it always running, make it a systemd user unit, `~/.config/systemd/user/pleico.service`:

```ini
[Service]
ExecStart=/path/to/pleico up
Restart=always
# Or a restart would end all running tasks and commands with it
KillMode=process

[Install]
WantedBy=default.target
```

Start it with `systemctl --user enable --now pleico`; `loginctl enable-linger` keeps it running while you are logged out. Tasks and commands go on while pleico restarts. If the computer goes down, tasks go on when pleico is back, and hear which of their commands were interrupted.

On NixOS, `nixosModules.default` of this flake does all of that for a server: a user of its own, the service, and the programs that tasks find.

```nix
# modules = [ pleico.nixosModules.default ... ], with inputs.pleico in the flake
services.pleico = {
  enable = true;
  address = "::";                      # without this, only the machine itself reaches it
  openFirewall = true;
  hostNames = [ "pleico.example" ];
  path = [ pkgs.gcc pkgs.python3 ];    # what else tasks need
};
```

With such an address it starts once there is a password, so run `pleico passwd` there as root. [skills/pleico-deploy](skills/pleico-deploy/SKILL.md) goes through all the steps, also for a container. `nix/module.nix` has the other options.

## Going back

A new release that doesn't start is replaced by the one before, and that one works with the database as it is by then. Only for going further back, or if an upgrade damaged something, you need a copy: before a new version changes the structure of the database, pleico copies it to `backups/before-NUMBER.db` in its state folder and keeps the last three. Without room for a copy it doesn't start, and changes nothing. `pleico status` lists the copies. To use one, with the version of pleico from that time:

```sh
systemctl --user stop pleico
mkdir ~/.local/state/pleico/replaced
mv ~/.local/state/pleico/pleico.db* ~/.local/state/pleico/replaced/    # with -wal and -shm, which belong to it
cp -p ~/.local/state/pleico/backups/before-36.db ~/.local/state/pleico/pleico.db
```

What happened since then is only in the folder `replaced`. Let running tasks end first, because they go on writing there. Links to deployed releases are in `releases/`; remove `releases/current` there if you want to start the version you installed.

## The page

- **Inbox:** what waits for you (approvals, questions, merges, scripts and state machines to allow, failed tasks), what goes on, and what is new.
- **Go to…**, or Ctrl and K (Cmd and K on a Mac) on any page, finds projects and their tabs, what is in those (services, triggers, cron entries, worktrees, templates, secrets by name, memory files, skills, entries of the map), tasks, ideas, components, pages and settings. Every word you type has to fit, in any order: `shop serv` finds the services of the project shop. A `>` first shows only commands: note a thought, and for the task you are in, stop, pause, resume, compact or show it the other way. Nothing there deletes, merges or approves. The last line searches all conversations for what you typed. While you type in a running terminal, Ctrl and K belongs to its shell.
- **Quick prompt** starts a task for any project; Ctrl and Enter sends it off. A template fills in the form, shows its prompt as it will be, and leaves everything to change. **Search** looks through every task's conversation, for words or a regular expression.
- **Projects:** each has its tasks, templates, worktrees, git sync, cron entries, triggers, services, locks, policy, memory, skills, MCP servers, secrets and settings in tabs.
- **A task** shows what it waits for on top, then how it stands, its reports, todo list and subtasks, and in tabs the transcript, jobs, terminals, changes and working memory. Terminals are real ones, with colours, full-screen programs and the size of the window; a job's output shows as it comes, the last 1000 lines first. ↓ goes to the end of the page and follows it until you scroll, ↑ goes to the top.
  - Beside the model you choose how this browser shows tasks: **Chat mode** has the message box at the bottom, tool calls folded, and opens at the end; **Reagent (traditional)** has the message box on top, all tool calls unfolded, and uses the whole width.
  - **Fork here** shows when you point at a message, a tool call or anything else in the conversation. It makes a new task that knows everything up to that point and waits for your message, with the files as they were then (in a git repository), as they are now, or in the same folder.
  - **/goal** and what is to be reached, as a message or a new task's prompt, keeps the task at it, round after round, until the model says that it is reached. With **/goal:verified** another agent has to confirm it. The goal stands above the message box, where you can pause, change or drop it; it stops after 25 rounds unless you say otherwise. Typing `/` suggests the commands.
- **State machines** has the functions that decide how the tasks of a kind of work go on.
- **Settings** has what counts for every project.

## Projects

A project is a folder with its own rules, memory, environment, dev shell and model profile. It can only be removed once none of its tasks goes on or is paused.

- **Rules** allow, ask or deny tool calls by tool, command and target. The first that fits decides, and what none covers goes to the approver, or wherever you set it. "Always allow this" on a question adds a rule for exactly that call. "Allow for this session" lets the task use that MCP tool with any input until its end; only tools whose server says that they destroy nothing have it.
- **Your instructions** for the approver and for merge reviews can be added to, for every project and for one.
- **Instructions:** `AGENTS.md` files (in the folder, in subfolders the agent works in, in `~/.agents`) and rules in `.agents/rules` are given to the model when they apply.
- **Skills** are found in `.agents/skills`, `.claude/skills` and `.codex/skills`, in the project and in your home folder.
- **Memory** is markdown the agent keeps for later chats, one for everything and one per project. You can read and edit it under Memory in the project, or in the settings.

## The map of a system

A project can have a map of its system: what it is made of (services, modules, data stores, interfaces, functions and so on), how the parts are connected, and which files show it. Under **Map** in the project you see it as a list and as a picture, all of it or one part, change it by hand, and copy it as Mermaid.

- **Map the system** starts a task that reads the project and writes the map; **Update this part** does it for one entry. Nothing is updated by itself, and each entry says when it was written and by whom.
- **Every task** of the project can read and correct it, and so can your agents over `/mcp`. Each write is checked and kept, so you can go back.
- **Types** say which entries, edges and fields there can be. Change them for a project as you need them.

```sh
pleico graph map web "The payment flow above all"
pleico graph show web api.auth
pleico graph mermaid web --depth 2 > system.mmd
```

## Tasks

Every chat is a task. You can write to it while it works, and it reads your message before its next step.

- **Side by side:** calls that only look or wait (searches, waiting for subtasks, MCP tools marked read-only) run at the same time.
- **Scripts:** for many calls, or a result of which it needs little, the agent writes a script that calls its tools and returns only what matters. Each call is approved as usual.
- **Subtasks:** the agent can hand work to subtasks, which report back to it. It sees which projects, models and kinds of work there are, and chooses. You are asked before one starts in another project; "Always allow this" lets this project start them there from then on. The approver judges their calls by what *you* asked for.
- **Planner:** for larger work. It splits what you want into goals with checks, you agree, and workers reach them in branches of their own. pleico runs the checks itself, before the work and after it, and only they make a goal proven. The report begins with what was not reached.
- **Ideas:** say what you have in mind, typed, into the **recorder**, which has nothing but a microphone (or, with "Type instead", a text field), or with the pen at the bottom right of every page, which adds where you are. An agent writes it down and links it to what is like it; it may stay an idea for ever. **Reflect on it** has an agent find out whether there is something to do by now, as often as you like. It asks little, and makes components: pieces of work with priorities and dependencies, on which you start a task or a planner.
- **Other machines:** a task can work on your laptop or another server instead of where pleico runs. `pleico local` there connects out to pleico, takes calls, and has limits of its own that nobody can change from outside. Add one under **Settings**, Other machines, which shows the commands to run there; each project lists its folders under Machines. Their jobs and terminals show live, and if the machine is away, its tasks wait for it. Cron entries and triggers can start tasks there, too. Worktrees, merge reviews and planners work there, too.
- **Critics:** another model looks for what is wrong with the work, when the task or you ask for it. It sees what you asked for and what came out, not the author's reasons. The author has to answer each finding, and you hear of serious ones that it rejected.
- **In a terminal:** `pleico tui` shows the tasks full screen, to start, follow and answer them. `pleico local tui` does so on another machine, with a token that is good for nothing else, and offers the folder you are in to a project if it has none yet.
- **State machines:** a kind of work can go by a JavaScript function of yours. Before every request it looks at the conversation and decides which instructions, context, tools and model come next, for example fix, review and repeat until the reviewer agrees. It can keep JSON, ask the internet, run commands, start subtasks and ask you. You write it on the page **State machines**, try it there on the conversation of an earlier task, and choose it for a kind of work in the settings. A task that goes by one shows its states, and each of its contexts by itself.
- **Queue:** limit how many tasks run at once, for everything or per project. Tasks that repair something wait until their project is otherwise idle.
- **Earlier conversations:** a task can search those of its own project. For another project's, the approver or you are asked, and that project's secrets stay hidden.
- **Budgets:** tokens, dollars or minutes per task pause it when they are used up, and it waits in your inbox for more; a project can also have a price per day.
- **Worktrees:** tasks make larger changes in a git worktree of their own. Per project, a reviewer, you, or nobody decides on the merge. A project can also keep long-lived worktrees that chats start in.
- **Pause** lets running calls finish, **Stop** kills them, and **Cancel** ends the task and its subtasks for good.

## Automation

- **Cron entries, triggers and webhooks** start tasks by the clock, from a script that looks now and then or watches all the time, or from a call to `POST /hook/PROJECT/NAME` with the secret shown under Triggers in the project. Behind a proxy, only `/hook/` has to be reachable from outside.
- **Git sync** keeps a project's folder level with its remote; a task sorts out conflicts.
- **Services** keep a project's commands running, and start a task to repair one that keeps failing. The **sweeper** looks through old unfinished tasks: it closes what a newer task has taken over or nobody needs any more, which you can bring back, and proposes what to do with the rest. It can also be set to only propose.

- **Locks** are names for what must not happen twice at a time, such as a deploy. Tasks, cron entries, triggers, syncs and merges can need some, and wait, skip or fail when one is busy. Under Locks in the project you say which there are, what is usual here, and which are held while a branch is merged.

Scripts that a task wrote or that came with a repository run only after you have allowed exactly that version. The notification shows how a script begins. If you say no, it is asked again only once it is another version. Triggers and services move into the repository (`.agents/triggers`, `.agents/services`) and back with a button or `pleico trigger move`; your approval goes along. You can change and remove them there as well; pleico writes their files, and you commit them.

## Library

**Templates** are prompts with fields, from `.agents/templates` or kept by pleico. **Plugins** are git repositories whose skills, rules and templates every task gets; add only what you trust. **Design a prompt** works a rough goal out with you, and proposes a task, or also cron entries, triggers and skills; you change what you like, tick what you want, and create it in one go. **Docs** explain pleico, to you and to the agent.

## Dictating

Text boxes for prompts have a button **Dictate**: speak, and the text comes in where the cursor is, piece by piece while you go on. You can change it, and nothing is sent by itself. Choose an engine under **Speech to text** in the settings, or with `pleico speech`:

- **Whisper** on the computer pleico runs on. The audio stays there. It needs `whisper-server` on `PATH`, from whisper.cpp (`whisper-cpp` in Nix and Homebrew; it isn't part of pleico, because it takes 1 GB there), and a model, which pleico downloads when you say so: 78 MB to 3.1 GB.
- **A server elsewhere:** a `whisper-server`, or anything that speaks OpenAI's transcription API.
- **DeepSeek**, for $0.116 an hour by its price list, with an API key.

pleico never writes audio to the disk or a log. Browsers give the microphone only to pages with https, or on localhost, and a proxy must not forbid it with a `Permissions-Policy` header.

## Notifications and secrets

The inbox has what is new. A service is there from its first failure on. To hear of it elsewhere, subscribe a browser in the settings (needs https or localhost), or add [Apprise](https://github.com/caronc/apprise) URLs (needs `apprise` on `PATH`). Each channel gets the kinds of news you tick, or all of them if you tick none.

A report goes through Apprise as markdown, everything else as plain text. In a browser, what comes later about a task takes the place of what was said before.

In a browser, a notification that waits for you has buttons, if the system supports them: "Allow once" and "Deny", the first two options of a question, or "Merge". They work without a login, once, for a day, and only while the task waits for exactly that. A call that is too long to be shown whole can only be denied there; click on the notification to see all of it.

**Secrets** are tokens that commands get as environment variables, for one project or all. They are encrypted with `secret.key` in the state folder; back it up separately from `pleico.db`. Their values are hidden in results, logs and messages, unless the agent asks for one with `secret_get`, which needs no approval.

## From elsewhere

Set a password with `pleico passwd`. Then `PLEICO_LISTEN` names the address to listen on: one of this machine's, `0.0.0.0` for every IPv4 one, or `::` for every one, IPv6 and IPv4. `PLEICO_HOST` has the names by which you open the page, such as `pleico.example, box.lan`, or the IP address if you use that; under any other pleico refuses to answer, because a foreign web page could have pointed that name here. `PLEICO_PROXY` is the address of your reverse proxy, so that login tries are counted per visitor. Use TLS: pleico itself speaks plain HTTP.

`pleico token add NAME` makes a token for another agent of yours, which then uses `https://HOST/mcp`. It can do everything the page can, so give it only to an agent you would let use the page: it can change rules and read secrets, and what it writes counts as your words.

At `https://HOST/mcp/code` the agent gets two tools instead of all 139: `code_search` to look up what there is, and `code_run` to run a script that calls it, as often as it needs in one go. `/mcp` has both as well. Before something is removed or allowed, pleico asks you through the agent's program, if that supports it (MCP elicitation).

The command line does what the page does with tasks and projects; `pleico` lists the commands, and `--help` explains each:

```sh
pleico task start "Fix the build" --project web --lock deploy
pleico secret set GITHUB_TOKEN --project web        # typed without echo, or from standard input
pleico cron add nightly.json --project web          # {"expr": "0 3 * * *", "title": "...", "prompt": "..."}
pleico trigger allow ci --project web               # shows what would run, and asks
pleico mcp add docs --url https://example.com/mcp --oauth
pleico project set web merge=approve budget.cost=5
```

## LLM profiles

Under **Settings** you define providers (Anthropic, OpenAI, a Claude subscription, or anything that speaks Chat Completions: DeepSeek, OpenRouter, Ollama, vLLM and so on) and profiles on them: model, effort, context window, prices. A new profile can also bring its own OpenAI-compatible endpoint: choose "Another one" as its provider and enter base URL, key and model. Each chat has a profile, which you can change at any time on its page.

- **Default:** "Set as default" at a provider or profile in the settings, or in a project's settings for that project alone.
- **Thinking** is shown folded above each answer, as far as the provider gives it out, and goes back to the same model as it wants it.
- **Fallback:** when a profile's provider fails or is out of credit, another profile takes over for the rest of the turn. A request the provider rejects as wrong is not sent elsewhere. When a limit on use is reached and there is no fallback, the task waits in the queue until the limit ends and goes on by itself; "Start now" tries at once.
- **Escalation:** a chat moves to a stronger profile for good, when the model asks for it, for a certain one if it likes, or after a number of failed tool calls in a row.
- **Long results** are cut for the model, which reads the rest if it needs it. Each profile can say what is long.
- **Roles:** the approver, compaction and the designer of prompts can have profiles of their own.
- **Kinds of work** give a chat instructions, a profile and a limited set of tools. `explore`, `review`, `code` and `research` are there from the start. The limit is on tools: a kind that has the shell can still change files with it. Which one a task gets that names none is in the settings, by where the task comes from, and in its project.

API keys entered there are stored unencrypted in the state folder, readable only by you. Without one, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or the variable you name is used.

## MCP servers

Add MCP servers on the **MCP** page, for every project or for one: remote ones (Streamable HTTP) with an OAuth sign-in, a bearer token, a header with a secret, or no authentication, and programs on this computer, which run with your permissions. Per server you choose whether tasks see its tools from the start or look for them when needed; by default that depends on whether there are many. Their tools work with every provider and go through the same approval. If one wants a file in base64, a task writes `{{base64:PATH}}`, or `{{text:PATH}}` for a long text, and pleico puts the file's content in when the call goes out (at most 20 MB); a file outside the workspace is approved like reading it. For OAuth servers that can't register clients by themselves, create a client there with the redirect address `http://localhost:7717/oauth/callback` and enter its ID. Tokens entered there are stored unencrypted in the state folder, readable only by you. The old SSE transport is not supported.

## Settings from the environment

| Variable | Meaning |
|---|---|
| `PLEICO_PORT` | Port, default 7717 |
| `PLEICO_DATA` | State folder, default `~/.local/state/pleico`. Everything but memory files and job output is in `pleico.db`, a SQLite database |
| `PLEICO_SOURCE` | The checkout to deploy from; set by itself when started inside one |
| `PLEICO_CLAUDE_BIN` | Path of `claude` if it isn't on `PATH` |
| `PLEICO_LISTEN`, `PLEICO_HOST`, `PLEICO_PROXY` | The IP address to listen on (default `127.0.0.1`), the host names to accept, with commas between them, and the address of a reverse proxy. The first two need a password, unless the address is this machine's own. `PLEICO_LISTEN_ALL=1` is the same as `PLEICO_LISTEN=0.0.0.0` |
| `PLEICO_LOG`, `PLEICO_LOG_JSON=1` | What it says on standard error: `error`, `warn`, `info` (the default) or `debug`, which has every request; and as JSON, one object in a line |
| `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` | Other endpoints |

They can also stand in the file `.env` in the state folder, one `NAME=VALUE` in a line (not `PLEICO_DATA`, of course). What the environment has already goes first. `pleico up` reads it when it starts, and each command by itself. The commands of tasks see these variables too, except those with a provider's key; for other tokens use secrets.

Blood and its TLS are pre-alpha and unaudited. API keys for Anthropic and OpenAI travel over that TLS.

`nix build .#downloads`, on x86-64 Linux, makes `pleico` as single files that run without Nix, with their SHA-256 sums: for Linux on x86-64 (from about 2009) and ARM, static, and for macOS 15 or newer on Apple silicon. Other machines get them from pleico itself, once you have had them built in the settings or with `pleico machine build`. They need `bash`, and for most work `git` and `rg`. Call the file `pleico` where you put it: pleico recognises its own command line by that name when a task tries to use it.

`nix develop` gives you Blood, Clang 19, lld and Node. See [DESIGN.md](DESIGN.md) for how it works, and [AGENTS.md](AGENTS.md) for the checks.
