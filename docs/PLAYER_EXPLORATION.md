# Breadth-first player exploration

`mc-test crawl` discovers and exercises player-visible commands and menus, with a FIFO search over meaningful states. It produces evidence, executable replay profiles, a draft guide, and optional server code coverage. It complements authored tests and the existing interactive `mc-test explore` MCP server.

## Run it

Build the framework and the appropriate agents first. Run from the project-under-test root; matrix artifact paths retain the usual cwd-relative meaning.

```sh
mc-test crawl player.explore.yml --matrix mc-test.yml --target paper --out build/exploration
mc-test crawl player.explore.yml --target paper --coverage dev.example.mod.* --seed nightly
```

`--target` is one explicit matrix target. Existing target drivers, agents, world snapshots and `coverage` settings apply. `--macros folder1,folder2` adds macro folders to this disposable target. `--keep` retains its instances; `--reuse` is rejected because plugin data outside the world must also be isolated. `--no-preflight` bypasses dependency checks. SIGINT/SIGTERM stop admitting work and finish/tear down the current bounded operation.

Outputs:

- `exploration.html`: searchable transitions, known feature counts, statuses, evidence and coverage.
- `exploration.json`: versioned profile, target, seed, budgets, paths, before/after observations, check evidence, gaps and errors.
- `GUIDE.md`: draft walkthroughs from successful observed paths; review before publishing.
- `replays/*.explore.yml`: run through `mc-test crawl` with the same matrix/target. Prerequisites are setup, followed by the final action and its checks.
- `coverage/`: JaCoCo execution data and source-line analysis when enabled.

Use a new output directory for independent runs. Historical replay files in an existing directory are not deleted. Only files referenced by the current JSON belong to that run.

## Profile

```yaml
version: 1
name: Faction exploration
players: [Alice, Bob]
roots: [faction]
seed: nightly
budget: { depth: 4, actions: 100, states: 50, durationMs: 600000, settleMs: 200 }
discovery: { commands: true, menus: true, maxSuggestions: 100 }
setup: []
probes:
  - { id: member, query: factions.member, args: { player: Bob } }
actions:
  - id: join
    feature: factions.membership
    player: Bob
    when: { facts.member: false }
    parameters: { name: [North, MissingFaction] }
    steps:
      - { verb: command, args: "faction join ${name}" }
    checks:
      - { verb: assertPluginState, args: { query: factions.member, args: { player: Bob }, expect: true } }
```

This schematic example assumes the SUT provides `factions.member`; mc-test does not invent plugin-state query implementations. Negative variations need their own expected outcomes. The runnable bundled example is `examples/regions/regions.explore.yml` against the `paper-agent` target in `tests/e2e/e2e.matrix.yml`.

Profiles reject unknown keys and invalid player references before provisioning. `players` are offline test usernames, unique ignoring case. `roots` scope automatically executed command lines. Explicit profile actions may use supporting vanilla commands. Steps use `{ player?, verb, args }`; the action's `player` supplies its default. Setup permits the existing fixture/macro verbs; player actions permit commands, chat, semantic clicks/text/keys and existing movement/block/held-item interactions. Fixtures are never silently promoted into player actions.

`checks` use existing assertion/read-with-expectation verbs. Chat checks require nonempty `contains` or `regex` and only consider messages after the action's initial sequence mark; old history cannot pass them. Plugin-state checks require both `query` and `expect`. A GUI check requires an explicit screen match. Read-only probes call `truth.assertPluginState` without an expectation and retain its returned value as `facts.<id>`. Missing probes/capabilities block the branch.

`when` is an AND of exact JSON equality predicates on dot-separated state paths. Missing is different from null. Use simple probe ids without dots. `parameters` expands finite Cartesian products, substituting `${key}` in values (preserving primitive types for an exact placeholder). Expansion is bounded to 1000 variants/action and 5000 actions/profile. Representative strings and numeric boundaries are deliberate profile choices; unbounded input spaces cannot be exhausted.

## Search, isolation and honesty

Each transition starts a fresh server instance, starts the clients, applies setup, and replays its shortest recorded prerequisites. Replay checks and state fingerprints must agree before the final action runs. Administrative setup is stored in the profile and excluded from player-action coverage windows. The default generated world has a fixed seed; a supplied snapshot/seed remains authoritative. External databases or remote services require project-specific isolation; a disposable server directory cannot reset them.

Stable state includes profile facts, block-level player positions, inventories, available scoped command completions and semantic menu contents. Chat sequence numbers, join messages and window ids remain evidence but do not define state identity. Hidden state not captured by these observations can still alias: add SUT probes for membership, roles, claims, balances or other important state.

Before exploration, the runner resolves and copies SUT/client/server-agent artifacts into `artifacts/<sha256>/` beside the report. Every branch uses these independent copies; rebuilding a source JAR during a crawl cannot switch later branches to different code. Environment metadata records the original source path, pinned path and hash. Snapshot tampering still fails the run. The named regression is `packages/runner/test/exploration-artifacts.test.ts`.

