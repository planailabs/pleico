---
name: pleico-mcp
description: Connecting MCP servers to pleico - remote ones and local programs, for all projects or one, how their tools are named and approved, and what isn't supported.
---

# MCP servers

The user connects servers on the MCP page, for every project or for one: remote ones (Streamable HTTP) with an OAuth sign-in, a bearer token, a header whose value comes from a secret, or no authentication; and programs on this computer (stdio), which run with the user's permissions. The old SSE transport is not supported.

- A server's tools are called `server__tool` and are there for every chat (or every chat of its project) and every model, unless the chat's kind of work leaves them out.
- Every call is approved like any other that changes something. Whether a server calls its tool read-only makes no difference for that; but such calls run at the same time if a reply has several (refresh a server that was added before this was so). A project's rule can allow them: tool `github__*`, or the server's URL as the target.
- "Allow for this session" on a question lets this one task use the tool from then on, with any input, without the user or the approver being asked. A subtask or a clone asks anew. It is only there for tools whose server marks them as not destructive (`destructiveHint: false`) or read-only; a tool that says nothing counts as destructive, as MCP has it. Refresh a server that was added before this was so. A rule that denies, a file that may not be sent freely and what only a person may allow still count.
- A server with many tools, or one the user chose, isn't in the list of tools. The context names it; `mcp_find` looks for its tools by words, and `mcp_use` calls one. Approval is the same.
- The user can change a server (Edit, or `pleico mcp add --replace`). What pleico only keeps, such as a token, isn't shown and stays; another address or program doesn't get it, nor the sign-in, and it has to be entered again.
- They act on outside services in the user's name.
- A script can call them as `server.tool({…})`, many at once (`pleico-scripts`).
- A tool that wants a file in base64 gets `{{base64:PATH}}` as the value, one that wants a long text `{{text:PATH}}`, and pleico puts the content in (`pleico-sending-files`).
- Adding, refreshing or removing a server changes the tools of all chats. Their next request then sends the history as text once.

If an OAuth server can't register clients by itself, the user creates a client there with the redirect address `http://localhost:7717/oauth/callback` (the page's own address) and enters its ID.

pleico's Node service keeps the credentials and makes the calls. Tasks never see them. If it isn't running, these tools and Claude subscriptions fail; `pleico up` starts it.
