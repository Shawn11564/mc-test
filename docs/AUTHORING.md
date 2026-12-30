# Authoring tests

How to write `.mctest.yml` step files (and the equivalent fluent API). This is the
*user* reference; the canonical wire spellings live in [`PROTOCOL.md`](./PROTOCOL.md)
(methods/errors), [`SELECTORS.md`](./SELECTORS.md) (selectors), and
[`CAPABILITIES.md`](./CAPABILITIES.md) (capabilities) — this doc defers to them.

> **Editor autocomplete:** register the JSON Schema
> `packages/protocol/schema/mctest-stepfile.schema.json` for `*.mctest.yml` — add a
> `# yaml-language-server: $schema=<path-or-url>` modeline at the top of the file (works in
> VS Code and IntelliJ), or map it in IntelliJ → Settings → JSON Schema Mappings.

## Shape of a step file

```yaml
# yaml-language-server: $schema=https://mc-test.dev/schema/mctest-stepfile.schema.json
name: regions-open-testregion       # optional (defaults to the file name)
requires:                           # capabilities the run MUST have, else the test SKIPS
  command: true
  containerGui: true
steps:                              # ordered; each step is a single { verb: args } map
  - join: { username: Tester }
  - command: "or"                   # runs /or
  - waitForScreen: { titleContains: "OpenRegions" }
  - click: { label: "Regions" }
  - click: { label: "TestRegion" }
  - assertChat: { contains: "Region loaded" }
  - assertPluginState:
      requires: { pluginState: true }   # per-step gate → SKIPS just this step if unavailable
      plugin: "OpenRegions"
      query: "regions.exists"
      args: { name: "TestRegion" }
      expect: true
```

The **same** test in the fluent API (TypeScript) compiles to the identical step list:

```ts
import { test } from "@mc-test/runner";
test("regions-open-testregion")
  .requires({ command: true, containerGui: true })
  .join({ username: "Tester" })
  .command("or")
  .waitForScreen({ titleContains: "OpenRegions" })
  .click({ label: "Regions" })
  .click({ label: "TestRegion" })
  .assertChat({ contains: "Region loaded" })
  .assertPluginState({ requires: { pluginState: true }, plugin: "OpenRegions",
                       query: "regions.exists", args: { name: "TestRegion" }, expect: true });
```

## Step verbs

