---
name: pleico-models
description: LLM providers, profiles, kinds of work, fallback, escalation, roles, keys and costs in pleico.
---

# Models

The user sets these up under Settings.

**Provider:** where a model is reached. It speaks one of four protocols: `anthropic` (Messages API), `openai` (Responses API), `chat` (Chat Completions, for nearly everyone else: DeepSeek, OpenRouter, Ollama, vLLM), or `claude` (the user's subscription, through the Node service). Its key is stored in pleico or comes from an environment variable. Tools and tasks never see it.

**Profile:** a model at a provider, with effort, context window, longest reply and prices. For any OpenAI-compatible endpoint that isn't a provider yet, choose "Another one, OpenAI-compatible…" as the provider in the profile's form and give its base URL, key and model there; the provider is made along with it, named after the host. A chat uses its own choice, else its kind's, its project's, or the default. The user can change it at any time on the task's page. "Set as default" at a provider or profile in the settings chooses what is used without a choice; a project can have its own.

A profile's other settings are a JSON object that goes into each request as it is, for what a provider has beyond that, such as `{"temperature": 0.2}`. Claude models refuse `temperature`, `top_p` and `top_k`, and the subscription takes no other settings.

- **Fallback:** if the provider fails or is out of credit, another profile takes over for the rest of the turn. A request that the provider calls wrong is not sent elsewhere. When a limit on use is reached and there is no fallback, the task waits in the queue until the limit ends and goes on by itself; "Start now" tries at once.
- **Escalation:** a stuck chat moves to a stronger profile for good, after a number of failed calls in a row or when the model calls `escalate`, with `profile` for a certain one.
- **Longest result shown whole:** longer results of tools are cut in the middle, and `read_result` has all of them. 0: 30000 bytes.

**Kinds of work** give a chat instructions, a profile and a limited set of tools. `explore`, `review`, `code` and `research` are there from the start, and so is `map`, which isn't in the settings (`pleico-graph`). The limit is on tools: a kind that has the shell can still change files with it. A kind can also go by a state machine, a function that decides before every request how its tasks go on (`pleico-state-machines`). A task that names no kind gets the usual one: by where it comes from (a subtask, a cron entry, a trigger, an outside agent), else its project's, else the one in the settings. `-` stands for none. A task that starts others sees them with `kind_list`, and the profiles with `profile_list`.

**Roles:** the reviewer of calls and compaction can have profiles of their own.

**Costs** are computed from the profile's prices, with cached input at its own price. A profile without prices costs nothing on paper, so budgets in dollars don't stop it; use tokens or minutes.
