---
name: pleico-skills
description: Skills, rules, prompt templates and plugins in pleico - where they are found, their file formats, and how to write one.
---

# Skills

A skill is a folder with a `SKILL.md`: front matter with `name` and `description`, then instructions, and any files they refer to. Chats see names and descriptions, and load one with `load_skill` when it fits; that names the other files in its folder, scripts included. Without a description, its first line that isn't a heading stands in.

Found in this order, the first winning on a name:

1. pleico's own documentation (`pleico`, `pleico-*`); these names are taken.
2. `.agents/skills`, `.agent/skills`, `.claude/skills` and `.codex/skills`, in the workspace and then in the project's folder.
3. `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills` (or `$CODEX_HOME/skills`), and `skills` in the state folder.
4. Plugins.

A task on another machine finds 2 and 3 on that machine, and after them those of 3 and 4 on the server. Rules and `AGENTS.md` go the same way.

A good one has a description that says when to use it, steps that can be followed, and a way to check the result.

# Rules

Standing instructions, in `.agents/rules/*.md` (or `.mdc`, and in subfolders) of the workspace, the project or the home folder, `rules` in the state folder, and plugins. The front matter says when one applies:

- none, or `alwaysApply: true`: always;
- `globs` (or `paths`): once a file tool touched a file that fits;
- only a `description`: it is listed, to be read when it fits.

`AGENTS.md` files work the same way: the home folder's, the workspace's, and those of subfolders once something in them was touched. The nearer one wins. A worktree without one, as when git doesn't track it, gets that of the project's folder.

A rule says how things are done here; a skill says how to do one job.

# Prompt templates

Prompts to start tasks from: `.agents/templates/NAME.md` in a project or the home folder, `templates` in the state folder, in plugins, or kept by pleico (in the settings, or under Templates in the project), for one project or all.

```markdown
---
description: Fix a failing CI job
title: "Fix CI: {{job}}"
budget: { cost: 2, minutes: 60 }
fields:
  - name: job
    label: Job name
    required: true
  - name: branch
    type: select
    options: [main, staging]
    default: main
---
The CI job {{job}} fails on {{branch}}. Find out why and fix it.
```

- The front matter may have `description`, `title`, `skills`, `locks`, `on_busy`, `budget` (`tokens`, `cost`, `minutes`), `profile`, `kind`, `project` (the only one it is for), `worktree` (a persistent one) and `fields`. Nothing else: a template with an unknown key is broken.
- A field has `name`, `label`, `type` (`text`, `multiline`, `select` with `options`, `checkbox`, which gives yes or no), `default` and `required`.
- With fields it is a form. Without, its body is a prompt the user can edit before starting.
- What is asked for when starting wins over the template.
- Broken ones are listed with the reason, and never used.

Tasks see them with `template_list` and start one with `task_spawn` (`template`, `values`).

# Plugins

Git repositories whose skills (`skills/`, `skill/`, `.agents/skills/` and so on, folders with a `SKILL.md` at the top, and what `.claude-plugin/plugin.json` names), rules (`rules/`, `.agents/rules/`) and templates (`templates/`, `.agents/templates/`) every task gets, after all others. Only the user adds, updates and removes them, in the settings or with `pleico plugin`. Single rules can be switched off, which updates keep (`pleico plugin rules-off ID [RULE…]`).

One may be a marketplace (`.claude-plugin/marketplace.json` or `.agents/plugins/marketplace.json`): the plugins it has in folders of its own are used as its parts. Those that come from elsewhere are listed with the URL to add.

An update fetches the branch or tag again and replaces the folder; changes made in it are lost. The settings and the command say from which commit to which it went, or that there was nothing new. Hooks, commands, agents and MCP servers of a Claude Code plugin are not used.
