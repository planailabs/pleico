---
name: pleico-memory
description: pleico's memory - global and per project, its index, which tools read and write it, and what belongs in it.
---

# Memory

Markdown files that outlive a chat. There is a **global** memory for every chat and one for each **project**. A chat sees the index of both; it reads the files when their line in the index fits.

- `topics/NAME.md`: something worth knowing, such as `topics/build.md`.
- `folders/NAME.md`: about a part of the project.
- `tasks/ID.md`: written by pleico when a task of a project is compacted.
- `INDEX.md`: one line for each file. pleico writes it; the text comes from `about`.

Tools: `memory_read` (without a file: the index), `memory_search` (a regular expression, in any case, over both or the one that `scope` names; never over another project's), `memory_write`, `memory_edit` (replace, insert, append or delete, as `edit_file`), `memory_remove`. `scope` is `global` or `project`. The user reads and edits it under Projects, Knowledge.

## What belongs in it

Decisions and their reasons, conventions, how to build and test, what the user prefers. Not what the code or its history says already, and never secrets. Look at the index first and extend a file that fits rather than adding another. Correct what turned out wrong.

For things only this task needs, use `note_set`.
