---
name: pleico-critics
description: Have another LLM look for what is wrong with your work - when a critic is worth it, when several are, which model profiles to use, and how to deal with findings. Use before you end work that matters, or when you are unsure of a plan.
---

# Critics

A critic is an agent on another model profile. It sees what the user asked for and what came out, not your reasons, and looks for what is wrong. A model tends to miss its own mistakes; another one makes different ones.

## When it is worth it

Ask one with `critic_ask` when a mistake would be expensive or hard to notice:

- a change to security, money, data that can be lost, concurrency, migrations, or an interface that others use;
- a plan or design that much work will be built on, before the work;
- when you are not sure, or had to assume something important;
- when the user asks for it.

Not for small, obvious or easily undone things, and not in place of running the tests: do that first, or the critic spends its time on what a test would have said.

**Several** at once (`profiles`, four at most) for what really matters. They don't know of each other. What two of them name independently is probably so. One is normally enough.

## How to ask

- Your change in this folder: `critic_ask {}`. Commit or finish it first.
- A text: `critic_ask {"text": "…"}` with the whole plan, answer or document. Without your reasons for it: they would only talk the critic into your view.
- `look` says what matters most: correctness, security, design, tests or wording.
- `profile_list` shows the profiles there are, and which are meant for critics.
- Without `profiles`, pleico takes the task's review profile, else the first critic of the settings that is another model than yours.

## What to do with findings

1. Look at each yourself. Critics are wrong as well, mostly because they lack context.
2. Fix what is so. Reject what isn't, with a reason that would convince somebody who reads both.
3. Answer every finding with `critic_answer`: `fixed` and what you did, or `rejected` and why. You can't end quietly without: you are reminded, and what stays open or was rejected although serious is in your report to the user.
4. After larger fixes, ask once more. Not a third time: if you and the critic still disagree, tell the user what about.

## For the user

- **Settings, Models:** the profiles for critics, first choice first.
- **A new task** can have a **review profile**: its critics and its merge review use that model. Also `pleico task start --review-profile NAME`.
- **Ask a critic** on a task's page makes the task have its work looked at.
- In a **state machine** a state can return `critic: true`, or `critic: { look: "security" }`; `results` has the findings in the next call. `task.review_profile` is the model chosen for the task, for a state of its own that reviews: `profile: task.review_profile || undefined`.
