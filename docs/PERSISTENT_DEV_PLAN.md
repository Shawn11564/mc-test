# Persistent Minecraft development sessions

**Reviewed plan · December 29, 2026 · all phases built: see [DEV_SESSIONS.md](DEV_SESSIONS.md) and [FAST_ITERATION.md](FAST_ITERATION.md)**

## Decisions (December 29, 2026)

| Question | Decision |
|---|---|
| Where sessions run | On the Mac. Decided as "a new service" because the review wrongly said nothing started through `remote_run` could outlive its run (see the hosting gap). It can, so the session's own detached process is enough and Command Center is unchanged. Dedicated homeserver tools stay an option. |
| Pilot | Paper first: `examples/regions` for the regression checks, then OreRegenerator-V2 (`paper-1.21.1`) as the real project. |
| Uncommitted work on `main` | Run the gate, commit it in logical commits without pushing, then build this plan on its own branch. |
| Scope | Phases 1–3, then stop with timings. The owner decides from those whether phases 4 and 5 are built. *December 30:* build phases 4, 5 and 6. |

Assumptions, open to change: HotSwap (if built) uses a standard JVM, so adding a field means a restart. The `dev_*` tools are an MCP server over a matching `mc-test dev` command. Sessions expire after 30 idle minutes. Phase 6 becomes a guidance doc, not mc-test code.

Let an agent change a Minecraft plugin or mod, get back to the same scenario, and see what changed with as little waiting as possible. Start with a dedicated server and a separate client in the Mac homeserver's isolated development VM. Keep each process running for as long as its state remains valid.

The first milestone should save time even if every code change still requires a server restart. Never use Bukkit or Paper `/reload` to replace plugins. Never assume that changing a class reruns startup, world load, or player join.

## What already exists

- [The runner](../packages/runner/src/cli.ts) can attach supported feature checks to a running server with `mc-test run --features --agent <url>`. [The NeoForge attachment test](../tests/e2e/run-features.mjs) exercises that path. Some expectations require their own boot and are skipped when attached.
- [Environment reuse](ENVIRONMENTS.md) keeps a directory and cached dependencies between runs. It resets the working state. It does not keep a JVM alive.
- [MCTP](PROTOCOL.md) already gives the runner a way to negotiate capabilities, query game state and drive supported clients. Keep orchestration in TypeScript and in-game agents small. Define any new wire operations in the protocol first.

- The client agents already implement `world.join` and `world.leave`, so a running client can be told to rejoin. `jvmArgs`, `packages/port-lease` and the stdio MCP server in `packages/runner/src/mcp` can be reused.

Gaps found in review (from reading the code, not from a run):

- **Hosting (corrected).** The Mac's `remote_run` ends the command's process group when the run ends. The review concluded that it cannot hold a session. That was wrong: a process started detached, in its own session, was tested on the VM and outlives the run. It does not survive a reboot of the VM.
- **Attaching on Paper.** `--agent` skips every `.mctest` test (`ATTACHED`), and bench macros exist only on Fabric and NeoForge. `Runner.runTargetCases` already runs several cases on one boot with an injected provision step, so the limit is in the CLI.
- **Process ownership.** Provisioning installs and boots in one call and returns only `stop()`: no pid, no restart. The server's pipes also belong to the runner process, so a long-lived process must own them.
- **Reset.** Bukkit's `fixture.reset` rejects `snapshot`, and the undo ledger belongs to the MCTP session, so it does not survive a restart.

Persistent process management, automatic reconnection, change classification and agent-controlled HotSwap are proposed additions.

## Decide what must run again

For each edit, answer two questions. Can the affected JVM accept the compiled change? What event must happen again for the change to take effect? Use the more conservative answer across all changed files and affected processes.

