# pleico

A coding agent for one user, written in [Blood](https://github.com/anomalyco/blood) (pre-alpha; pinned in `nix/blood.nix` and `package.blood`), with a web page and a small Node service for Claude subscriptions.

Work inside `nix develop`. Learn the language with `blood guide`, `blood guide language` and `blood guide traps`; look up signatures with `blood map --sig 'std.sys.*'`.

## Checks

```sh
test/run.sh          # all of these at once, in about a minute
blood check && blood test
blood build pleico.main -o /tmp/pleico && PLEICO_BIN=/tmp/pleico node --test test/*.test.mjs   # needs `npm ci --omit=optional` in claude-service
(cd claude-service && node --test)
nix build          # all of the above but the browser tests, in the sandbox; this is what a deploy runs
nix flake check    # the browser tests and the files for other machines as well; run it before you deploy a change to web/
nix build .#downloads   # only those files; run it after a change to nix/static.nix, Blood or vendor/
```

`test/*browser.test.mjs` drive the page in Chromium through `test/cdp.mjs`. They take `PLEICO_CHROMIUM` or a browser on `PATH`, and are skipped without one.

`nix build` only sees files that git tracks.

## Design

[DESIGN.md](DESIGN.md) says how the parts work together and why. Read what it says about the part you work on before you change it.

**Keep it up to date:** a change to how something works, to what is guaranteed, or to a reason given there changes DESIGN.md in the same commit. Write what is, not what was. Do the same for the user's side, `README.md` and `skills/pleico*`.

What is easiest to break:

- What something is doing (a task, run, trigger, sync, service or job) changes only through its state machine; DESIGN.md lists them. A new case gets a move there, and a row in its test.
- Requests to a model only grow at the end.
- Text that isn't the user's never gets an empty sender.
- Command output goes through `mask` before a model, the log or the page gets it.
- A committed migration never changes, and leaves the release before it working. A new one gets a higher number than all that were ever committed, also when a branch is merged: somebody may have run any commit.
- Nothing slow in the server's tick or a route.
- Live output leaves the server only through `piece_of` in `src/live.blood`, or a secret split between two pieces gets out.
- Read a call's arguments with the function its tool uses (`path_of`, `history_scope`), so that what is judged is what runs.
- Text on the page is `textContent`, or goes through `markdown()`. Nothing else makes HTML of it.
- A map's picture goes through `drawing()` in `web/graph.js`, and every name in a diagram through `mermaid_text`.
- A new field in a trigger's definition is left out while empty (`omit_empty`), or every allowed trigger waits for approval again.
- A new command goes into `CLI_VERBS`, so that a task can't run it unasked.
- A new route needs a tool in `src/access_api.blood`; a test says so.

[docs/ROADMAP.md](docs/ROADMAP.md) lists what came from reagent, and what was left out. `ponytail:` comments mark deliberate shortcuts and when to replace them.