| Verb | Args | Needs capability | Notes |
|------|------|------------------|-------|
| `join` | `{ username?, host?, port? }` | — | host/port are injected from the provisioned server; just set `username`. |
| `leave` | — | — | |
| `chat` | `"msg"` or `{ message }` | `chat` | |
| `command` | `"cmd"` (no leading `/`) | `command` | e.g. `command: "or"` runs `/or`. |
| `waitForChat` / `assertChat` | `{ contains?, regex?, timeoutMs? }` | `chat` | runner-side wait over the chat stream. |
| `waitForScreen` | `{ titleContains?, screenId?, kind?, timeoutMs? }` | `containerGui` **or** `clientScreens` | |
| `listElements` | `{ selector? }` | `containerGui` **or** `clientScreens` | |
| `click` | a **selector** (see below) | `containerGui` **or** `clientScreens` | wrapped in SelectorWaits (auto-retries `ELEMENT_NOT_FOUND`). |
| `type` | `{ text, selector?, clear?, submit? }` | `typeText` | |
| `press` | `{ key }` | `pressKey` | semantic key name (`ENTER`, `ESCAPE`). |
| `screenshot` | `{}` | `screenshot` | rendered-client drivers only. |
| `wait` | `1500` or `{ ms }` (≤ 60 000) | — | a fixed runner-side hold, for **filmed** runs (`--video`): let a GUI settle before its screenshot, keep a shot on screen long enough to watch. Never a way to wait for state: use a `waitFor*` verb for that. |
| `useBlock` | `{ pos: {x,y,z}, face, hand?, sneak?, cursor? }` | `worldInteraction` | act on the world AS the player (`sneak: true` suppresses the block's own use behavior, so a held item places against the clicked face). |
| `attackBlock` | `{ pos, face, breakBlock? }` | `worldInteraction` | |
| `setHeldItem` | `"minecraft:oak_sign"` or `{ item?, slot?, hand? }` | `worldInteraction` | |
| `look` | `{ yaw?, pitch?, at?, force? }` | `worldInteraction` | |
| `move` | `{ controls?, durationMs?, stop? }` | `worldInteraction` | |
| `getBlock` | `{ world?, x, y, z, expect?, expectProperties?, expectNbt? }` | `worldTruth` | server agent. With `expect` (a block id, e.g. `minecraft:bedrock`) the step ASSERTS the read and fails on mismatch — case-insensitive, the `minecraft:` namespace optional, and `*`/`?` globs allowed (`*_sign`). `expectProperties` subset-matches the blockstate (`{ facing: east }`), `expectNbt` the block entity. Without any, it's a bare read that still exercises the path. |
| `waitForBlock` | `getBlock` args + `{ timeoutMs?, intervalMs? }` | `worldTruth` | the same probe, retried until it holds (deferred state); needs at least one expectation. |
| `getContainer` | `{ world?, x, y, z, expect?, expectCount?, expectSlots? }` | `worldTruth` | |
| `getItem` | `{ world?, x, y, z, slot, expect? }` | `worldTruth` | component-exact item identity. |
| `getEntities` | `{ world?, near?, type?, radius? }` | `worldTruth` | server agent. |
| `assertPluginState` | `{ plugin, query, args?, expect }` | `pluginState` | `expect` is REQUIRED; a bare value is `equals` (e.g. `expect: true`), or use `{ gt, gte, lt, lte, contains, equals, notEquals, exists }`. |
| `waitForPluginState` | the same + `{ timeoutMs?, intervalMs? }` | `pluginState` | assert-until twin of the above. |
| `fixture` | `{ name, args }` or `{ reset: true }` | `fixtures` | deterministic setup; `reset` reverts session fixtures. |
| `spawnFakePlayer` | `{ name, at?, gameMode?, persist? }` | `fakePlayers` | native on `server-fabric`/`server-forge`/`server-neoforge` and on `server-bukkit` when its Mojang-mapped-runtime probe succeeds (Paper 1.20.5+); Carpet fallback otherwise (Spigot / old Paper skip honestly). `persist: true` = spec/42 bench actor (survives session close). |
| `act` | `{ name (or handle), verb, args? }` | `fakePlayers` | drive one **actor verb** on a fake this run spawned. Native backend only — a Carpet-backed agent has no `player.act` and the step fails loudly rather than no-op'ing. |
| `macro` | `"name args"` (what follows `/m`) or `{ name, args?, as?, timeoutMs? }` | `benchMacros` | run one of the project's saved macros on the server agent; **the runner judges every check** from the evidence window the agent reports (docs/MACROS.md §9). Passes when the run ends `done` and every check passed; a `pause` in an unattended run is a skip that needs a person. `as` is an agent-owned actor (`{me}` in the macro); omit to run as the console. Default budget 120 s. server-neoforge and server-fabric only — elsewhere the step honestly skips. |

### Actor verbs (`act`)

A fake player is a second *player*, not a puppet with its own vocabulary: `act` drives the same
portable verb set on the server that a human's packets would (each interaction fires the loader
callback first, then the vanilla method). Address it by the `name:` you spawned it with.

| `verb` | `args` |
|---|---|
| `teleport` | `{ x, y, z, world? }` |
| `lookAt` | `{ x, y, z }` |
| `chat` / `command` | `{ message }` / `{ command }` |
| `attack` / `interactEntity` | `{ target }` — an entity uuid **or an online player's name** |
| `interactBlock` | `{ x, y, z }` |
| `clickMenuSlot` | `{ slot, button?, mode? }` — click a slot of the actor's OPEN server-side menu (`mode`: `pickup`｜`quickMove`｜`swap`｜`clone`｜`throw`｜`pickupAll`) |
| `clickMenuText` | `{ text, exact?, lore?, index?, button?, mode? }` — click the slot whose display name (or lore) says `text`. No match → `ELEMENT_NOT_FOUND`; more than one without `index` → `AMBIGUOUS_SELECTOR` |
| `give` / `hold` | `{ item, count? }` / `{ item }` |
| `sneak` / `sprint` | `{ on }` |
| `setGameMode` | `{ mode }` |

