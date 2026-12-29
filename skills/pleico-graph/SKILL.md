---
name: pleico-graph
description: The map of a project's system - a graph of entries (services, modules, data stores, functions and so on) with types, fields and edges. How to read it, how to write it well, its types, diagrams for Mermaid, and the task that maps. Load it before you write to the map.
---

# The map of a system

Each project can have a map: a graph that says what its system is made of, how the parts are connected, and which files show it. All tasks of the project read and write the same one, and so do the user and their agents outside.

- **Entries** have a lasting `key` (`api.auth`), a type, a title, a description in markdown, fields that depend on the type, and `sources`: files with lines. `parent` is the key of what an entry is in; that is the hierarchy.
- **Edges** lead from one entry to another and have a type, maybe a label and fields. There is one of each type between the same two, in each direction.
- It says what was true when it was written, and when and by whom that was. Nothing marks it as outdated: compare with the code before you rely on a detail.

## Reading

`graph_read`, from the outside to the inside. It stays short, whatever the size of the map:

| You want | Arguments |
|---|---|
| an overview | none; `depth` for more levels |
| to find something | `search` with words that all have to be there, `type`, and `node` to look only below an entry |
| all about one entry | `node`; `around` 2 or more also lists what is that many edges away |
| a diagram | `as`: `mermaid`, for all or for `node`, with `depth`, `around`, and `edges` for only some types |

In a diagram, what is deeper than `depth` is drawn as what it is in, and its edges with it.

## Writing

`graph_write` takes `nodes`, `edges` and `remove`, up to 500 at once, all or nothing. If something is wrong, the answer names every item that is, and nothing was written.

```json
{"nodes": [{"key": "api", "type": "service", "title": "API", "description": "Answers the web page and the app.", "fields": {"port": 8080}, "sources": ["src/api/main.go:1-60"]},
           {"key": "api.auth", "type": "module", "title": "Login", "parent": "api"}],
 "edges": [{"from": "api.auth", "type": "reads", "to": "db.users", "label": "password hashes"}],
 "remove": ["api.legacy", {"key": "old", "all": true}, {"from": "api", "type": "calls", "to": "mail"}]}
```

- **Look first.** `search` for what you want to add. Change what is there instead of adding it twice, and keep its key.
- **Name only what you change.** The rest stays, also what somebody else is writing at the same moment. A field with `null` goes away; `parent` with `""` moves an entry to the top.
- **Order doesn't matter** within one write: a parent and the ends of an edge may come later in it.
- **Removing** an entry that has others in it, or edges, needs those removed too, or `"all": true`.
- **Keys** follow the hierarchy as it is when you add them: `api`, `api.auth`, `api.auth.login`. They have lowercase letters, digits, dots, `-` and `_`.
- **A description** says what an entry is for and what isn't plain from its name: why it is there, what it must not do, what surprises. Not a list of what is in it; that is in the graph.
- **Sources** are what proves it. Give the lines where a reader should begin. An edge is only for what you have seen in the code.
- **Leave out** what is plain or only helps another. A map with everything in it is as hard to read as the code.
- **Never guess.** No secrets either: everybody who reads the map would see them.

If your own work changes what the map says, correct it in the same go. Every write is kept, and the user can take it back.

## Types

`graph_types` lists them with their fields. From the start there are, for entries: system, service, module, data-store, interface, external-service, person, class, function, table, route; for edges: uses, calls, reads, writes, offers. Each write is checked against them: unknown types and fields, values of the wrong kind, fields that are needed, and edges between types that don't go together.

A project can have others. `graph_types` with `nodes` or `edges` changes what you name, and `null` takes something away:

```json
{"nodes": {"topic": {"about": "A topic of the message queue", "shape": "pill", "fields": {"retention": {"kind": "text"}}},
           "service": {"fields": {"owner": {"kind": "choice", "options": ["web", "ops"], "about": "Who looks after it"}}}},
 "edges": {"publishes": {"about": "Sends messages to it", "from": ["service", "module"], "to": ["topic"]}}}
```

Add a type when several entries need it and none fits, not for a single one. A change that entries no longer fit is refused; so give every entry a new field first, and make it `needed` then.

## Mapping a system

The user starts it with **Map the system** or **Update this part** under Map in the project, or with `pleico graph map PROJECT [--part KEY] ["what to look at"]`. A task can start a subtask with the kind `map`. Such a task only reads files and writes the map, also on another machine if the task works there, and its subtasks are of that kind as well. Nothing starts by itself.

A kind of work called `map` in the settings adds your instructions to it, and can have a profile or tools of its own.

## Elsewhere

- **Another project's map:** `project` in any of the three tools. The approver or the user is asked, as for its conversations.
- **On the page:** Map in the project, with a list, a picture, editing, the types, and the history with a way back.
- **Over /mcp:** `graph_read`, `graph_write` and `graph_types` with `project`, and `graph_history`, `graph_undo`, `graph_export`, `graph_import`, `graph_map`.
- **On the command line:** `pleico graph show`, `search`, `mermaid`, `map`, `types`, `history`, `undo`, `export` and `import`.
