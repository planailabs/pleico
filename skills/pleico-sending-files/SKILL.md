---
name: pleico-sending-files
description: Sending a file to a tool of an MCP server, such as uploading an image, a PDF or an attachment, or a long text, without encoding or repeating it yourself - the placeholder, what is checked, limits, and what to do when it fails.
---

# Sending files to MCP tools

Many MCP servers take a file as a base64 string in an argument. Never encode one yourself and write the string out: that is slow, costs a lot, and one wrong character breaks the file. Say where the file is, and pleico puts its content in when the call goes out:

```json
{"name": "logo.png", "content": "{{base64:build/logo.png}}"}
{"image_url": "data:image/png;base64,{{base64:build/logo.png}}"}
{"title": "Report", "body": "{{text:docs/report.md}}"}
```

- **The path** is absolute, or relative to the workspace. For a task on another machine it is a path there.
- **The placeholder is the whole value** of an argument, at any depth, or the end of a data URL. In the middle of other text it stays as it is, so quoting a page or an issue never sends a file. No spaces around it.
- **It works with every tool of an MCP server,** also through `mcp_use`. pleico's own tools don't take it; in a command, write `"$(base64 -w0 FILE)"`, or let `curl` read the file.
- **`{{base64:PATH}}` or `{{text:PATH}}`:** read the tool's input first. Some take base64, some plain text, a URL or an upload of their own. `{{text:PATH}}` is always the whole value, and the file has to be UTF-8. For a short text, give the text.
- **Several files** may go in one call, at most 20 MB together. Many servers take less.

## What is checked

The call is judged as always, and each file as if you read it:

- A rule that denies `read_file` for the path denies the call.
- A rule that allows the tool covers only files that may be read without asking: those in the workspace, the task's scratch folder and skills. For any other, the reviewer or the user decides, and they see where it really is.
- pleico's state folder always needs the user.
- A file with the value of one of the user's secrets in it isn't sent.

The log, the page and the reviewer show the placeholder, not the content.

## When it fails

| It says | Do this |
|---|---|
| there is no file | Check the path; relative ones begin at the workspace |
| is not a file | It is a folder: pack it first, with `tar` or `zip` |
| one call can send 20000000 | Make the file smaller, or use an upload by URL if the server has one |
| has the value of one of the user's secrets | Leave the secret out of the file, or ask the user |
| changed while it was read | Something still writes to it; wait for that, then call again |
| is not a text in UTF-8 | Use `{{base64:PATH}}` if the tool takes that, or convert the file |
| the server got the text `{{base64:…}}` or `{{text:…}}` | There was something else in the value; make it the whole value |