```yaml
- spawnFakePlayer: { name: Rival }
- act: { name: Rival, verb: interactEntity, args: { target: Tester } }
- act: { name: Rival, verb: clickMenuSlot, args: { slot: 0 } }
- act: { name: Rival, verb: clickMenuText, args: { text: Steal from Tester } }
```

Assert on **server state** afterwards (`assertPluginState`, `getContainer`, `getEntities`), never on
what an actor "saw" — it has no client, so there is nothing to have seen.

### Check macros (`macro`)

A project's check macros (docs/MACROS.md) — an actor walks through a rule while `expect` lines say what it should be
told — run as one step. In the stream and in `results.json` the macro's own steps appear under it (`0.1:command`,
`0.2:expect`, …), each with the runner's verdict; a red check shows what the player was told instead.

```yaml
name: membership-leader-only
requires: { benchMacros: true }
steps:
  - spawnFakePlayer: { name: Bob, persist: true }
  - macro: "member.leader-only Bob"                      # as the console
  - macro: { name: member.accept, args: Bob, as: Alice }  # as an agent-owned actor
```

## Selectors (semantic, never coordinates)

A `click`/`listElements` selector ANDs all present keys. **Never** use a slot index or pixel.

| Key | Matches |
|-----|---------|
| `label` (or `text`) | exact visible display name (`{ label: "Regions" }`) |
| `textContains` | substring of visible text |
| `loreContains` | substring of an item's lore/tooltip |
| `itemType` | item id (`minecraft:paper`) |
| `role` | `button` \| `slot` \| `label` \| `input` \| `tab` \| `list` \| `listItem` |
| `index` / `nth` | the nth match (0-based / 1-based) when several match |
| `within` | scope to a sub-selector's match |
| `testId` | an invisible tag a cooperating SUT stamps (most robust). Shorthand: `click: "#myTag"`. |

Shorthand: `click: "Regions"` ≡ `click: { label: "Regions" }`; `click: "#save"` ≡
`click: { testId: "save" }`.

## Matrices and invariants (`matrix:` + `expect:`)

Everything above writes **one** test. A `matrix:` block turns it into a family of **cases** — one
per full combination — and an `expect:` block gives them **one shared oracle** whose expected
values are functions of the case's config. That pairing is the point: 36 copy-pasted tests can
each be quietly softened until they pass; one invariant cannot.

The canonical live example is [`examples/regions/regions.matrix.mctest.yml`](../examples/regions/regions.matrix.mctest.yml).

```yaml
matrix:                     # each key is a DIMENSION; a case is one value from each
  face:
    values: [north, south, east, west, up, down]
    bind: { step: useBlock, param: face }      # set `face:` on every useBlock step
  held:
    values: { empty: null, sign-item: minecraft:oak_sign }   # label: value
    bind: { setup: give-and-hold }             # named fixture action, run before the steps
  neighbor:
    values: { free: null, occupied: minecraft:stone }
coverage: full              # or `pairwise` — a covering subset of the same declared universe
anchors:
  chest: { x: 0, y: 64, z: 0 }                 # named positions the expectations refer to
steps:
  - setHeldItem: { item: "$held" }             # $dim resolves to the case's value
  - useBlock: { pos: { x: 0, y: 64, z: 0 }, sneak: true }
expect:
  - when: { neighbor: free }                   # this branch judges only the matching cases
    because: a sneak-click places the sign on the face we clicked
    block: { pos: "chest + $face", is: "*_sign", properties: { facing: "$face" } }
  - when: { neighbor: occupied }
    block: { pos: "chest + $face", is: minecraft:stone }
    chat:  { contains: "face is blocked" }
```

**Dimensions and `bind:`** — `values` is a list, or a mapping of *label → value* when the value is
not readable on its own (`empty: null`). The label is what appears in the case id, in
`results.json`, and in `when:`. `bind:` says how the value reaches the run:

