---
name: pleico-deploy
description: How pleico develops and deploys itself - its checkout, the build, the smoke test, restart and rollback, and how to read its source without a checkout.
---

# pleico works on itself

If pleico was started in its own checkout (or `PLEICO_SOURCE` names one), tasks can change it there. The system prompt says where it is. Read its `AGENTS.md` first: it has the design and the checks. The code is written in Blood, a young language, so look things up (`blood guide language`, `blood guide traps`) rather than guess.

1. Make the change, in a worktree if it is of any size, with its tests. `test/run.sh` runs them all inside `nix develop`.
2. Commit it, and merge it back. New files have to be in git, or the build doesn't see them.
3. Call `deploy`. It refuses a checkout with uncommitted changes.

`deploy` builds the commit with Nix, which runs the tests; tries the result on a spare port; and switches to it. If a step fails, nothing changes. The server then restarts into the new release. Turns that are running go on, with the old program, until they end, and jobs aren't touched. If the new release doesn't come up healthy, `pleico up` goes back to the one before. If it changes the structure of the database, that is copied first, and without room for the copy the release doesn't start.

Deploying needs `pleico up`; a server started with `pleico serve` alone doesn't restart.

## On a server with NixOS

`nixosModules.default` of pleico's flake makes pleico a service. The steps, for the user or for a task that the user has asked to do it:

1. **A machine.** For an Incus container: `incus launch images:nixos/unstable REMOTE:NAME -c security.nesting=true`.
2. **Its configuration.** Add the module and `services.pleico` as the README shows. `address = "::"` listens on every address, IPv6 and IPv4; `openFirewall` opens the port; `hostNames` has the names it is opened by; `path` what else tasks need, such as compilers.
3. **Switch:** `nixos-rebuild switch --flake .#NAME --target-host root@ADDRESS`, or in a container `nixos-rebuild switch` with the flake copied there. The same updates it later.
4. **Password:** `pleico passwd` there, as root. Until there is one, a pleico that others could reach doesn't start; then it starts within seconds.
5. **Keys** go into the settings on the page, or into `/var/lib/pleico/.local/state/pleico/.env`, which has to belong to the user `pleico` and be readable by nobody else. Never put one into the configuration: the Nix store is readable for everybody.
6. **Check:** `systemctl status pleico`, `pleico status`, and `curl http://ADDRESS:PORT/healthz`, which says ok under a name or address that pleico knows.
7. **Projects** are folders there, for example under `/var/lib/pleico/projects`, cloned as the user `pleico`.

In front of a public name put a reverse proxy with TLS on the same machine, leave `address` as it is, and set `hostNames` and `proxy = "127.0.0.1"`.

To go back to an earlier state of the database after an upgrade, see "Going back" in the README; `pleico status` lists the copies.

## Without a checkout

`source_list` and `source_read` show the source that the running version was built from, for questions about how pleico does something. Nothing can be changed there.
