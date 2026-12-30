# Development sessions (`mc-test dev`)

`mc-test run` boots a server for every check and throws it away. `mc-test dev` keeps one server running, and one
rendered client if the target has one, so an edit costs a restart of the side that changed. Use it while you work.
Before calling a change finished, run `mc-test run`: it still starts from nothing.

## Use it

Give the target a `dev:` block in `mc-test.yml`:

```yaml
targets:
  - id: paper-1.21.1
    # …
    dev:
      build: ./gradlew shadowJar          # what `dev apply` runs
      probes:                             # what a clean boot looks like
        - { query: regions.count, plugin: OpenRegions }
      reset:                              # optional: how to get back to it
        - { fixture: regions.clean }
```

```bash
mc-test dev start --target paper-1.21.1
mc-test dev test src/mctest/menu.mctest.yml   # as often as you like
# edit the plugin
mc-test dev apply                             # builds, then restarts only what changed
mc-test dev test src/mctest/menu.mctest.yml
mc-test dev stop                              # or 30 idle minutes
```

| Command | Does |
|---|---|
| `dev start --target <id>` | Boots the server (and client) in a process of its own, which outlives the command. `--idle <minutes>`, `--session <name>` (default: the target id). |
| `dev test <files…>` or `--features` | Runs checks on the live server with `run`'s engine and reports. `--reset auto\|clean\|none`. |
| `dev apply` | Runs the build, compares every loaded jar with the one on disk by SHA-256, and restarts the side(s) that differ. `--build "<cmd>"`, `--no-build`. |
| `dev restart --side server\|client\|both` | Restarts without building. A server restart is always clean: fresh world, player data and plugin data. |
| `dev reset [--clean]` | Goes back to a known state now. `--clean` restarts the server, and the client if a check used it. |
| `dev reconnect` | Puts the rendered client back in the world. |
| `dev status [--json]`, `dev logs [--side server\|client\|session]`, `dev stop` | |

Exit codes: 0 worked, 1 a check or build failed (or a side is down), 2 refused.

With several sessions in one folder, pass `--session <name>`.

## Modded targets

Sessions work the same on Fabric, NeoForge and Forge: that loader's own server, its rendered client on Paper, or both
together. A mod in both `mods` and `clientMods` restarts both sides when it changes.

- Probes and reset fixtures come from the mod's own `McTestStateProvider` and `McTestFixtureProvider`, found through
  `META-INF/services`. Without one, probe a block (`{ block: { x, y, z } }`).
- Rendered NeoForge and Forge clients need `MC_TEST_RENDERED_LOADERS=neoforge,forge` when the session starts.
- A Forge or NeoForge server without a rendered client takes `driver: server`: the headless bot can't join it. Its checks
  read server state only.

## What each result means

- **A failed build is never a result.** `dev apply` exits 1, says the edit is not verified, and leaves the previous
  build running. So does a build whose server doesn't come up, or whose plugin fails to load.
- **`dev test` refuses to run** when a jar on disk differs from the loaded one.
- **Every independent check starts from a known state**, and its report says how, in a `dev session:` note:
  - `none`: nothing has run since a clean boot.
  - `in-place`: players left, loose entities and player data were removed, and every probe reads as on a clean boot.
  - `clean-restart`: the server's files were restored to what they were before its first boot, and it booted again.
    This happens when anything above can't be shown, with the reason.
  - `UNVERIFIED`: `--reset none`, or a clean restart that still didn't read like the first boot.
- Cases with a matrix dimension bound to the environment skip with `NEEDS_OWN_BOOT`; use `mc-test run` for them.
- The logs of a server about to be restarted are kept in `.mc-test/dev/<session>/evidence/` (the last 10).

## Making resets fast

Probes only prove a clean state. If your checks leave plugin state behind and nothing cleans it, every one of them costs a
clean restart. `dev.reset` names fixtures of the plugin's own `McTestFixtureProvider` that clean it; they run once the
players have left, and the probes then decide. A fixture that fails also means a restart.

- The session that ran a fixture closes right after, which undoes it. So its `undo` must do nothing, and the built-in
  fixtures (`time`, `gamerule`, …) have no lasting effect here.
- Cancel the plugin's pending timers too. A probe can't see one that will change the world during the next check.
- The provider needn't ship in your plugin: a small test-only plugin that depends on both yours and `mc-test-agent` can
  register it.

## What an in-place reset can't see

It checks the probes, loose entities (also those saved in unloaded chunks) and player data. It does **not** compare
the terrain, scoreboards, gamerules or time, and it can't know about plugin state no probe reads. Probe what your
checks change, or use `--reset clean`.

A rendered client keeps running through every reset except `--reset clean` and `dev reset --clean`, so its mods keep what
they hold in memory, and the `dev session:` note says so. A mod should forget it on disconnect.

Every reset is a clean restart when:

- the target has no `dev.probes`, or a probe can't be read on a clean boot;
- the clean world itself has entities (named in the server log); the ten crystals of a new End don't count;
- Minecraft is older than 1.17, which saves entities inside the terrain files.

## How it works

`packages/runner/src/dev/`:

| File | Owns |
|---|---|
| `DevSession.ts` | The processes, and what is known about their state. Asks the game over MCTP; uses the console only for process-level work (`stop`, `list`, `kill`, `save-all`, `execute if entity`). |
| `Baseline.ts` | The clean copy of the server dir, made after install and before the first boot. |
| `Control.ts` | The state file `.mc-test/dev/<session>/session.json` and a loopback HTTP endpoint that needs the random token in it. |
| `DevRun.ts` | Runs cases on the session through `Runner.runTargetCases`. |
| `DevCli.ts` | The commands. |

A session whose own process was killed is cleared up by the next command. On Linux its server is ended too, once its
working directory shows it is that session's. Elsewhere the command names the pid instead.

On Linux a session starts its own Xvfb for a rendered client, never the caller's display.

**On the Mac's build VM** a session started through `remote_run` keeps running after that run ends.

## Tests

- `packages/runner/test/devSession.test.ts`: lifecycle, resets, restarts and the endpoint, on a stand-in server process.
- `tests/e2e/run-dev-session.mjs`, `run-dev-restart.mjs --lane=server|client`, `run-dev-reset.mjs [--mc=1.21.1]`: the same on real
  servers, with controls that must fail. Prerequisites are in `tests/e2e/dev/harness.mjs`. They can run side by side.
- `tests/e2e/run-dev-modded.mjs --loader=fabric|neoforge|forge [--client|--bot]`: the same on modded servers, with a small mod that
  needs only a JDK to build (`tests/e2e/dev/server-mod`). `run-dev-restart.mjs --lane=client` takes `--loader` too.
- `tests/e2e/measure-dev-session.mjs`: edit-to-result time on a copy of a real project, fresh runs against a session.
