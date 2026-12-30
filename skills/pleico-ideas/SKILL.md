---
name: pleico-ideas
description: Ideas and components in pleico - saying what one has in mind, how an agent writes it down and makes pieces of work of it, and starting work on them.
---

# Ideas and components

You say what you have in mind; an agent, the **collector**, does the rest in the background.

- An **idea** is what you want and why, as a title and a text in markdown.
- A **component** is a piece of work that came out of ideas and can be done by itself. It has a title, a description, a priority (High, Medium, Low), whether it is done, the components it needs first, its ideas, the repositories it touches, and anything else as names with texts.

A component isn't a task. A task is an agent's run, which you start on a component, and there may be several.

**The recorder** (in the navigation, or `#/recorder` as a bookmark on a phone) has only a large microphone. The browser asks for the microphone when the page opens; it is grey until that is allowed, and pressing it asks again. Press it, speak, and press it again: once the text is there, it is sent to the collector by itself, without a chance to correct it. The text and the length of the audio stay until the next recording. If something fails, "Try again" goes on with the same words. Leaving the page while it records forgets the recording. A ring moves around it only while it records, and a spinner shows while text is on its way. "Type instead" swaps the microphone for a text field with a button to send it; what is typed stays when one changes over and back, and spoken words that couldn't be sent move into it. Speaking needs speech to text (`pleico-speech`), and the browser gives the microphone only on https or localhost.

**The page Ideas** shows what is being worked on right now, the components with what they need, and the ideas. There you start work on a component, split, edit and finish it.

## What the collector does

1. It looks whether something like it is there already, and adds to that instead of writing it down twice. Two ideas that turn out to be one are merged.
2. It clears up what doesn't fit together, with older ideas as well. What you say now usually counts more.
3. It asks you only if the answer changes what will be built, three times at most. **Questions wait in the inbox**, and you are notified. What it assumes otherwise, it writes into the idea.
4. It makes components, or changes those there are, says what they need first, and splits what is too large.

It can read, but not change files or run commands. It never says that a component is done: that is for you. What an idea said before a change is kept.

## Repositories

By a short name, each with a project of pleico's, a git address, or both, and a note on what has to change there. An agent can start in a project. For a repository that pleico doesn't know, add it as a project first.

## Starting work

Starting a component makes a task with its description, its ideas and what it needs. Choose a kind of work, such as `planner` for something large, and the project if it touches several. If it needs components that aren't done, you have to say that you want to start anyway. When the task has ended, look at the result and mark the component as done.

## On the command line

```sh
pleico idea add "The shop should have a dark mode"    # or - to read it from standard input
pleico idea list | show N | remove N
pleico component list | show N | done N | start N [--project P] [--kind planner] | split N | remove N
```

Over `/mcp`: `idea_list`, `idea_collect`, `idea_save`, `idea_remove`, `component_save`, `component_start`, `component_split`, `component_remove`.