Random spawn positions are relevant state differences. The bundled Bukkit example uses `fixture: playerPosition` in setup to give the two ordinary players deterministic, separated positions. This fixture requires `{ player, x, y, z, world? }`, teleports through Bukkit, clears velocity, and records an undo in the fixture ledger. It does not grant permissions. Other loaders need their own deterministic setup (the native faction pilot uses its existing bench macros).

Search is FIFO by prerequisite length, with seed-stable ordering within a depth. Equivalent observed states are expanded once. Every enabled profile action and every discovered command/menu choice is considered from that state. Suggestions are requested again after actions; the current command's next argument is queried as well as root/subcommand suggestions. Headless discovery handles both legacy and Brigadier completion formats. Finite choices are explored within budget; unavailable completions are listed as limitations. Help text interpretation and automatic domain-specific value inference are not implemented.

Defaults: depth 4, 100 attempted transitions, 100 expanded states, 10 minutes, 200 ms settling. `states` limits expansion; additional observed frontier states can be recorded without expansion. The action budget counts final transition attempts, not replay/setup. Time/cancellation stops between branches, so an in-flight boot, check or replay can overrun the admission deadline. Method/check timeouts remain in force. A hard 100000-transition report cap prevents unbounded frontier growth. Budget-limited and unreached actions stay visible.

Statuses mean:

| Status | Evidence |
| --- | --- |
| `unexplored` | Discovered or declared; budget/prerequisites prevented execution |
| `exercised` | Actions completed; no explicit correctness check |
| `verified` | All authored checks (or all checks inside a judged native macro) passed |
| `failed` | An explicit expectation was violated |
| `blocked` | Missing capability, environment, prerequisite, or divergent replay |
| `error` | Execution/infrastructure error rather than a feature verdict |

Exit 0 means no recorded failures/errors/blocks; it does not mean exhaustive coverage. Exit 1 means an expectation failed. Exit 2 means an error/block or no transitions could run. Automatic discovery makes correctness-neutral observations. It does not approve expectations in `features.yml`, replace interactive Explore's note-only role, or publish a wiki.

Known feature counts use profile action variants as their denominator, counting each variant once even if exercised in many states. Dynamic discovery counts are an observed lower bound; they cannot establish the total number of features in a mod. Line coverage measures executed code, not correctness or complete feature coverage.

## Connected clients and native actors

Default `backend: connected` launches one ordinary connected driver/session per player. Headless bots support Paper and compatible vanilla-protocol modded servers. NeoForge 1.21.1 supports multiple rendered clients with separate game directories, offline identities, logs and leased endpoints. Its client agent reads the permission-filtered Brigadier command tree, sequenced received chat, inventory, position, widgets and container slots (including item names/lore), and clicks slots through the normal inventory packet path. `playerDiscovery` and `worldInteraction` are negotiated from the live bridge; other rendered loaders do not gain these capabilities automatically. Server-only targets honestly block in this lane.

`backend: nativeActors` explicitly opts into the existing server-owned fake-player backend for server-only targets. It drives `player.act`, reads `player.list`/`player.menu`, and can run a saved `macro` action as the selected actor. The existing runner judges every macro check from its actual evidence. Pauses honestly block unattended runs. Native command completion and client rendering/handshake behavior are unavailable and reported. A native macro can contain administrative helpers; its recorded nested commands disclose that assistance, and its action coverage includes those helpers. Treat it separately from connected-player coverage.

Native profiles may gate later actions on `milestones.<action-id>`: false initially, true only after that action's explicit checks pass. These are verified workflow-history markers, not authoritative claims about current faction state; use probes when the mod exposes them. Ids used this way should have no dots.

`examples/factions/mapfactions.explore.yml` uses the sibling MapFactions project's real macros for faction/house creation, invitation/join, role refusal, leaving and assisted land purchase/claim. Run from MapFactions with its matrix (command at the profile's top), or from mc-test:

```sh
node scripts/run-mapfactions-exploration.mjs --smoke
```

The helper reads MapFactions' configuration and built jar, writes an absolute-path matrix inside mc-test's `.mc-test/`, and boots disposable servers. It does not edit MapFactions. Set `MAPFACTIONS_ROOT` for another location. Omit `--smoke` to explore the broader profile/menu frontier. Its claim wrapper uses an exact destination in the pilot's superflat world instead of the project's random `spreadplayers` helper, and teleports directly so it does not query an unloaded destination's height.

## Coverage and regression checks

Reuse the existing target `coverage: { includes, excludes }`, or `--coverage <class patterns>`. Coverage currently instruments the server JVM only. Each final transition has its own `.exec`; startup, administrative setup and replay have separate dumps. Reported exploration coverage unions only final-transition source-line hits. Per-transition `newLines` is novelty in exploration order. Background ticks/asynchronous work can overlap a window. The report also exposes class mismatches and unavailable mixin sources; no branch-coverage percentage or client-JVM percentage is claimed.