| Example change | Action to try in development | What the check must prove |
|---|---|---|
| Damage formula in an existing method | HotSwap if eligible, then trigger a fresh hit | Actual health loss matches the new formula |
| Menu construction | Replace eligible code and reopen the menu | The new screen contains the changed elements |
| Existing command or event handler | Replace eligible code and run the command or trigger the event | The new behavior runs exactly once |
| Player join initialization | Reconnect a test player after applying the change | Join ran again and initialized the expected state |
| Entity constructor or spawn logic | Spawn a new entity after applying the change | The new entity has the expected properties |
| World creation or load logic | Load a fresh fixture world through a supported lifecycle, otherwise restart the server | The intended creation or load hook ran on the fixture |
| Config, recipes, loot tables, textures or models | Use the specific supported config, datapack or client resource reload | The changed value or asset is observable in game |
| Plugin enable, mod startup, static initialization or listener registration | Restart the owning process | A clean boot installs the new behavior once |
| Registry, network, dependency or Mixin injection changes | Restart every affected process, including both sides when compatibility is uncertain | Startup, handshake and the changed behavior all pass |

A reconnect cannot test first-time player creation if saved player data already exists. Use a fresh test identity or restore the appropriate fixture. A world restart cannot test terrain generation in chunks that already exist. Use new chunks or a fresh world.

## Build order

### 0. Settle the working tree

Run `npm run typecheck`, `npm test` and the agents' unit tests. Commit the existing feature-map, exploration and coverage work on `main` in logical commits, without pushing. Report anything red before committing it. Then create `feat/dev-sessions`.

**Check** — `git status` is clean and the gate is green on the commit the branch starts from.

### 1. Keep a development session alive

Start with one Paper plugin, one target and one repeatable scenario. Confirm which checks can attach to its server agent. Use a disposable workspace per session, isolated ports, a session owner and an idle expiry. Keep control endpoints private. Run rendered clients off-screen and muted in the VM.

Track process IDs, loaded artifact hashes, readiness, connection state and logs for each side. Record time spent building, transferring files, starting each process, joining, setting up the scenario and running assertions. Measure a fresh run for comparison.

**Acceptance** — Run two supported checks against the same server process, prove the second starts from known state, then stop the session and confirm that its processes and ports are released.

**Work**

- `packages/runner/src/provision/{serverCommon,PaperProvisioner,provisionServer}.ts`: split install from boot; expose pid, exit and restart on the same directory and ports. One-shot runs keep their behavior.
- `packages/runner/src/dev/` (new): the session manager that owns the processes, its loopback control endpoint with a token, the state file, idle expiry and timings.
- `packages/runner/src/cli.ts`: `mc-test dev start|status|test|logs|stop`. `dev test` runs `.mctest` files on the live server through `runTargetCases`. Tests that need their own boot still skip with a reason.
- Command Center: no change needed (see the corrected hosting gap).
- Docs: `ENVIRONMENTS.md`, and `PROTOCOL.md` first if any wire name is needed.

**Checks** — `packages/runner/test/devSession.test.ts` (mock agent: lifecycle, expiry, a crashed server) and `tests/e2e/run-dev-session.mjs` (real Paper: same pid for both checks, ports free after stop), run on the Mac.

### 2. Restart only the affected side

Build and stage the new artifact, stop the affected process cleanly, install the artifact and wait for readiness. For a server-only change, keep the compatible client at the disconnect screen and reconnect it automatically. For a client-only change, keep the server running. Restart both if compatibility is uncertain.

**Acceptance** — Change a plugin's enable-time behavior. Verify the server process changed, the client process stayed alive, the player rejoined and the new behavior fired once. Repeat with a client-only mod change on a supported modded target and verify the server stayed alive.

**Work** — `mc-test dev apply` and `dev restart --side server|client|both` in `packages/runner/src/dev/`; an independent client lifecycle in `packages/driver-inprocess/src/InProcessDriver.ts`. The bot reconnects with a new session; a rendered client gets `world.join` again. Compare the installed jar's hash with the built one before reporting any result. The client half uses the `fabric-1.21-client` row (Fabric client, Paper server).

