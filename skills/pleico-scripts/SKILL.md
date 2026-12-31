---
name: pleico-scripts
description: Code mode - writing one script that makes many tool calls with code_run, such as going through every issue, feeding one command's output into another after sorting it out, or getting a few numbers out of a long result; how to look tools up with code_search, what each call gives, approval, limits and mistakes.
---

# Scripts that call tools

`code_run` runs JavaScript or TypeScript that calls your tools. What the calls bring stays in the script; you see what it returns.

**Use it** for the same call on many things, for calls whose results go into others, and for results of which you need little. **Don't** for one or two calls, or when you have to look at each result to know what to do next.

```ts
const { output } = await shell({ script: "git ls-files '*.ts'" });
const files = output.trim().split("\n");
const sizes = await Promise.all(files.map(async (path) => [path, (await read_file({ path })).split("\n").length]));
return sizes.filter(([, n]) => n > 500).sort((a, b) => b[1] - a[1]);
```

## Look the tools up

`code_search` runs code that sees all tools and can't call any:

```ts
return api.types(/issue/i)                       // TypeScript declarations of what fits
return api.types("github.create_issue", "shell") // by name, by server, or several
return api.tools.filter(t => t.server === "github" && t.reads).map(t => t.call)
return api.servers
```

`api.tools` has `name`, `call` (how a script writes it), `server`, `description`, `reads`, and `input` and `output` as JSON schemas.

## Calls

- Each tool takes **one object**: `await todo({ … })`. One of an MCP server is behind the server's name, `github.create_issue({ … })`; odd characters become `_`. `tools["whole__name"]` works too.
- `shell` gives `{code, output}`, whatever the exit status. `code` is null if it was cut off or goes on in the background.
- `read_file` gives the text without line numbers. pleico's other tools give the text that you would see.
- MCP tools give their data: an object or a list if the server sends one, else text.
- **A call that fails or isn't allowed throws**, with the reason as `message` and the tool as `tool`. Without `try`, that ends the script.
- `file("a.png")` as an argument sends a file's content to an MCP tool in base64, and `file("a.png", "image/png")` as a data URL, and `file("a.md", "text")` as plain text. The texts `{{base64:…}}` and `{{text:…}}` aren't taken in scripts, because they could come from somewhere else.
- **Long data for a command** goes into a file with `write_file` first. A call of more than 20 kB can't be reviewed, so the user would be asked.

## Approval

The script needs none, because each of its calls is judged like any other: by the rules, the reviewer or the user. Say in `why` what they are for. The script waits meanwhile. Calls that you make together (`Promise.all`) are reviewed together, with a verdict for each, and the user gets one question about them, so don't make them one after the other without need.

## Limits

200 calls, a minute of computing, 64 MB, 5 MB from one call, 1 MB returned. Waiting for calls doesn't count. There is no `fetch`, `import`, `require` or `setTimeout`; use the tools. Nothing stays from one script to the next, so keep what you need in a file or a note.

## When it stops

If pleico or the computer stops in the middle, the script doesn't go on, and you get a list of the calls that it made. Look at what is done before you write another one for the rest.
