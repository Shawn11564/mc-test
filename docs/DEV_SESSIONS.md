# Development sessions (`mc-test dev`)

`mc-test run` boots a server for every check and throws it away. `mc-test dev` keeps one server running, and one
rendered client if the target has one, so an edit costs a restart of the side that changed, or none at all with
[hot swap](#hot-swap). Use it while you work.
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
      hotSwap: true                       # optional: see "Hot swap"
      sources: [src/main]                 # optional: what the build reads
```

```bash
mc-test dev start --target paper-1.21.1
mc-test dev test src/mctest/menu.mctest.yml   # as often as you like
# edit the plugin
mc-test dev apply                             # builds, then loads it the cheapest safe way
mc-test dev test src/mctest/menu.mctest.yml
mc-test dev stop                              # or 30 idle minutes
```

| Command | Does |
|---|---|
| `dev start --target <id>` | Boots the server (and client) in a process of its own, which outlives the command. `--idle <minutes>`, `--session <name>` (default: the target id). |
| `dev test <files…>` or `--features` | Runs checks on the live server with `run`'s engine and reports. `--reset auto\|clean\|none`. |
| `dev apply` | Runs the build and compares every loaded jar with the one on disk by SHA-256. The side(s) that differ are hot-swapped where that is on and safe, else restarted. `--build "<cmd>"`, `--no-build`, `--restart` (never hot-swap). |
| `dev restart --side server\|client\|both` | Restarts without building. A server restart is always clean: fresh world, player data and plugin data. |
| `dev reset [--clean]` | Goes back to a known state now. `--clean` restarts the server, and the client if a check used it. |
| `dev reconnect` | Puts the rendered client back in the world. |
| `dev inspect` | Reads live state and changes nothing: the probes beside their clean values, and `--query <q> [--plugin <p>] [--args <json>]`, `--block=x,y,z`, `--entities=x,y,z,radius`, `--screen`. |
| `dev screenshot` | Saves a picture of the rendered client and prints its path. |
| `dev logs` | `--side server\|client\|session`, `--lines <n>`, `--since-change` (only what was logged since the last build was loaded). |
| `dev status`, `dev stop` | |
| `dev mcp` | The same commands as [MCP tools](#for-agents). |

Exit codes: 0 worked, 1 a check or build failed (or a side is down), 2 refused.

With several sessions in one folder, pass `--session <name>`. With `--json` a command prints one JSON value on stdout and
everything else on stderr. `ok` is true for exit 0, and `refused` or `error` says why there is no result.

## Hot swap

With `dev.hotSwap`, `dev apply` puts an edit into the running JVM when it can show that the edit will take effect there.
Otherwise it restarts, as without it, and says why (`not hot-swapped: …`). It needs one more jar:
`(cd agents && ./gradlew :hotswap:jar)`.

An edit is hot-swapped only when all of this holds:

- **Only method bodies changed.** A new, removed or changed field, method, parent, constant, annotation, class or
  resource restarts. A new lambda is a new method.
- **Something will run the changed method again.** `dev apply` follows the calls in the jar from the places that run live:
  player, entity, block and inventory events, commands, Fabric's play callbacks, the project's state and fixture providers.
- **Startup doesn't run it.** The same is done from `onEnable`, mod entrypoints, static initializers and anything handed to
  the server or loader there. A method that both reach restarts, because its first run isn't repeated.
- **The JVM runs what the old jar says**, and after the swap what the new one says. On Paper this includes the rewriting
  the server does when it loads a plugin.

Mixins always restart. So do plugin classes that use `net.minecraft` or CraftBukkit, unless the jar's manifest says it is
Mojang-mapped. The edits of one `apply` go in together or not at all: when one side can't take its part, for example a client
that hasn't used the mod yet, every changed side restarts.

When the code can't show how a method runs (reflection, a scheduler, a library's callback), name it yourself:

```yaml
hotSwap:
  live: ["com.example.Rewards#roll"]        # every use runs it anew
  startup: ["com.example.Tables#*"]         # what it did at startup must be redone
```

ACF's command methods are recognized. Other frameworks that find your methods by reflection need such a line:
`com.example.MyCommand*` covers a class with everything in it, nested classes too.

`live` is a promise nothing checks: name a method only if no result of an earlier call is kept.

**What a swap can't do.** Objects and static values stay as they are: only calls made from now on run the new code. An open
menu keeps its old items, a spawned entity what its constructor gave it. When join code changed, the session rejoins its
rendered client. The next clean restart runs the packaged jar, and until then the `dev session:` note in each report says
that classes were hot-swapped.

[Projects that are quick to change](FAST_ITERATION.md) says how to write code that qualifies.

## For agents

`mc-test dev mcp` serves a session as MCP tools on stdio: `dev_start`, `dev_apply`, `dev_test`, `dev_restart`,
`dev_reconnect`, `dev_reset`, `dev_inspect`, `dev_screenshot`, `dev_logs`, `dev_stop`. Each runs the command of that name with
`--json`. To add it to Claude Code, from the project's folder:

```bash
claude mcp add mc-test-dev -- node <mc-test>/packages/runner/dist/cli.js dev mcp
```

The tools drive sessions in the folder and on the machine the server runs on. For a session on another machine, run the
commands there with `--json`.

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
- **`dev test` refuses to run** when a jar on disk differs from the loaded one, or a source file is newer than the build the
  session runs. `dev.sources` says which files count; by default every `src/main`, `src/client`, `src/server` and
  `src/common` under the working directory.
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
| `DevCli.ts`, `DevMcp.ts` | The commands, and the MCP tools over them. |
| `Sources.ts` | Whether the source is newer than the build. |
| `hotswap/` | `Jar.ts` and `ClassFile.ts` read two builds, `Lifecycle.ts` finds what startup and live events reach, `SwapPlan.ts` decides, `SwapAgent.ts` talks to the JVM. |

`agents/hotswap` is a `-javaagent`, the same jar for servers and clients, started only for sessions with `dev.hotSwap`. It
reads and replaces classes and decides nothing. Like starting a process or reading its log, that is supervision, not
testing, so it is not part of MCTP. It listens on loopback and needs the random token it writes to the session's folder.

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
- `packages/runner/test/hotSwap.test.ts`: which edits qualify, on classes the JDK's compiler makes. `HotSwapAgentTest` in
  `agents/hotswap`: the replacing itself. `packages/runner/test/devMcp.test.ts`: the tools.
- `tests/e2e/run-dev-hotswap.mjs --lane=live|restart|client|server|both|mcp [--loader=…]`: the plan's decision table on real
  servers and clients. Each edit's old expectation must fail and its new one pass, also from a clean start.
- `tests/e2e/measure-dev-session.mjs [--hot-swap]`: edit-to-result time on a copy of a real project, fresh runs against a
  session. `tests/e2e/dev/hotswap-timing.mjs` runs it on the fixture plugin.