**Checks** — `tests/e2e/run-dev-restart.mjs`, lanes `server` (headless) and `client` (rendered, on the Mac's virtual screen). A failed build must leave the old session up and report the edit as not verified.

### 3. Restore and inspect a specific scenario

Use named fixtures, test players and targeted assertions. Reset inventory, effects, entities, cooldowns, persistent player data and plugin-owned state as the scenario requires. When reset cannot be verified, provision a clean environment. Preserve the failure evidence before resetting.

**Acceptance** — Deliberately leave stale state behind. The next check must detect or remove it. A check requiring an independent boot must run separately or report a clear skip, never count as a pass.

**Work** — Two reset levels. *Fixture reset* undoes what the session recorded and clears players' inventories, effects and dropped entities. *Clean reset* stops the server, restores the world and plugin data from the session's starting copy, and boots again. Plugin-owned state counts as reset only if the plugin's `McTestFixtureProvider` or a probe confirms it; otherwise use the clean reset. Logs and screenshots are copied out first.

**Checks** — `tests/e2e/run-dev-reset.mjs` leaves a stale region, item and entity behind and requires each to be gone or reported. A control run with the reset disabled must go red.

### Stop here and measure

Run the same OreRegenerator-V2 edit at least five times each way: a fresh boot and a server-only restart. Report median edit-to-result time with the split between build, transfer, boot, join, setup and checks, plus any disagreement with a clean run. The owner then decides on phases 4 and 5.

**Measured December 29, 2026**, on the Mac's build VM. Medians of 5 rounds with `tests/e2e/measure-dev-session.mjs`,
except the third row (5 timed runs each way, by hand). No check failed in the measured runs.

| Case | Fresh run | Dev session |
|---|---|---|
| OreRegenerator-V2, plugin edit, headless | 10.0 s | 10.0 s |
| OreRegenerator-V2, same check again, no edit | 9.1 s | 8.9 s |
| Regions plugin, same check again, headless | 8.3 s | 1.05 s |
| Regions Fabric mod, client edit, rendered | 28.2 s | 15.3 s |
| Regions Fabric mod, same check again, rendered | 26.4 s | 1.6 s (see below) |

- **A plugin edit gains nothing.** The server still restarts: 0.9 s to stop, 7.0 s to boot. The build is 0.9 s, the join
  and checks 0.8 s.
- **Repeats gain only with an in-place reset**, which needs a state provider in the plugin. OreRegenerator-V2 has none, so
  each of its checks costs a clean restart. *Since then:* a test-only companion plugin there reads and cleans its state
  (`dev.reset`), and the same repeat takes 1.5 s against 9.1 s fresh (medians of 5). Plugin edits are unchanged.
- **Correction, December 30:** the rendered repeat passed on chat left from the first run; the mod still remembered the
  region the check creates. With that fixed, a repeat that doesn't depend on it takes 1.7 to 2.2 s (one run on each of two loaders).
- **A client-mod edit saves the server boot.** What remains is mostly the client: 7.5 s to relaunch and 4.2 s to rejoin
  (one round; the five-round run didn't record this split).

### 4. Add opt-in JVM HotSwap

Begin with method-body edits in project-owned classes on one supported development JVM. Compile incrementally and compare the resulting class files with the loaded versions. Verify class loader identity and runtime mappings. Reject unsupported structural changes, ambiguous transformations and stale build inputs. Restart on uncertainty or failed replacement.

A successful replacement leaves existing instances and static values in place. Active calls may finish on the old code. Trigger a fresh call and verify its observable result. Treat Mixin HotSwap as a later, separately tested capability.

**Acceptance** — Change a damage multiplier from 2 to 3.5. At level 10, prove the same controlled hit changes from 20 to 35 before mitigation without restarting either process. Add a field and verify a restart occurs. Edit a startup-only method and verify a restart occurs even when the JVM would accept the bytecode.

**Built** — `agents/hotswap` and `packages/runner/src/dev/hotswap/`, behind `dev.hotSwap`. Differences from the text above:
compilation stays the project's own build (Gradle is incremental already), and a class is compared with what the JVM runs
right before the swap and right after it.

**Checks** — `tests/e2e/run-dev-hotswap.mjs --lane=live|restart|client|server|both`, `packages/runner/test/hotSwap.test.ts`,
`HotSwapAgentTest`.

**Measured December 30, 2026**, same VM, medians of 5 rounds with `measure-dev-session.mjs --hot-swap`: one edit per way and
round, from saving it to the result of a check that only passes on it.

| Case | Fresh run | Restart | Hot swap | Same check again, no edit |
|---|---|---|---|---|
| OreRegenerator-V2, a command's message | 9.9 s | 10.3 s | 2.7 s | 1.4 s |
| Fixture plugin, an entity's name | 6.2 s | 6.2 s | 2.1 s | 1.5 s |

The restart way restarted the server every round, the hot swap way never. No check failed or was skipped, and in the
`live` lane the swapped session, a clean restart and an ordinary run agree. Of the 2.7 s, 0.8 s is the build and 0.2 s
comparing and swapping. OreRegenerator-V2 showed two gaps the fixture didn't, both closed: ACF calls command methods by
reflection, and a library shaded into the plugin's jar was also loaded elsewhere on the server. How many of a working day's edits
qualify isn't measured.

### 5. Automate the choice and expose it to agents

Use the compiled diff, target metadata and explicit project lifecycle rules. Start with a small allowlist of proven safe edits. A method-body diff alone cannot establish when that method runs. Report the chosen action, reason, loaded build, scenario outcome and timings. Allow a caller to force a clean run.

These proposed MCP tools would sit outside the MCTP wire contract.

| Tool | Purpose |
|---|---|
| `dev_start`, `dev_stop` | Create or end an isolated session |
| `dev_apply` | Build changes, choose an action and verify what loaded |
| `dev_restart`, `dev_reconnect` | Restart selected processes or rejoin a player |
| `dev_reset`, `dev_test` | Restore a fixture and run targeted checks |
| `dev_inspect`, `dev_screenshot`, `dev_logs` | Inspect live state and collect evidence since the last change |

**Acceptance** — Exercise the decision table on Paper and a Fabric mod. Include a mixed edit, a failed build, an incompatible client and an unknown lifecycle. Never report a previous build's result as verification of a new edit.

**Built** — `mc-test dev mcp`, thin wrappers over the commands with `--json`. The allowlist is a list of live events and
callbacks (`Lifecycle.ts`); `dev.hotSwap.live` and `startup` are the project's own rules. `dev apply --restart` and
`dev test --reset clean` force a clean run. How each row of the decision table is covered:

| Row | Check |
|---|---|
| Damage formula, menu, command or event handler, entity constructor, player join | lane `live`: hot-swapped, same process, then the same from a clean boot and in an ordinary run |
| Plugin enable, new field, config, mixed edit, unknown lifecycle | lane `restart`: restarted, with the reason |
| Failed build, edit never built | lanes `restart` and `mcp`: no result |
| Client mod, one mod on both sides, incompatible change | lanes `client` and `both` |
| Mixin, registry, static initializer, new class, resource | `hotSwap.test.ts`: always a restart |

World creation and client resource reloads have no shortcut: they restart.

### 6. Make new projects easier to change

Keep registries, network channels, Mixins and listener registration in a stable startup layer. Delegate combat, abilities, menus, economy and match rules to replaceable implementations where useful. Define ownership and cleanup for scheduled work, caches and persistent data before replacing an implementation. Existing third-party mods can continue using the restart path.

**Written** — [FAST_ITERATION.md](FAST_ITERATION.md).

## How to judge success

Compare time from edit to verified result for the same scenarios with fresh boots, independent restarts and eligible HotSwap. Report median times, restart counts, unexpected skips and any disagreement with a clean run. Use those measurements to decide whether further HotSwap work is worth maintaining.

Before treating a change as finished, run the relevant regression checks from a clean startup using the packaged artifacts. If the persistent session and clean run disagree, investigate the discrepancy and disable that shortcut until it has a regression test.

## Technical references

- [Paper's guidance on plugin reloads](https://docs.papermc.io/paper/reference/commands/#reload-alias-spigot-reload)
- [JVM class redefinition restrictions](https://docs.oracle.com/en/java/javase/21/docs/specs/jvmti.html#RedefineClasses)
- [Java instrumentation and existing runtime state](https://docs.oracle.com/en/java/javase/21/docs/api/java.instrument/java/lang/instrument/Instrumentation.html)
- [Fabric development HotSwap and Mixins](https://docs.fabricmc.net/develop/getting-started/intellij-idea/launching-the-game#hotswapping-classes)