| `bind:` | Effect |
|---------|--------|
| `{ step: <verb>, param: <name> }` | sets that parameter on every step with that verb |
| `{ setup: <action> }` | runs `fixture: { name: <action>, args: { <dim>: <value> } }` before the steps |
| `{ environment: <key> }` | selects a provisioning variant; all cases sharing a variant share **one server boot** |

Unbound dimensions still reach the steps and the expectations through `$dim` substitution. Every
case is preceded by a `fixture: { reset: true }` so cases cannot leak into each other (it honestly
skips where no fixture provider is connected).

**`coverage:`** — `full` (default) runs the whole cross-product; `pairwise` runs a covering subset
in which every *pair* of values appears at least once. `results.json` always reports the **full
declared universe** in `declared` and only the cases that actually ran in `executed`, so a pairwise
run — or a run with skips — can never claim 100% completeness.

**`expect:` — the invariant.** An ordered list of branches. A branch's `when:` maps dimension →
value (or list of values, meaning any-of) and matches either the symbolic label or the concrete
value; a branch with no `when:` judges every case. **All** matching branches apply (ANDed).
Expected values are substituted per case, so one branch expresses "the sign lands on whichever
face we clicked" rather than six near-copies. Clause kinds:

| Clause | Args | Needs | Runs as |
|--------|------|-------|---------|
| `block` | `{ pos, is? \| absent?, properties?, nbt?, world?, timeoutMs?, intervalMs? }` | `worldTruth` | `getBlock`, or `waitForBlock` when `timeoutMs` is given |
| `chat` | `{ contains? \| matches? \| regex?, timeoutMs? }` | `chat` | `assertChat` (`matches` is an alias of `contains`) |
| `pluginState` | `{ plugin?, query, args?, is, timeoutMs? }` | `pluginState` | `assertPluginState`, or `waitForPluginState` with `timeoutMs` |
| `container` | `{ pos, is?, count?, slots?, world? }` | `worldTruth` | `getContainer` |

Each clause may also be a **list** of clauses. `pos:` accepts `{x,y,z}`, `"x,y,z"`, an `anchors:`
name, or arithmetic — `"chest + $face"`, `"chest - up"`, `"0,64,0 + 1,0,0"` (operators must be
surrounded by spaces; offsets are face names or `dx,dy,dz`).

**`except:` — per-case overrides, always flagged.** Allowed, because reality sometimes demands it,
but never quiet: each entry needs a written `reason:`, it **replaces** the shared oracle for the
cases it names, and every affected case carries an `exception` field in `results.json` plus a loud
note in the report.

```yaml
except:
  - case: "face=down,neighbor=free"     # exact case id, or `when: { … }`
    reason: "MC-12345 — signs cannot attach to the underside; tracked upstream, not accepted"
    expect:
      - block: { pos: "chest + $face", absent: true }
```

**Static lints (run before anything boots).** Two ways a matrix can look like coverage and prove
nothing; both are reported on the console and carried in `results.json` under `lints`:

- **`vacuous-branch`** — an `expect:`/`except:` entry whose `when:` selects **0** generated cases
  (a typo'd dimension, a value that no longer exists, or cases a `pairwise` subset dropped). A
  branch nothing selects can never fail, so it judges nothing.
- **`dead-dimension`** — a dimension no expectation depends on: not named in any `when:`, not used
  as `$dim` in any expectation or authored assertion step. The run varies the input N ways and
  asserts the same thing every time, so the extra cases are theater. `environment`-bound
  dimensions are exempt (proving the *same* invariant across boots is the point).

**Verdicts** are `pass` (every expectation held) · `fail` (the steps ran, an expectation broke) ·
`error` (a step itself broke) · `skip`. An invariant the selected driver cannot evaluate — no
`worldTruth`, no connected agent — makes the case a **skip** (`INVARIANT_NOT_EVALUATED`), never a
pass: an oracle that never read the world has not judged anything.

**Watching a run live:** `--events <stdout|stderr|path>` emits the run as NDJSON
(`run-start`/`case-start`/`step-*`/`case-end`/`run-end`) for a live consumer — see
[`EVENTS.md`](./EVENTS.md).

## Validating an invariant: the lab controls

A green invariant proves nothing on its own — it might be too loose to fail, or aimed at the wrong
thing. `mc-test validate` runs **today's check against another commit's code**, which is what turns
an assertion into an oracle (spec §5):

```bash
# POSITIVE control — a known-good build must be green, or the invariant is too strict:
mc-test validate tests/mctest/placement.matrix.yml --against-commit HEAD \
        --build "./gradlew build -x test" --artifact build/libs/sut.jar --target paper-1.21.1

# NEGATIVE control — a known-bad commit must go red, on exactly the bad combinations:
mc-test validate tests/mctest/placement.matrix.yml --against-commit <mutant sha> --expect-fail \
        --expect-cases "held=block,neighbor=occupied" ...
```

It checks the sha out in a git worktree, builds **that** commit there, and runs the check from your
**working tree** against it — running the old commit's own tests against itself would prove nothing.
The worktree is removed afterwards (`--keep` retains it).

| Flag | Meaning |
|------|---------|
| `--against-commit <rev>` | the commit to judge (sha, tag, branch) |
| `--expect-fail` | negative control: the run MUST go red. Without it, the run must be GREEN |
| `--expect-cases "d=v,d=v"` | ...red on exactly the cases whose config matches, and no others |
| `--repo <path>` | repo holding the commit (default: cwd) |
| `--build "<cmd>"` | build command (default: detected — `gradlew build -x test` / `mvn package`) |
| `--artifact <jar>` | built SUT, relative to the worktree (default: detected in `build/libs`/`target`) |

Exit codes: **0** the control behaved as claimed · **1** it did not · **2** the control could not be
set up (unknown commit, no build, no jar). A control that *demonstrates* nothing fails: a run where
nothing executed, or a positive control with skipped cases, is `INCONCLUSIVE`, not green.

Keep every mutant you write — a bug that reached a test becomes a permanent negative control. See
[`tests/MUTANTS.md`](../tests/MUTANTS.md) for the convention (a labeled branch, one commit, the
expected-red cases recorded) and for this repo's worked example.

## Features: `mc-test/features.yml`

A project's **features**, what each one is **expected** to do, and **how** each expectation is tested, in one file
versioned with the code (commandcenter spec/50 §4.1). Command Center's Features pane reads and writes it; a Claude
session can map a project into it, but everything mapped starts `proposed`, and **only expectations a person
approved run**. Schema: `packages/protocol/schema/features.schema.json` (TypeBox source: `packages/protocol/src/features.ts`).

```yaml
version: 1
macros: playtest/macros              # where the project's .macro files are (for checking how: { macro })
run:
  as: Alice                          # the agent-owned actor every macro check runs as ({me}); default: the console
  setup: [{ macro: cast }]           # macros run once before the first expectation (as the console unless `as:`)
features:
  - id: org.membership               # stable; guide boxes cite expectation ids
    section: "2.3 Membership"        # the test guide's section number + name
    summary: Joining, inviting, kicking and leaving a faction.
    sources: [docs/TEST_GUIDE.md#2.3, docs/MACRO_TEST_GUIDE.md#2.3]
    setup: [{ macro: org.north }]    # run once before this feature's first macro check
    expectations:
      - id: org.membership.leader-only
        text: A plain member can't set the flag or the uniform, or withdraw.
        told: "Only the faction leader can do that"       # copied from en_us.json, never paraphrased
        how: { macro: member.leader-only, args: Bob }      # or { mctest: tests/x.mctest.yml } or { hand: "…" }
        state: approved                                    # proposed | approved
        approved: { by: user, on: 2026-10-12, sha: 4e1c0a2, hash: "sha256:…" }
        source: "MACRO_TEST_GUIDE §2.3 step 6"             # or "Claude: <why>" for a proposal
```

Paths are relative to the **project root** (the folder that holds `mc-test/`). An expectation's id should start with
its feature's.

**Approval pins.** `approved.hash` is `sha256:` + 16 hex digits of the expectation's `text`, `told` and `how` when it
was approved (`expectationHash` in `@mc-test/runner`; the Features pane writes it). If any of the three changes
afterwards — by a person or an agent — the pin no longer matches and `validate-features` fails until someone approves
it again: an approved expectation can't move quietly (spec/50 D4; an agent diff that edits one is a self-judging diff).

### `mc-test validate-features [mc-test/features.yml]`

| Rule | Checks |
|------|--------|
| `schema` | the file has the shape above (a file that doesn't is checked no further) |
| `unique-id` | every feature and expectation id appears once |
| `id-prefix` | *(warning)* an expectation's id starts with its feature's |
| `macro-call` | every `how: { macro, args }` and setup step names a macro that exists, with arguments that fit — checked by the agent core's own `GuideCheck` binder (`--calls`), so it's the rule `/m` itself applies |
| `macro-file` | the macro files parse |
| `mctest-file` | every `how: { mctest }` file exists and loads |
| `approved` | an approved expectation says who approved it and when, and its pin still matches |
| `guide-box` | with `--guide <md>[,<md>]`: in every section a feature covers, each box (`- [ ]`) cites an expectation with `<!-- expect: <id> -->`, every cited id exists, and every approved expectation has a box (spec/50 D5) |
| `told-lang` | *(warning)* each `told` can be found in the lang file (`src/main/resources/assets/*/lang/en_us.json`, or `--lang`) |

Options: `--guide <md>[,<md>]`, `--macros <dir>` (else the file's `macros:`), `--lang <json>`. Exit 1 on any error.
Macro calls need the agent core jar (`gradlew :core:jar` in `agents/`; or `MCTEST_AGENT_CORE_JAR`, or the
`publishToMavenLocal` copy); without it the check reports that it couldn't check, as an error, never a pass. The fixture
project `tests/fixtures/features-project` has a valid file and one broken file that fails each rule once.

### `mc-test run --features`

Runs the **approved** expectations, in the file's order:

- **macro** ones through `bench.runMacro`, judged by the runner (docs/MACROS.md §9), **on one boot per target** — state
  flows forward the way the test guide's does. The file's `run.setup` runs on the first case and a feature's `setup` on
  its first macro case, as setup steps (`-1:macro`, `-2:macro`, … — case mechanics); a setup that fails is an `error`
  there, and every later case it guards is skipped `SETUP_FAILED`;
- **by-hand** ones are counted skips (`BY_HAND`), listed as a to-do at the end; with **`--at-bench`** (a person is
  there) the run stops at each and asks in the terminal — passed, failed, or skip — and a macro's `pause` waits for them;
  their verdict is reported `judged_by: "person"`;
- **`.mctest`** ones run as their test file, in their own environment, after the sequence;
- **proposed** ones never run.

One `results.json` case per expectation (`<expectation id>@<target>`; a matrix test's cases carry its case id), with
`expectation`, `feature`, `section`, `how` and `judged_by`; the `--events` stream carries the same fields on
`case-start`.

```bash
mc-test run --features --target neoforge-1.21.1                 # boot the target from mc-test.yml
mc-test run --features --section 2.3 --agent ws://127.0.0.1:25571/mctp   # a bench server that's already up
mc-test run --features --at-bench --section 2.3                  # you're there: by-hand steps ask you
```

`--section` takes a section number (`2.3`; `2` takes all of 2.x), a section name, or a feature id (and its children);
`--expectation <id>` runs one. With **`--agent <url>`** nothing boots: the run uses the bench server's world as it is
(its actors, its banks) — how Command Center's Validate runs against a running bench server; `.mctest` expectations
are honest skips (`ATTACHED`) there, and `--agent-token` (or `MCTEST_AGENT_TOKEN`) answers an agent configured with a
token. A file with errors never runs. Proof on a real server: `node tests/e2e/run-features.mjs [boot|attach]`.

### `mc-test explore`: a bench as an Explore session's tools

Explore (commandcenter spec/50 D3, D8) has Claude drive one section live and write **notes**, never verdicts: what
matches an expectation, a new **proposal**, or a question for the person. `mc-test explore` is its tool surface: an
MCP server on stdio that the Claude session starts (`--mcp-config`), and that gives it nothing else.

```bash
mc-test explore --features mc-test/features.yml --section 2.6 --matrix mc-test/mc-test.yml --target playtest-1.21.1
mc-test explore --section 2.6 --agent ws://127.0.0.1:25571/mctp      # a bench that's already up, its world as it is
```

| Tool | Does |
|------|------|
| `macros` | The project's macros: name, parameters, description, checks. |
| `run_macro` | Runs one (`bench.runMacro`), judged by the runner as in a Validate run; answers with every step and what each check saw. |
| `observe` | Optionally one command, as the console or an actor, then everything a player was told for a few seconds. |
| `act`, `menu`, `spawn` | Drive an actor (`player.act`), read the menu it has open (`player.menu`), bring one in (`player.spawnFake`). |
| `note` | `matches` (it does what an expectation says: name its id) or `question`. Recorded in the session for Command Center to show. |
| `propose` | A new expectation in features.yml, always `state: proposed`, with the source `Claude (Explore): …`. |

`propose` is the only write: it adds one expectation (or a feature to hold it) at the end of the right list, touches no
other line, and refuses an id that exists, so it can't edit, approve or remove anything. Command Center starts the
session with mc-test's tools and read-only file tools only (no edits, no shell).

With `--matrix`/`--target` it boots the bench itself: a fresh world, the file's `run.setup` and the section's features'
`setup`, and a scratch macro folder added to `MCTEST_MACROS`. `observe` needs that folder: what a player is told is only
kept by the macro engine, so it runs a one-off macro there whose last line is a negated check on a text nobody is ever
told, and the check's window holds everything said. Attached (`--agent`), `observe` needs `--scratch <a folder in the
bench's MCTEST_MACROS>`. A tool called while the bench is still booting says so and asks to be called again. The bench
stops when the session ends.

## Capabilities & honest skips

A test (or step) declares `requires:`; the runner runs it only if the selected driver — plus
any co-selected agents — advertises every key. Otherwise it **skips with a reason** (never a
false pass). Keys: `chat`, `command`, `containerGui`, `clientScreens`, `screenshot`,
`rendering`, `worldInteraction`, `worldTruth`, `pluginState`, `fixtures`, `fakePlayers`, `typeText`, `pressKey`,
`testIdTags`, `benchMacros`. The headless bot advertises `chat/command/containerGui/typeText/pressKey`;
`server-bukkit` adds `worldTruth/pluginState/fixtures/chat/testIdTags` (and `fakePlayers` only
with a Carpet backend); `server-fabric` adds `fakePlayers` natively (`backend:"native"`, incl.
the `player.act` actor verbs). Put GUI assertions behind `containerGui`, server-truth behind
`pluginState`, etc., and the same file runs-or-honestly-skips across the matrix.

## Pitfalls

- **`assertPluginState` needs `expect`** — without it the step errors (a missing verdict would
  be a false green).
- **`assertChat` is a substring/regex match** on the chat stream; it does not prove server
  state. Pair it with `assertPluginState` to assert *real* state (the regions test does both) —
  a SUT can announce "Region loaded: Market" while activating something else entirely.
- **A matrix without an `expect:` is usually theater.** If every case asserts the same hard-coded
  thing, the dimensions changed the inputs and nothing changed the judgement; the `dead-dimension`
  lint says so. Write the oracle as a function of the config instead.
- **Old versions honestly skip** (`UNSUPPORTED_TARGET` / `VIA_BRIDGE_UNAVAILABLE`) in v1.0 —
  see [`ENVIRONMENTS.md`](./ENVIRONMENTS.md).
- Author **semantic** selectors; if a label is dynamic, have your SUT stamp a `testId`.

## Breadth-first player profiles

`mc-test crawl <profile.explore.yml> --target <id>` runs bounded player exploration alongside ordinary authored tests. Profile steps use explicit player names, finite command parameter variations, prerequisite predicates and optional checks. It exports evidence and replayable profiles without approving new feature expectations. The complete contract and runnable examples are in [PLAYER_EXPLORATION.md](./PLAYER_EXPLORATION.md).
