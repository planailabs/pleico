---
name: pleico-state-machines
description: Write a state machine - a JavaScript function that decides before every request to the model how a task goes on, with which instructions, context, tools and model. Use when a kind of work should follow a fixed course, such as fix, review, repeat.
---

# State machines

A kind of work can go by a **state machine**: one function of yours. pleico calls it before every request to the model. It sees the whole conversation and says which state comes next. Without one, the model works until it says that it is done.

```js
export default function next({ state, context }) {
  switch (state.name) {
    case "start":
      return { name: "fix", system: "You fix the problem completely, with a test." };
    case "fix":
      if (!context.last.finished) return state; // still working
      return { name: "review", context: "critic", system: "You look for what is wrong. Say LGTM if nothing is.", tools: ["read_*", "search", "shell"], input: context.last.text };
    case "review":
      if (!context.last.finished) return state;
      if (context.last.text.includes("LGTM")) return { done: true };
      state.json.rounds = (state.json.rounds ?? 0) + 1;
      if (state.json.rounds > 5) return { failed: "The reviewer still isn't content after five rounds." };
      return { name: "fix", context: "main", input: context.last.text };
  }
}
```

**Return `state` to go on as it is.** Anything else that you return is a new state, even if only its input differs.

## What the function gets

| | |
|---|---|
| `state` | The state it is in, as you returned it. A task begins with `{ name: "start", context: "main" }` |
| `state.json` | Storage for the whole task. Change it in place. It begins with what the task was started with (`state_json`) |
| `context` | The context it is in |
| `contexts` | All of them by name, such as `contexts.critic` |
| `results` | What the calls made by this state gave: `[{ tool, ok, text }]` |
| `task` | `id`, `title`, `project`, `kind`, `workspace`, `branch`, `parent`, `origin` |

Of a context:

| | |
|---|---|
| `last` | The last answer *since this state began*: `text`, `calls`, `json` (the last JSON in it), and `finished`: the model has answered and wants no tool |
| `messages` | What was said to the model since this state began: `[{ text, from }]`. `from` is empty for the user's own words |
| `failures` | How many tool calls failed in a row |
| `tokens` | How large it is |
| `events` | Everything in it, also what was compacted: `kind` (user, assistant, tool_result, compact, notice, error, action, state), `text`, `name`, `calls`, `error`, `tokens`, `cost`, `at` |
| `json` | Storage of this context. Change it in place |
| `memory` | The task's working memory, which the model uses with `note_get` and `note_set`: names with texts. Change it in place |

## What it returns

| | |
|---|---|
| `name` | The state's name. Needed |
| `context` | The context to go on in; a new name begins a new one. Left out: the same |
| `input` | What the model is told. It hears it as a message from the state machine, never as the user's |
| `system` | Instructions in the system prompt, after pleico's own |
| `base: false` | Leaves pleico's own instructions out |
| `tools` | What the model may use, with `*` for anything: `["read_*", "shell"]` |
| `profile` | The model profile |
| `history` | `"clear"`: the context begins anew. `"summary"`: it is compacted first. `{ fork: "main" }`: it begins as a copy of another |
| `run`, `spawn`, `ask`, `calls` | Things to do now, before the model has its turn: a command, a subtask, a question to the user, or any tool as `{ tool, input }`. One, or a list |
| `done: true` | The task is done, with a `report` if you like |
| `failed: "why"` | It has failed |

What a state leaves out of `system`, `base`, `tools` and `profile` stays as it was **in that context**. `tools: ["*"]` and `system: ""` take it back.

## How it goes on

- **When the model has finished and you return `state`,** the turn ends and the task is done, until somebody writes. Then the function is called again, with the message in `context.messages`.
- **Calls that a state makes** are approved like the model's. The model doesn't see them: look at `results` in the next call, and pass on what it should know.
- **It can only take away.** A state can't allow a tool that the kind of work doesn't have, or a call that a rule denies.
- **A context keeps its cache** while its `system` and the tools offered in it stay the same. Change context instead of changing `system` back and forth. Taking tools away costs nothing: they stay in the request, and are refused.
- **`fetch(url, options)`** asks the internet, not this machine or the local network. Await it in an `async` function. The answer has `ok`, `status`, `headers`, `text()` and `json()`. The function is called often, so keep what you got in `state.json`.
- **It has 10 seconds** of its own time for a call; waiting for `fetch` counts apart, up to 60 seconds in all and 30 for each request.
- **There is nothing else:** no imports, files, programs or environment. Variables don't last from one call to the next; `state.json` does. It may be called twice at the same place after a crash.
- **`console.log`** shows up in the conversation on the page.
- After 50 states without a request to the model, the task fails.

## With JSON and requests

```js
export default async function next({ state, context, results }) {
  if (state.name === "start") {
    if (!state.json.issue) {
      const r = await fetch(`https://api.github.com/repos/${state.json.repo}/issues/${state.json.number}`);
      if (!r.ok) return { failed: `GitHub answered ${r.status}` };
      state.json.issue = (await r.json()).title;
    }
    return { name: "work", input: `Solve this issue, and answer with {"summary": "..."} as JSON: ${state.json.issue}` };
  }
  if (state.name === "work") {
    if (context.failures >= 3) return { ...state, name: "rethink", input: "Three calls in a row failed. Say what you assumed, and try something else." };
    return context.last.finished ? { name: "test", run: "make test" } : state;
  }
  if (state.name === "rethink") return context.last.finished ? { name: "test", run: "make test" } : state;
  if (state.name === "test") return results[0].ok ? { done: true, report: "The tests pass." } : { name: "work", input: `The tests fail:\n${results[0].text}` };
}
```

Start such a task with `state_json`: `{"repo": "owner/name", "number": 12}`. `task_spawn`, `cron_add` and `trigger_add` have it as well, and an event of a trigger may bring its own, which replaces the trigger's. That one comes from outside: check what you build from it.

## Adding one

1. Write it, and try it on a conversation: `state_machine_try` shows the states that it would have gone through. Nothing is done, and there is no `fetch`.
2. `state_machine_save` keeps it. **The user has to allow the script** in the inbox. Until then the one that was allowed before goes on.
3. The user chooses it for a kind of work, in the settings under "Kinds of work". Tasks of this kind go by it, also subtasks and those of cron entries and triggers.

## On the page

**State machines** lists them, with the kinds of work that go by each. There the user writes and changes them; saving allows the script. "Try it" runs the script as it is in the field, saved or not, on the conversation of a task, and shows each step: from which state to which, in which context, what the model would have been told, the calls, mistakes and the log.

A script that a task wrote waits in the inbox, shown as a change of the one that is allowed. The user allows exactly that, or keeps the one before.

A new task of a kind with a state machine has a field for its `state.json`, and so have cron entries and triggers. The task's page shows each state with what the model is told, the calls it makes and what it stores. With more than one context there is a choice above the conversation: all in the order it happened, or one by itself.

A task keeps the script that it began with. On the command line: `pleico state-machine list, show, save, allow, try, remove`, and `pleico task start --state-json`.