Class dumps use a fresh per-boot directory even when the output directory is reused. Execution dumps and merges write to new temporary files and replace the destination atomically: JaCoCo's CLI otherwise appends old runs. `coverage.test.ts` guards repeated captures; `npm run test:coverage:reset` runs two real instrumented JVM builds into the same folder and requires real hits without stale class IDs. The connected acceptance lane also requires zero bytecode mismatches.

Named checks guarding this code:

```sh
npm run test:exploration
npm run test:exploration:e2e
```

The first tests scheduling, budgets, replay guards, profile validation, evidence escaping and replay export. The E2E harness boots real Paper servers, connects two Mineflayer clients, verifies shared region state and fresh chat, detects a deliberately wrong expectation, runs an exported replay, discovers/clicks a real GUI through BFS, and requires actual SUT JaCoCo hits. Build the Bukkit agent and regions plugin first. `MC_TEST_PAPER_JAR`, `MC_TEST_MC`, and `MC_TEST_CACHE_DIR` can select cached artifacts. The named MapFactions pilot provides the real NeoForge actor workflow check.

Game, server-agent, client-agent and JaCoCo ports now use the shared `@mc-test/port-lease` allocator. Atomic lease files reserve a port across cooperating processes before a slow JVM starts binding, and remain held until teardown. A dead owner is reclaimed; a live owner or unrelated listening service is skipped. These are cooperative reservations on one OS host, not protection against an unrelated program binding after a probe or a separate OS namespace. Named regressions are `packages/port-lease/test/leases.test.ts` (independent processes), `multiple-clients.test.ts` (directories/identities/endpoints), `provisioner.test.ts` (native libraries never rewritten by another client), and `process-isolation.test.ts` (working directory and logs after readiness) in `packages/driver-inprocess/test/`. Extracted natives belong to the instance because overwriting a running JVM's libraries causes native crashes on Linux and file-lock failures on Windows.

## Real connected MapFactions lane

Build the sibling MapFactions jar, shared core, and both NeoForge agents first. Use each NeoForge module's pinned Gradle 8.10.2 wrapper; NeoGradle does not support the root build's Gradle 9.4.0.

```sh
gradle -p agents :core:publishToMavenLocal
(cd agents/server-neoforge && ./gradlew test jarJar)
(cd agents/client-neoforge && ./gradlew test jarJar)
npm run build
LIBGL_ALWAYS_SOFTWARE=1 xvfb-run -a node tests/e2e/run-connected-factions.mjs
MC_TEST_RENDERED_LOADERS=neoforge LIBGL_ALWAYS_SOFTWARE=1 xvfb-run -a node scripts/run-mapfactions-exploration.mjs --connected --smoke
```

On Windows, run these two Node commands inside WSL Ubuntu with Java 21, Node 22, Xvfb, Mesa, GLFW and OpenAL installed. `xvfb-run` keeps the real clients off the desktop. `MAPFACTIONS_ROOT` overrides the sibling project path. Missing prerequisites fail the acceptance lane. Reports are written to `.mc-test/connected-factions/acceptance/` and `.mc-test/mapfactions-connected-exploration/report/`. The first is explicitly sequential acceptance of every scenario and negative controls; the second exercises the real BFS/replay engine. Omit `--smoke` for the broader command/menu frontier, with the profile's finite budgets.

The helpers select OpenAL's null backend on Linux so headless runs do not connect to WSLg/PulseAudio. Server staging uses Linux temporary storage to avoid installer overhead on a mounted Windows filesystem. `node tests/e2e/run-display-isolation.mjs` separately verifies two real managed virtual displays without an ambient display; they reserve distinct numbers, have bounded readiness and fail on Linux instead of falling back to the desktop.

Pinned Minecraft version metadata is cached with the downloaded client. A warm pinned NeoForge client does not fetch Mojang's manifest again for every player/branch; the offline warm-client regression is in `provisioner.test.ts`. Cold dependency installation still requires network access, and failures remain environment errors rather than feature passes.

The connected profile covers faction create/invite/join/refusal/roles/leave/kick/disband, house creation and relic placement, claim permission allow/deny, claim/unclaim and an unauthorized unclaim. Setup supplies an operator-created bank, an appraised map listing and currency. Alice's position changes use explicit operator teleport commands; Bob remains an ordinary player. Relic placement, map use, buying, claiming and menu clicks use client interactions. This is an assisted test world, and those actions remain visible in the report and exported guides.

The optional server-agent adapter reads MapFactions' public APIs on the server thread without modifying the mod. `mapfactions.snapshot`, `factions`, `houses`, `claims`, `faction {name}`, `house {name}`, and `player {name}` return stable data; suffixes select fields and `.count` counts lists (e.g. `mapfactions.player.managedClaims.count`). Player data includes faction/house, leader/head status, pending invitations and claim permissions evaluated by the mod's own methods. Organization UUIDs are represented by names, claims by dimension/scale/center; clocks/random ids are excluded. Incompatible or missing APIs fail explicitly. The faction profiles gate actions on these facts; generic native workflow milestones remain available for other mods but are not a substitute for authoritative probes.
