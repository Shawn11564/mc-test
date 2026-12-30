# mc-test-gradle — the JVM / IntelliJ front door

Run mc-test from Gradle (and natively from IntelliJ's Gradle tool window). Applying the
plugin to a Minecraft **plugin/mod** project gives you `./gradlew mcTest`, which builds the
SUT jar and runs your `.mctest.yml` tests against an **ephemeral, mc-test-owned** server,
emitting JUnit. It is a **thin front door over the Node runner** — the engine stays the
single source of truth; this plugin shells out to it with the freshly-built jar wired in.

## Apply

```kotlin
// settings.gradle.kts
pluginManagement { repositories { mavenLocal(); gradlePluginPortal() } }

// build.gradle.kts
plugins {
    java
    id("io.mctest.mc-test") version "0.1.0"
}
```

> Until the engine is published (the v1.0 distribution decision — see `docs/V1_PLAN.md`),
> resolve the plugin from `mavenLocal()` after `gradle -p gradle-plugin publishToMavenLocal`.

## Run

```bash
./gradlew mcTest                 # build the jar → boot an ephemeral server → run all tests
./gradlew mcTestPaper1204        # one generated task per configured target
```

In IntelliJ: open the Gradle tool window → `verification` → `mcTest` (gutter ▶ / run config).

## Clean up the workspace

mc-test provisions each run into an **ephemeral** env dir under `.mc-test/run/`; successful
envs are auto-removed and a startup sweep reclaims any orphans, so it stays bounded. To
reclaim it on demand:

```bash
./gradlew mcTestClean                  # remove finished/orphaned env dirs (leaves live runs alone)
./gradlew mcTestClean --dry-run        # report reclaimable space without deleting
./gradlew mcTestClean --all            # remove EVERY env dir (incl. reuse + live)
./gradlew mcTestClean --runtime        # also clear the shared runtime cache (~130 MB/build)
```

`mcTestClean` is a thin front door over `mc-test clean` (it honors the matrix's `workDir`/
`cacheDir`). See `docs/ENVIRONMENTS.md` §2.9–2.11 for the workspace + shared-runtime-cache model.

## Code coverage in IntelliJ

Give a target `coverage: { includes: ["your.package.*"] }` in `mc-test.yml` and `mcTest` measures which lines each
test case ran (JaCoCo on the server JVM; results.json carries the lines per case). Then:

```bash
./gradlew mcTestCoverageIde               # build/mc-test-report/coverage/intellij.exec
./gradlew mcTestCoverageIde --target fabric-1.21.1   # when the run had several coverage targets
```

and in IntelliJ: **Run › Show Coverage Data… › + ›** that file. The task builds the module's classes first and
re-keys the run's coverage onto them (`mc-test coverage export --ide`), because IntelliJ only shows coverage for the
exact bytes that ran — a Fabric mod's remapped jar never matches its `build/classes` as recorded. See
`docs/ENVIRONMENTS.md` (`coverage`).

## Feature maps (`features.yml`)

A project's `mc-test/features.yml` lists its features and their expectations (`docs/AUTHORING.md`, *Features*).
Two tasks front the CLI's features commands:

```bash
./gradlew mcTestValidateFeatures                          # mc-test validate-features mc-test/features.yml
./gradlew mcTestValidateFeatures --guide docs/GUIDE.md    # also guide boxes ↔ expectations, both ways (repeatable)
./gradlew mcTestValidateFeatures --features path/to/features.yml

./gradlew mcTestFeatures                                  # mc-test run --features: the APPROVED expectations, in order
./gradlew mcTestFeatures --section "2.1 Taking a ticket"  # one section
./gradlew mcTestFeatures --expectation tickets.take.told  # one feature / expectation
./gradlew mcTestFeatures --target neoforge-1.21.1         # target(s), repeatable; default mcTest.targets, else all
./gradlew mcTestFeatures --agent ws://127.0.0.1:25580/mctp   # a bench server that's already up (nothing boots)
```

Both also take their options as properties (`features`, `guides`; `features`, `targets`, `section`,
`expectation`, `agent`), e.g. `tasks.mcTestValidateFeatures { features.set(file("mc-test/features.yml")) }`.
`--guide` paths are relative to the features project root (the folder holding `mc-test/`), as on the CLI.

`mcTestFeatures` builds the jar and passes it with `--plugin`, like `mcTest`, along with `mcTest.matrix` and
`reportDir`; with `--agent` nothing boots, no jar is passed, `mcTest.targets` is not applied (an explicit
`--target` only names the bench), and the handshake token comes from `MCTEST_AGENT_TOKEN`. Both tasks fail the build when the CLI exits non-zero: a features file with errors fails
`mcTestValidateFeatures` and is refused by `mcTestFeatures` before anything boots. `--at-bench` is not offered: it
asks a person in the terminal, which a Gradle task doesn't have, so run `mc-test run --features --at-bench` directly.

## Continuous integration (build tests + host report on GitHub)

Scaffold a GitHub Actions workflow that builds your jar, runs your `.mctest.yml` tests across
the matrix on every push/PR, and publishes the HTML report (`mc-test-report/report.html`) as a
downloadable workflow artifact **and** to GitHub Pages:

```bash
./gradlew mcTestInitCi                    # writes .github/workflows/mc-test.yml (never overwrites)
./gradlew mcTestInitCi --standalone       # self-contained workflow (no reusable-workflow dependency)
./gradlew mcTestInitCi --agents "server-fabric server-neoforge"   # modded-server projects
```

To host on Pages (one-time): repo **Settings → Pages → Source: "GitHub Actions"**. The report is
always uploaded as an artifact regardless, so Pages is optional. `mcTestInitCi` is a thin front
door over `mc-test init-ci`. See **`docs/CI.md`** for the workflow inputs and the Pages setup.

## Configure

Everything has a convention; a project that follows the defaults needs no `mcTest { }` block.

```kotlin
mcTest {
    matrix.set(file("mc-test.yml"))          // default: mc-test.yml at the project root
    tests.from("src/mctest")                 // default: src/mctest/**/*.mctest.yml
    targets.set(listOf("paper-1.20.4"))      // default: empty → the whole matrix
    reportDir.set(layout.buildDirectory.dir("mc-test-report"))
    sutJarTask.set("jar")                    // "shadowJar" / "remapJar" for fat / mod jars
    nodeExecutable.set("node")               // the Node used to run the engine
    // runnerCli.set(file("…/dist/cli.js"))  // explicit; otherwise auto-detected
    addSpiDependency.set(true)               // auto compileOnly the agent-core SPI
    wireIntoCheck.set(false)                 // make `check` depend on mcTest
}
```

The SUT jar is wired from the build graph (`mcTest` `dependsOn` the jar task and passes its
output to the runner via `--plugin`), so **`mc-test.yml` never hand-references a jar path**.

## Server-truth SPI

To make `assertPluginState` / fixtures resolve against real plugin state, register the SPIs
(shipped in `io.mctest:mc-test-agent-core`, added as `compileOnly` automatically):

```java
getServer().getServicesManager().register(
    McTestStateProvider.class, new MyStateProvider(), this, ServicePriority.Normal);
getServer().getServicesManager().register(
    McTestFixtureProvider.class, new MyFixtureProvider(), this, ServicePriority.Normal);
```

See `examples/regions/plugin` (`RegionsStateProvider` / `RegionsFixtureProvider`) for a
complete example; `examples/regions/plugin-gradle` applies this plugin end-to-end.

## Editor autocomplete for `.mctest.yml`

Register the authoring schema (`packages/protocol/schema/mctest-stepfile.schema.json`, also
shipped in `@mc-test/protocol`) for `*.mctest.yml`:

- **Modeline (portable):** add to the top of a step file —
  `# yaml-language-server: $schema=<path-or-URL-to>/mctest-stepfile.schema.json`
- **IntelliJ:** Settings → Languages & Frameworks → Schemas → JSON Schema Mappings →
  map file pattern `*.mctest.yml` to the schema.

## Requirements & current limitations

- **Node on PATH** (or `nodeExecutable`), plus the `@mc-test/runner` engine. The plugin
  auto-detects the runner CLI (`node_modules/@mc-test/runner`, or the monorepo build). Fully
  automatic Node provisioning (a pinned toolchain) and resolving the engine as a published
  package land with the v1.0 distribution decision.
- **A jar-producing plugin applied first** (`java` / `java-library` / a mod loader plugin).
- **Deferred (stretch):** `mcTestWatch` warm/redeploy mode and a JUnit 5 `TestEngine` that
  surfaces each `(test × target)` cell in IntelliJ's test tree.
