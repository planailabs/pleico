---
name: pleico-mcp
description: Connecting MCP servers to pleico - OAuth, bearer tokens, how their tools are named and approved, and what isn't supported.
---

# MCP servers

The user connects remote servers (Streamable HTTP) under MCP servers on the page, with an OAuth sign-in, a bearer token, or no authentication. Local (stdio) servers and the old SSE transport are not supported.

- A server's tools are called `server__tool` and are there for every chat and every model, unless the chat's kind of work leaves them out.
- Every call is approved like any other that changes something. Whether a server calls its tool read-only makes no difference. A project's rule can allow them: tool `github__*`, or the server's URL as the target.
- They act on outside services in the user's name.
- Adding, refreshing or removing a server changes the tools of all chats. Their next request then sends the history as text once.

If an OAuth server can't register clients by itself, the user creates a client there with the redirect address `http://localhost:7717/oauth/callback` (the page's own address) and enters its ID.

pleico's Node service keeps the credentials and makes the calls. Tasks never see them. If it isn't running, these tools and Claude subscriptions fail; `pleico up` starts it.
