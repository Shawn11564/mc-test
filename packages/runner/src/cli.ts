#!/usr/bin/env node
/**
 * `mc-test` CLI — `run`, `list`, `doctor`.
 *
 *   mc-test run <stepfile.mctest.yml> [more.mctest.yml ...] [--target <id>|all]
 *           [--matrix mc-test.yml] [--plugin built-sut.jar] [--out dir]
 *   mc-test list   [--matrix mc-test.yml]
 *   mc-test doctor [--matrix mc-test.yml] [--target <id>] [--strict]
 *
 * `doctor` is the pre-session preflight: it checks only the dependencies the SELECTED
 * targets need and exits non-zero with a remedy for each unmet one. `run` performs the
 * same preflight before booting (see `buildPreflight`), aborting only on failures that
 * make a truthful result impossible and letting the rest become honest skips.
 *
 * `--plugin` overrides each target's SUT jar with a build-graph artifact (used by
 * the Gradle front door so the freshly-built jar is tested without editing the
 * matrix). Multiple step files run as (test × target), aggregated into one JUnit.
 */
import { resolve, join, dirname, basename } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { PROTOCOL_VERSION, type Capabilities } from "@mc-test/protocol";
import { loadMatrix, findTarget, resolveWorld } from "./config/loadMatrix.js";
import { loadSteps } from "./config/loadSteps.js";
import { Runner, type ProvisionHandle, type TargetMeta, type AgentConn } from "./engine/Runner.js";
import { runMatrix, resolveConcurrency } from "./engine/runMatrix.js";
import { declaredCaseCount, expandMatrix } from "./engine/MatrixExpansion.js";
import { applyInvariants } from "./engine/Invariants.js";
import { lintMatrix, renderLints } from "./engine/MatrixLints.js";
import { needsDeferredViaBridge, HEADLESS_NATIVE_MC_RANGE } from "./engine/viaPreflight.js";
import { defaultRegistry, type DriverLaunchContext } from "./drivers/DriverRegistry.js";
import { findFreePort, type AgentSpec, type ModLoad } from "./provision/serverCommon.js";
import {
  ephemeralEnvName,
  reuseEnvName,
  resetReuseEnv,
  removeEnvDir,
  reliableRemove,
  sweepStaleEnvs,
  purgeWorkspace,
  dirSizeBytes,
} from "./provision/workspace.js";
import { provisionServer } from "./provision/provisionServer.js";
import { loaderFamily, type ModSpec } from "./provision/ModdedProvisioner.js";
import { resolveArtifact } from "./provision/sources.js";
import { resolveJavaForMc, resolveJdk, requiredJavaMajor, javaMajorOf } from "./provision/jdk.js";
import { resolveSpigotJar } from "./provision/buildtools.js";
import { writeJUnit } from "./report/JUnitReporter.js";
import {
  buildResultsReport,
  caseIdOf,
  toResultCase,
  writeResults,
  type ResultsReport,
} from "./report/ResultsReporter.js";
import { openEventStream, type EventDeclaredCase } from "./report/EventStream.js";
import { onPath, videoOptionOf } from "./report/video.js";
import { runValidation } from "./validate/Validate.js";
import { writeHtml } from "./report/HtmlReporter.js";
import { renderSkipMatrix } from "./report/SkipMatrix.js";
import { collectArtifacts } from "./report/Artifacts.js";
import {
  deriveNeeds,
  runPreflight,
  defaultProbe,
  formatReport,
  exitCode,
  blockingFailures,
  type DoctorReport,
} from "./doctor/Preflight.js";
import type { MatrixFile, MatrixTarget } from "./model/Target.js";
import type { TestResult } from "./model/result.js";
import { cmdDev, type DevHost } from "./dev/DevCli.js";
import { runOnDevSession, type DevRun } from "./dev/DevRun.js";
import { TargetCoverage, jacocoResource, resolveJacoco, type TargetCoverageReport } from "./coverage/Coverage.js";
import { createInterface } from "node:readline";
import {
  allExpectations,
  defaultFeaturesPath,
  featureInSection,
  formatProblem,
  loadFeatures,
  macroFolders,
  selectExpectations,
  validateFeatures,
} from "./features/Features.js";
import { planFeatureRun, setupGate, type FeatureRunPlan } from "./features/RunFeatures.js";
import type { ByHandVerdict, CaseRunOptions } from "./engine/Runner.js";
import { watchBench } from "./watch/Watch.js";
import { MctpClient } from "./drivers/MctpClient.js";
import { Session } from "./engine/Session.js";
import { runJudgedMacro } from "./engine/BenchMacros.js";
import { EXPLORE_INSTRUCTIONS, exploreTools } from "./explore/Explore.js";
import { serveMcp } from "./mcp/StdioMcp.js";
import { createHash } from "node:crypto";
import { loadExplorationProfile } from "./explore/Profile.js";
import { exploreBreadthFirst, attachExplorationCoverage } from "./explore/BreadthFirst.js";
import { openPlayerExploration } from "./explore/PlayerRuntime.js";
import { writeExplorationReport, explorationExitCode } from "./explore/ExplorationReporter.js";

/**
 * The capabilities the Bukkit server agent advertises (PROTOCOL.md §6.3:
 * serverPlugin → `worldTruth, pluginState, fixtures, fakePlayers, chat,
 * testIdTags`). Used to build the `AgentConn` the runner co-selects.
 */
const SERVER_BUKKIT_CAPABILITIES: Capabilities = {
  worldTruth: true,
  pluginState: true,
  fixtures: true,
  fakePlayers: true,
  chat: true,
  testIdTags: true,
  loader: ["paper", "spigot", "folia"],
};

/**
 * The capabilities the Fabric server-mod agent advertises (M5): the same
 * server-truth surface as the Bukkit agent (PROTOCOL.md §6.3: serverMod →
 * `worldTruth, pluginState, fixtures, fakePlayers, chat, testIdTags`), but for
 * the Fabric/NeoForge/Quilt **server** loaders. Its `fakePlayers` backend is
 * **native** (spec/41 tier 2: `backend:"native"` + the `player.act` verbs; no
 * Carpet needed — the live grant carries the detail). Used to build the
 * `AgentConn` the runner co-selects alongside a rendered-client (`inprocess`)
 * driver.
 */
const SERVER_FABRIC_CAPABILITIES: Capabilities = {
  worldTruth: true,
  pluginState: true,
  fixtures: true,
  fakePlayers: true,
  chat: true,
  testIdTags: true,
  // /macro and bench.runMacro (docs/MACROS.md, PROTOCOL.md §7.5): server-neoforge and server-fabric only.
  benchMacros: true,
  loader: ["fabric", "quilt"],
};

/**
 * The Forge / NeoForge server-mod truth agents (F5). Same server-truth surface as the
 * Fabric agent, but for a FORGE / NEOFORGE server. As of spec/42, `fakePlayers` is
 * native on both (the discard-connection join path needs no Carpet — the stale "no
 * Carpet backend" rationale died with server-fabric's port); the live grant carries
 * the `backend:"native"` / `persist` / `list` detail. Built and booted via the e2e
 * modded-server lane (ForgeGradle / NeoGradle build).
 */
const SERVER_FORGE_CAPABILITIES: Capabilities = {
  worldTruth: true,
  pluginState: true,
  fixtures: true,
  fakePlayers: true,
  chat: true,
  testIdTags: true,
  loader: ["forge"],
};

const SERVER_NEOFORGE_CAPABILITIES: Capabilities = {
  worldTruth: true,
  pluginState: true,
  fixtures: true,
  fakePlayers: true,
  chat: true,
  testIdTags: true,
  // /macro and bench.runMacro (docs/MACROS.md, PROTOCOL.md §7.5): server-neoforge and server-fabric only.
  benchMacros: true,
  loader: ["neoforge"],
};

/**
 * Monorepo root, derived from the runner's own location (…/packages/runner/dist/
 * cli.js → up 3). Built-in agent jar paths resolve from here so the runner finds
 * them regardless of the caller's CWD — e.g. when the Gradle front door invokes it
 * from a SUT project directory rather than the monorepo root.
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Known server agents: how to find their built jar (ROADMAP §4 / DRIVERS.md). */
const KNOWN_AGENTS: Record<string, { jarPath: string; advertised: Capabilities }> = {
  "server-bukkit": {
    jarPath: "agents/server-bukkit/build/libs/mc-test-agent-bukkit.jar",
    advertised: SERVER_BUKKIT_CAPABILITIES,
  },
  // M5: the Fabric server-mod truth agent (Loom build — acceptance-only in this
  // repo's CI; build-artifact `agent-server-fabric.jar`).
  "server-fabric": {
    jarPath: "agents/server-fabric/build/libs/agent-server-fabric.jar",
    advertised: SERVER_FABRIC_CAPABILITIES,
  },
  // F5: the Forge/NeoForge server-mod truth agents (ForgeGradle/NeoGradle build —
  // built and booted via the e2e modded-server lane; build-artifacts
  // `agent-server-{forge,neoforge}.jar`). A modded forge/neoforge SERVER row
  // co-selects one of these; absent its built jar the server-truth steps honestly
  // skip (the cost-1 `server` driver needs an agent).
  "server-forge": {
    jarPath: "agents/server-forge/build/libs/agent-server-forge.jar",
    advertised: SERVER_FORGE_CAPABILITIES,
  },
  "server-neoforge": {
    jarPath: "agents/server-neoforge/build/libs/agent-server-neoforge.jar",
    advertised: SERVER_NEOFORGE_CAPABILITIES,
  },
};

/**
 * Known **client** agents (M4 + M5): the in-game mod jar the in-process driver
 * injects into the rendered client. Built externally (Loom / ForgeGradle /
 * NeoGradle) — acceptance-only in this repo's CI (build-artifact
 * `agent-client-<loader>-<mc>.jar`, ENVIRONMENTS.md). The client agent is paired
 * implicitly by `driver: inprocess`; the loader is selected by which `client-*`
 * agent the target lists (default `client-fabric`).
 */
const KNOWN_CLIENT_AGENTS: Record<string, { jarPath: string }> = {
  "client-fabric": {
    jarPath: "agents/client-fabric/build/libs/agent-client-fabric.jar",
  },
  // M5 fan-out: Forge (MCP-SRG mappings) and NeoForge (Mojmap mappings) client shims.
  "client-forge": {
    jarPath: "agents/client-forge/build/libs/agent-client-forge.jar",
  },
  "client-neoforge": {
    jarPath: "agents/client-neoforge/build/libs/agent-client-neoforge.jar",
  },
};

interface Args {
  _: string[];
  flags: Record<string, string>;
}

/** Short flag aliases (`-j 4` ≡ `--concurrency 4`). */
const SHORT_FLAGS: Record<string, string> = { "-j": "concurrency", "-c": "concurrency" };

function parseArgs(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    // A flag's value never itself starts with `-` in this CLI (targets, paths,
    // dirs, numbers don't), so a following `-`/`--` token is the NEXT flag, not a
    // value — this lets `--all -j 4` parse `all=true` rather than eating `-j`.
    const takesValue = (next: string | undefined): next is string =>
      next !== undefined && !next.startsWith("-");
    if (/^--[\w-]+=/.test(a)) {
      // `--key=value`: the only way to give a value that starts with `-`.
      flags[a.slice(2, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
    } else if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (takesValue(next)) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else if (SHORT_FLAGS[a]) {
      const key = SHORT_FLAGS[a];
      const next = argv[i + 1];
      if (takesValue(next)) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else {
      _.push(a);
    }
  }
  return { _, flags };
}

function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/** Best-effort git commit of the project under test (cwd) — absent when not a git checkout. */
function currentSha(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8")
      .trim();
  } catch {
    return undefined;
  }
}

/** Resolve the configured **server** agents into install specs (M3). Client
 *  agents (M4) are launched by the in-process driver, not the provisioner, so
 *  they are skipped here. Unknown agent names throw with a clear message; a
 *  missing built jar is reported at boot. */
/**
 * Per-version agent variants (spec/42 Plan D): the modded server agents now emit
 * `agent-<variant>-<mc>.jar` (ENVIRONMENTS.md naming). When the table's un-versioned path is
 * absent, look for a variant next to it: the exact `-<mc>.jar` for the target's MC version wins;
 * with no MC to match, a SINGLE variant is unambiguous. A version-mismatched variant is never
 * silently substituted — the agent pins one MC and injecting the wrong one fails confusingly at
 * runtime, so the honest outcome is the existing missing-jar warn-and-drop (steps skip).
 */
function resolveVariantJar(builtIn: string, mc: string | undefined): string {
  if (existsSync(builtIn)) return builtIn;
  const dir = dirname(builtIn);
  if (!existsSync(dir)) return builtIn;
  const base = basename(builtIn, ".jar");
  const candidates = readdirSync(dir).filter((f) => f.startsWith(`${base}-`) && f.endsWith(".jar"));
  if (mc && candidates.includes(`${base}-${mc}.jar`)) return join(dir, `${base}-${mc}.jar`);
  if (!mc && candidates.length === 1) return join(dir, candidates[0]!);
  return builtIn;
}

function resolveAgentJars(target: MatrixTarget): { name: string; jarPath: string; advertised: Capabilities }[] {
  return (target.agents ?? [])
    .filter((name) => !(name in KNOWN_CLIENT_AGENTS))
    .map((name) => {
      const known = KNOWN_AGENTS[name];
      if (!known) {
        const known2 = [...Object.keys(KNOWN_AGENTS), ...Object.keys(KNOWN_CLIENT_AGENTS)].join(", ");
        throw new Error(`unknown agent '${name}' (target '${target.id}'); known: ${known2}`);
      }
      const override = target.agentSources?.[name]?.path;
      return {
        name,
        // A user-supplied override is CWD-relative; the built-in path is monorepo-relative.
        jarPath: override
          ? resolve(override)
          : resolveVariantJar(resolve(REPO_ROOT, known.jarPath), target.mc),
        advertised: known.advertised,
      };
    });
}

/**
 * Resolve the client-agent jar the in-process driver injects into the rendered
 * client (M4). Prefers a `client-*` agent named in `target.agents` (honoring a
 * `target.agentSources` path override); defaults to `client-fabric` for an
 * inprocess target. Returns an absolute jar path — built externally
 * (acceptance-only); a missing jar is reported when the driver launches.
 */
function resolveClientAgentJar(target: MatrixTarget): string {
  const named = (target.agents ?? []).find((name) => name in KNOWN_CLIENT_AGENTS) ?? "client-fabric";
  const known = KNOWN_CLIENT_AGENTS[named]!;
  const override = target.agentSources?.[named]?.path;
  return override ? resolve(override) : resolve(REPO_ROOT, known.jarPath);
}

/**
 * Build the in-process driver's launch context from an `inprocess` target (M4):
 * which MC/loader, the display backend, the SUT mod jars to inject, and the
 * client-agent jar. The Paper provisioner still boots the SERVER the client
 * connects to; the rendered client itself is launched by the driver via this
 * context. (For M4's no-boot CI this path is wired but not exercised.)
 */
async function buildLaunchContext(
  target: MatrixTarget,
  cacheDir: string,
  clientJavaPath?: string,
  filmable = false,
): Promise<DriverLaunchContext> {
  // `clientMods` (when given) states the CLIENT's set explicitly — the shape a
  // rendered-client-on-MODDED-SERVER row needs, where the two sides differ. Otherwise the
  // client gets `mods` as before. Either way every entry is RESOLVED (so a `modrinth:` dep
  // reaches the client too, rather than being silently dropped for having no local path —
  // which would leave the client missing a dependency the SUT needs to load at all).
  const source = target.clientMods ?? target.mods ?? [];
  const mods: string[] = [];
  for (const m of source) {
    mods.push(await resolveArtifact(m, cacheDir));
  }
  return {
    ...(target.mc ? { mc: target.mc } : {}),
    ...(target.loader ? { loader: target.loader } : {}),
    ...(target.loaderVersion ? { loaderVersion: target.loaderVersion } : {}),
    ...(target.display ? { display: target.display } : {}),
    ...(target.clientName ? { username: target.clientName } : {}),
    ...(target.windowSize ? { windowSize: target.windowSize } : {}),
    ...(filmable ? { filmable: true } : {}),
    ...(mods.length ? { mods } : {}),
    ...(clientJavaPath ? { javaPath: clientJavaPath } : {}),
    clientAgentJar: resolveClientAgentJar(target),
  };
}

/**
 * Resolve the `java` to launch a RENDERED client with. Unlike the server (which runs fine on a newer
 * host JDK), the client is pinned to its MC version's LWJGL build: MC ≤1.20.x ships LWJGL 3.3.1, which
 * SIGSEGVs on Java 21 ("Unsupported JNI version detected"), so a Forge 1.20.1 client MUST run on Java 17
 * while a 1.21.1 client wants Java 21. We therefore pick the EXACT LTS for the MC version
 * (`requiredJavaMajor`): reuse the host `java` when it already matches, else resolve/fetch that JDK.
 */
async function resolveClientJava(
  mc: string | undefined,
  prov: NonNullable<MatrixFile["provision"]>,
): Promise<string | undefined> {
  if (!mc) return undefined;
  const want = requiredJavaMajor(mc);
  if (javaMajorOf("java") === want) return "java";
  return resolveJdk(want, {
    cacheDir: expandHome(prov.cacheDir ?? "~/.mc-test/cache"),
    ...(prov.jdks ? { configured: prov.jdks } : {}),
    ...(prov.downloadJdks !== undefined ? { download: prov.downloadJdks } : {}),
    onLog: (line) => console.log(`  ${line}`),
  });
}

/** Resolved per-run env policy (CLI flags override matrix `provision`). */
interface RunOpts {
  /** Retain EVERY env dir, even successful ones (`--keep` / provision.keepWorkDir). */
  keep: boolean;
  /** Reuse one stable, reset-between-runs env dir per target (`--reuse` / provision.reuse). */
  reuse: boolean;
  /** Share libraries/cache/versions across runs of a build (item D; `--no-share` disables). */
  shareRuntime: boolean;
  /** Code coverage per target id, for targets with `coverage:` or under `--coverage` (spec/50 §4.3). */
  coverage?: Map<string, TargetCoverage>;
  /** `--video`: start rendered clients on a display they can be filmed from. */
  filmable?: boolean;
  /** Extra options for the server's JVM (a dev session's hot-swap agent). */
  jvmArgs?: string[];
  /** A dev session copies the installed, never-booted server dir here (its clean state). */
  beforeFirstBoot?: (instanceDir: string) => void;
}


/** `macros:` (one folder or several) → the `MCTEST_MACROS` value the server agent reads (docs/MACROS.md §2). */
function macrosEnv(target: MatrixTarget): Record<string, string> {
  const folders = target.macros === undefined ? [] : Array.isArray(target.macros) ? target.macros : [target.macros];
  if (!folders.length) return {};
  return { MCTEST_MACROS: folders.map((f) => resolve(f)).join(process.platform === "win32" ? ";" : ":") };
}

function buildProvision(
  matrix: MatrixFile,
  target: MatrixTarget,
  runOpts: RunOpts,
): () => Promise<ProvisionHandle> {
  const prov = matrix.provision ?? {};
  const bindHost = prov.bindHost ?? "127.0.0.1";
  const [from, to] = prov.portRange ?? [25700, 25899];
  const cacheDir = expandHome(prov.cacheDir ?? "~/.mc-test/cache");
  const workDir = prov.workDir ?? ".mc-test/run";
  // Retain the per-instance work dir on failure (default true) for log/artifact
  // triage. A retained failed env is BOUNDED: the NEXT run's startup sweep GCs it
  // once this runner's pid is dead (see sweepStaleEnvs), so it survives for same-run
  // triage without accumulating. On success the env is removed immediately.
  const keepOnFailure = prov.keepOnFailure ?? true;
  const world = resolveWorld(matrix, target);
  const worldSnapshotPath = world?.snapshot?.path ? resolve(world.snapshot.path) : undefined;
  const agentJars = resolveAgentJars(target);
  const coverage = runOpts.coverage?.get(target.id);

  return async () => {
    const leases: import("@mc-test/port-lease").PortLease[] = [];
    const reserve = async () => {
      const { leasePort } = await import("@mc-test/port-lease");
      const lease = await leasePort({ host: bindHost, from, to });
      leases.push(lease);
      return lease.port;
    };
    const release = () => { for (const lease of leases) lease.release(); };
    let activeCapture: Awaited<ReturnType<TargetCoverage["newBoot"]>> | undefined;
    let activeServer: Awaited<ReturnType<typeof provisionServer>> | undefined;
    try {
    const gamePort = await reserve();
    // Each agent gets its own MCTP port, distinct from the game port and each other.
    const agentSpecs: AgentSpec[] = [];
    for (const agent of agentJars) {
      // A co-selected agent whose built jar is absent (e.g. the acceptance-only
      // server-forge/neoforge shims not built in this lane) is DROPPED, not a hard
      // error — its capability-gated steps then honestly skip, and a `driver: server`
      // target with no agent left skips NO_SERVER_AGENT (never a false green).
      if (!existsSync(agent.jarPath)) {
        console.warn(`  ⚠ agent '${agent.name}' jar not built (${agent.jarPath}) — dropped; its steps will skip`);
        continue;
      }
      const agentPort = await reserve();
      agentSpecs.push({ name: agent.name, jarPath: agent.jarPath, port: agentPort });
    }
    // Ephemeral (default): a pid-suffixed dir the sweep can GC by dead-owner pid.
    // Reuse (rapid-dev): one stable dir per target, "reset" to a clean boot surface
    // (worlds/logs/SUT wiped, heavy libraries/cache/versions kept) before re-provisioning.
    const instanceDir = resolve(
      join(workDir, runOpts.reuse ? reuseEnvName(target.id) : ephemeralEnvName(target.id, gamePort)),
    );
    if (runOpts.reuse) resetReuseEnv(instanceDir, world?.levelName ?? "world");
    // Server family: a target with `server: { paper }` is Bukkit even if its `loader`
    // names a mod loader (the rendered-client rows host a Paper server + the regions
    // PLUGIN, and put the client mod elsewhere). Otherwise the loader decides — a
    // fabric/forge/neoforge target with no Paper server is a MODDED SERVER (F5).
    const serverIsBukkit = !!target.server?.paper || loaderFamily(target.loader) === "bukkit";
    // Bukkit → SUT plugins into plugins/; modded → SUT mods (incl. modrinth deps) into mods/.
    const resolvedPlugins: { path: string; as?: string }[] = [];
    const resolvedMods: ModSpec[] = [];
    if (serverIsBukkit) {
      for (const p of target.plugins ?? []) {
        resolvedPlugins.push({ path: await resolveArtifact(p, cacheDir), ...(p.as ? { as: p.as } : {}) });
      }
    } else {
      for (const m of target.mods ?? []) {
        resolvedMods.push({ path: await resolveArtifact(m, cacheDir), ...(m.as ? { as: m.as } : {}) });
      }
    }
    // Multi-JDK: legacy MC needs an older Java than the host (e.g. 1.8.x needs Java 8, not 21);
    // Forge 1.20.1 needs Java 17. Map mc → an acceptable Java major and resolve a matching JDK —
    // the host if it fits, else a configured/installed one, else a fetched Temurin. Resolved FIRST
    // so a Spigot build / loader installer reuses it.
    const javaPath = await resolveJavaForMc(target.mc, {
      cacheDir,
      ...(prov.jdks ? { configured: prov.jdks } : {}),
      ...(prov.downloadJdks !== undefined ? { download: prov.downloadJdks } : {}),
      onLog: (line) => console.log(`  ${line}`),
    });
    // Server jar / loader installer source.
    //  - Bukkit: explicit `server: { path|url, sha256 }` jar, or `server: { spigot }` (BuildTools),
    //    else the Paper-API path. Booted directly via `serverJar`.
    //  - Modded fabric: an explicit `server: { url|path, sha256 }` fabric-server-launch.jar
    //    (else the provisioner resolves it from the Fabric meta API by loaderVersion).
    //  - Modded forge/neoforge: a `loaderInstaller: { url|path }` installer override (else the
    //    provisioner resolves the installer from maven by loaderVersion).
    const serverSrc = target.server;
    let serverJar: string | undefined;
    let installerJar: string | undefined;
    if (serverSrc && (serverSrc.path || serverSrc.url)) {
      serverJar = await resolveArtifact(serverSrc, cacheDir);
    } else if (serverIsBukkit && serverSrc?.spigot) {
      serverJar = await resolveSpigotJar(serverSrc.spigot.version ?? target.mc, {
        cacheDir,
        javaPath,
        onLog: (line) => console.log(`  ${line}`),
      });
    }
    if (!serverIsBukkit && target.loaderInstaller && (target.loaderInstaller.path || target.loaderInstaller.url)) {
      installerJar = await resolveArtifact(target.loaderInstaller, cacheDir);
    }
    // Coverage (spec/50 §4.3): the JaCoCo agent rides on the server's JVM options, on its own port.
    const capture = coverage ? await coverage.newBoot() : undefined;
    activeCapture = capture;
    const jvmArgs = [...(target.jvmArgs ?? []), ...(runOpts.jvmArgs ?? []), ...(capture ? [capture.jvmArg] : [])];
    const env = macrosEnv(target);
    let server: Awaited<ReturnType<typeof provisionServer>>;
    try {
      server = await provisionServer({
        loader: target.loader,
        mc: target.mc,
        // The rendered-client rows name a mod loader but boot a PAPER server (server.paper); route by the
        // server family the CLI already resolved, not the client loader (else a fabric-client row would try
        // to provision a Fabric SERVER and fail on an undefined loaderVersion).
        serverIsBukkit,
        ...(target.loaderVersion ? { loaderVersion: target.loaderVersion } : {}),
        build: target.server?.paper?.build ?? "latest",
        ...(serverJar ? { serverJar } : {}),
        ...(installerJar ? { installerJar } : {}),
        javaPath,
        bindHost,
        gamePort,
        instanceDir,
        cacheDir,
        plugins: resolvedPlugins,
        mods: resolvedMods,
        ...(agentSpecs.length ? { agents: agentSpecs } : {}),
        ...(worldSnapshotPath ? { worldSnapshotPath } : {}),
        ...(world?.levelName ? { levelName: world.levelName } : {}),
        ...(target.serverProps ? { serverProps: target.serverProps } : {}),
        ...(target.ops ? { ops: target.ops } : {}),
        ...(target.timeoutSec ? { bootTimeoutMs: target.timeoutSec * 1000 } : {}),
        eulaAccepted: prov.eulaAccepted ?? false,
        ...(target.expectMods ? { expectModIds: target.expectMods } : {}),
        shareRuntime: runOpts.shareRuntime,
        ...(jvmArgs.length ? { jvmArgs } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(runOpts.beforeFirstBoot ? { beforeFirstBoot: runOpts.beforeFirstBoot } : {}),
        onLog: () => {},
      });
      activeServer = server;
    } catch (err) {
      capture?.release();
      throw err;
    }
    if (coverage && capture) {
      // Startup's hits are the boot's own; the SUT's jars (and the agents') supply the classes that never load.
      await coverage.afterBoot(capture);
      coverage.addJars([
        ...resolvedPlugins.map((p) => p.path),
        ...resolvedMods.map((m) => m.path),
        ...agentSpecs.map((a) => a.jarPath),
      ]);
    }
    // Boot-log gate (F5): a target that DECLARED `expectMods` fails if the loader did not
    // load one (a hard `MOD_NOT_LOADED`). Without `expectMods` the modLoad signal is purely
    // informational (surfaced on the result). The MCTP `mod.loaded` assertion stays primary.
    if (target.expectMods?.length && server.modLoad && server.modLoad.missing.length) {
      await server.stop().catch(() => {});
      throw new Error(
        `MOD_NOT_LOADED: ${server.modLoad.missing.join(", ")} not found in the ${target.loader} boot log`,
      );
    }
    // Pair each resolved endpoint with the agent's advertised caps → AgentConn.
    const agentKind = serverIsBukkit ? "serverPlugin" : "serverMod";
    const agentConns: AgentConn[] = server.agentEndpoints.map((ep) => {
      const known = agentJars.find((a) => a.name === ep.name);
      return { url: ep.url, advertised: known?.advertised ?? SERVER_BUKKIT_CAPABILITIES, kind: agentKind };
    });
    return {
      host: server.host,
      port: server.port,
      logPath: server.logPath,
      ...(agentConns.length ? { agents: agentConns } : {}),
      ...(server.modLoad ? { modLoad: server.modLoad } : {}),
      server: { control: server.control, installed: server.installed, instanceDir: server.instanceDir },
      ...(coverage && capture ? { coverage: { afterCase: (caseId: string) => coverage.afterCase(capture, caseId) } } : {}),
      stop: async () => {
        // What ran after the last case is the teardown's, dumped before the agent goes away.
        try {
          if (coverage && capture) await coverage.beforeStop(capture);
        } finally {
          try { await server.stop(); }
          finally { capture?.release(); release(); }
        }
      },
      cleanup: async (failed: boolean) => {
        // Reuse keeps its stable dir for next run (it is reset, not removed). --keep
        // retains every env for inspection. keepOnFailure retains a FAILED env for
        // same-run triage — the next run's sweep reclaims it once this pid is dead.
        if (runOpts.reuse || runOpts.keep || (failed && keepOnFailure)) return;
        // removeEnvDir unlinks any shared-runtime junctions first (so the shared cache
        // is never followed), then backs off long enough to outlast Paper's slow
        // post-exit handle release on Windows. If it still can't delete, SURFACE the
        // leak — the next run's startup sweep reclaims it once this pid exits.
        if (!removeEnvDir(server.instanceDir)) {
          console.warn(`  ⚠ env dir still held, left for next-run sweep: ${server.instanceDir}`);
        }
      },
    };
    } catch (error) {
      try { await activeServer?.stop(); }
      finally { activeCapture?.release(); release(); }
      throw error;
    }
  };
}

function printResult(result: TestResult): void {
  // Emit the whole per-target block in ONE console.log so it stays contiguous
  // even when targets run concurrently (--concurrency > 1) and finish interleaved.
  const icon = result.outcome === "passed" ? "✓" : result.outcome === "skipped" ? "○" : "✗";
  const lines: string[] = [
    `\n${icon} ${result.name} [${result.target}] — ${result.outcome.toUpperCase()} (${(result.durationMs / 1000).toFixed(1)}s, driver=${result.driver ?? "none"})`,
  ];
  for (const note of result.notes ?? []) lines.push(`  ${note}`);
  for (const s of result.steps) {
    const si = s.outcome === "passed" ? "  ✓" : s.outcome === "skipped" ? "  ○" : "  ✗";
    if (s.outcome === "skipped" && s.skip) {
      lines.push(`${si} ${s.verb}: SKIPPED ${s.skip.reason} unmet=[${s.skip.unmet.join(",")}]`);
    } else if (s.outcome === "failed") {
      lines.push(`${si} ${s.verb}: FAILED ${s.error?.reason ?? ""} ${s.error?.message ?? ""}`);
    } else {
      lines.push(`${si} ${s.verb}${s.detail ? `: ${s.detail}` : ""}`);
    }
  }
  if (result.skip) lines.push(`  → skipped: ${result.skip.message}`);
  if (result.failure) lines.push(`  → failure: ${result.failure.message}`);
  console.log(lines.join("\n"));
}

/** Build the `TargetMeta` for one matrix row (driver pin + inprocess launch ctx). */
async function targetMetaFor(
  target: MatrixTarget,
  cacheDir: string,
  clientJavaPath?: string,
  filmable = false,
): Promise<TargetMeta> {
  // An `inprocess` target launches a rendered client: thread a launch context
  // (mc/loader/display, SUT mods, client-agent jar, the MC-matched client JDK) to
  // the driver. The server is still provisioned (M3 wiring intact) for the client to
  // connect to and for any co-listed server agent (pluginState).
  return {
    target: target.id,
    loader: target.loader,
    mc: target.mc,
    ...(target.driver && target.driver !== "auto" ? { driverPin: target.driver } : {}),
    ...(target.driver === "inprocess"
      ? { launch: await buildLaunchContext(target, cacheDir, clientJavaPath, filmable) }
      : {}),
  };
}

/**
 * Honest preflight (F2, native old-version support). The headless bot speaks its advertised
 * `mcVersionRange` NATIVELY (Mineflayer + minecraft-data), so an in-range target — including
 * old versions like 1.8.9 — connects DIRECTLY; `via` is advisory and needs no proxy. We only
 * honest-skip here when a `via: true` target's `mc` is OUTSIDE the native range: that genuinely
 * needs ViaProxy protocol bridging, a deferred v2 follow-on, so emit a precise reason
 * (`VIA_BRIDGE_UNAVAILABLE`) instead of a dubious pass. An out-of-range target WITHOUT `via` is
 * skipped by capability negotiation (`NO_COMPATIBLE_DRIVER`, unmet `mcVersionRange`). Returns a
 * skipped `TestResult`, or undefined to run.
 */
function preflightSkip(test: ReturnType<typeof loadSteps>, target: MatrixTarget): TestResult | undefined {
  if (needsDeferredViaBridge(target)) {
    const message =
      `via:true target '${target.id}' (mc ${target.mc}) skipped: its version is outside the headless ` +
      `bot's native range (${HEADLESS_NATIVE_MC_RANGE}), so it needs ViaProxy protocol bridging — a ` +
      `deferred v2 follow-on. In-range versions (incl. legacy like 1.8.9) connect directly with no proxy; ` +
      `pair them with a plugin-capable 'server: { url|path, sha256 }'. Skipping with a precise reason ` +
      `rather than a dubious pass — see docs/ENVIRONMENTS.md (version spanning).`;
    return {
      name: test.name,
      target: target.id,
      ...(target.loader ? { loader: target.loader } : {}),
      ...(target.mc ? { mc: target.mc } : {}),
      outcome: "skipped",
      durationMs: 0,
      steps: [],
      skip: { category: "environment", reason: "VIA_BRIDGE_UNAVAILABLE", unmet: [], message },
      systemOut: message,
    };
  }
  const renderedLoader = renderedLoaderSkip(target);
  if (renderedLoader) {
    return {
      name: test.name,
      target: target.id,
      ...(target.loader ? { loader: target.loader } : {}),
      ...(target.mc ? { mc: target.mc } : {}),
      outcome: "skipped",
      durationMs: 0,
      steps: [],
      skip: { category: "environment", reason: "UNSUPPORTED_TARGET", unmet: [], message: renderedLoader },
      systemOut: renderedLoader,
    };
  }
  return undefined;
}

/** Loaders whose rendered-client launch needs the loader installer (Forge family). */
const MODULAR_RENDERED_LOADERS = ["forge", "neoforge"];

/**
 * F4 honest skip: a `driver: inprocess` target on a modular loader (forge/neoforge)
 * needs the loader installer to run on a GL-capable host (CI-gated). Unless opted in
 * via `MC_TEST_RENDERED_LOADERS=<loader>`, honest-skip BEFORE provisioning — so we
 * neither boot a server for a client we won't launch nor emit a false RED offline,
 * and never a false green. Fabric/Quilt are fully implemented (F3) and never skip
 * here. Returns the skip message, or undefined to run. (The in-process provisioner
 * is the matching safety net if this is bypassed; both use reason UNSUPPORTED_TARGET.)
 */
function renderedLoaderSkip(target: MatrixTarget): string | undefined {
  const loader = (target.loader ?? "").toLowerCase();
  if (target.driver !== "inprocess" || !MODULAR_RENDERED_LOADERS.includes(loader)) return undefined;
  const optedIn = (process.env["MC_TEST_RENDERED_LOADERS"] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes(loader);
  if (optedIn) return undefined; // run for real on the opted-in capable host
  return (
    `inprocess target '${target.id}' (${loader} ${target.mc}) skipped: the ${loader} rendered-client ` +
    `launch is CI-gated — it needs the ${loader} installer to run on a GL-capable host. Enable on a ` +
    `capable runner with MC_TEST_RENDERED_LOADERS=${loader}. Honest-skip (never a false green) — see docs/DRIVERS.md.`
  );
}

/** Run one target and print its per-test result. */
async function runOneTarget(
  runner: Runner,
  matrix: MatrixFile,
  target: MatrixTarget,
  test: ReturnType<typeof loadSteps>,
  outDir: string,
  runOpts: RunOpts,
): Promise<TestResult> {
  const pre = preflightSkip(test, target);
  if (pre) {
    console.log(`Running '${test.name}' against target '${target.id}' (${target.loader} ${target.mc}, via)…`);
    printResult(pre);
    return pre;
  }
  console.log(`Running '${test.name}' against target '${target.id}' (${target.loader} ${target.mc})…`);
  // A rendered (inprocess) client is pinned to its MC version's JDK (LWJGL compat); resolve it up front
  // so the driver launches the client with the right `java` (headless targets need nothing here).
  const clientJavaPath =
    target.driver === "inprocess" ? await resolveClientJava(target.mc, matrix.provision ?? {}) : undefined;
  // `outDir` lets the screenshot verb persist PNGs + seed/diff baselines under it.
  const meta = await targetMetaFor(target, expandHome(matrix.provision?.cacheDir ?? "~/.mc-test/cache"), clientJavaPath, runOpts.filmable);
  const result = await runner.runTarget(test, meta, buildProvision(matrix, target, runOpts), target.clientName ?? "Tester", outDir);
  if (test.matrixCase) {
    result.matrixCase = {
      id: test.matrixCase.id,
      config: test.matrixCase.config,
      coverage: test.matrixCase.coverage,
      environmentKey: test.matrixCase.environmentKey,
    };
  }
  printResult(result);
  return result;
}

/**
 * The case ids + configs a run intends to produce, for `run-start` (spec §6). The
 * ids are built with the same `caseIdOf` the report uses, so a live view and
 * `results.json` name the same cases.
 */
function declaredUniverse(
  jobs: { target: MatrixTarget; test: ReturnType<typeof loadSteps> }[],
): EventDeclaredCase[] {
  return jobs.map(({ target, test }) => ({
    id: caseIdOf(test.name, target.id, test.matrixCase?.id),
    config: {
      target: target.id,
      ...(test.matrixCase?.config ?? {}),
      ...(target.loader ? { loader: target.loader } : {}),
      ...(target.mc ? { mc: target.mc } : {}),
    },
  }));
}

/** Run one environment-variant group under a single server/driver boot. */
async function runTargetGroup(
  runner: Runner,
  matrix: MatrixFile,
  target: MatrixTarget,
  tests: ReturnType<typeof loadSteps>[],
  outDir: string,
  runOpts: RunOpts,
  caseOptions: CaseRunOptions = {},
): Promise<TestResult[]> {
  const skipped: TestResult[] = [];
  const runnable: ReturnType<typeof loadSteps>[] = [];
  for (const test of tests) {
    const pre = preflightSkip(test, target);
    if (pre) {
      if (test.matrixCase) pre.matrixCase = {
        id: test.matrixCase.id,
        config: test.matrixCase.config,
        coverage: test.matrixCase.coverage,
        environmentKey: test.matrixCase.environmentKey,
      };
      skipped.push(pre);
      printResult(pre);
    } else {
      runnable.push(test);
    }
  }
  if (!runnable.length) return skipped;
  console.log(`Running ${runnable.length} case(s) against target '${target.id}' (${target.loader} ${target.mc}) in one environment boot…`);
  const clientJavaPath =
    target.driver === "inprocess" ? await resolveClientJava(target.mc, matrix.provision ?? {}) : undefined;
  const meta = await targetMetaFor(target, expandHome(matrix.provision?.cacheDir ?? "~/.mc-test/cache"), clientJavaPath, runOpts.filmable);
  const results = await runner.runTargetCases(
    runnable,
    meta,
    buildProvision(matrix, target, runOpts),
    target.clientName ?? "Tester",
    outDir,
    caseOptions,
  );
  for (const result of results) printResult(result);
  return [...skipped, ...results];
}

/** A features run, checked and planned before anything boots (`mc-test run --features`, spec/50 §4.2). */
interface FeatureRun {
  plan: FeatureRunPlan;
  /** By-hand expectations, for the to-do list at the end. */
  byHand: Array<{ id: string; instruction: string }>;
}

/** A case `--agent` can't run (it boots its own environment): an honest skip, announced like any other. */
function attachedSkip(test: ReturnType<typeof loadSteps>, target: string, message: string): TestResult {
  return {
    name: test.name,
    target,
    outcome: "skipped",
    durationMs: 0,
    steps: [],
    skip: { category: "environment", reason: "ATTACHED", unmet: [], message },
    ...(test.expectation ? { expectation: test.expectation } : {}),
    ...(test.matrixCase
      ? {
          matrixCase: {
            id: test.matrixCase.id,
            config: test.matrixCase.config,
            coverage: test.matrixCase.coverage,
            environmentKey: test.matrixCase.environmentKey,
          },
        }
      : {}),
  };
}

/** Load, check and plan `--features`: a file with errors never runs (it's the source of truth). */
async function prepareFeatureRun(args: Args): Promise<FeatureRun | number> {
  const flag = args.flags["features"];
  const path = resolve(flag && flag !== "true" ? flag : defaultFeaturesPath());
  if (!existsSync(path)) {
    console.error(`no features file at ${path} (mc-test/features.yml, or --features <path>)`);
    return 2;
  }
  const loaded = loadFeatures(path);
  const problems = await validateFeatures(loaded, { macros: listFlag(args, "macros") });
  for (const problem of problems) (problem.severity === "error" ? console.error : console.warn)(formatProblem(problem));
  if (problems.some((problem) => problem.severity === "error")) {
    console.error(`\n${path} has errors — fix them first (mc-test validate-features).`);
    return 2;
  }
  const { selected, proposed } = selectExpectations(loaded.file, {
    ...(args.flags["section"] && args.flags["section"] !== "true" ? { section: args.flags["section"] } : {}),
    ...(args.flags["expectation"] && args.flags["expectation"] !== "true" ? { expectation: args.flags["expectation"] } : {}),
  });
  if (!selected.length) {
    console.error(
      `nothing approved to run in ${path}${proposed ? ` — ${proposed} proposed expectation(s): only approved ones run` : ""}`,
    );
    return 2;
  }
  const kinds = (k: string) => selected.filter((s) => s.kind === k).length;
  console.log(
    `Features: ${selected.length} approved expectation(s) — ${kinds("macro")} macro, ${kinds("mctest")} .mctest, ` +
      `${kinds("hand")} by hand${proposed ? `; ${proposed} proposed not run (approve them first)` : ""}.`,
  );
  return {
    plan: planFeatureRun(loaded, selected),
    byHand: selected.flatMap((s) => ("hand" in s.expectation.how ? [{ id: s.expectation.id, instruction: s.expectation.how.hand }] : [])),
  };
}

/** A comma-separated flag as a list (`--guide a.md,b.md`). */
function listFlag(args: Args, name: string): string[] {
  const v = args.flags[name];
  return v && v !== "true" ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * `--at-bench`: a person is there. By-hand cases ask them, one at a time, in
 * this terminal; a macro's `pause` waits for them. Without a terminal there is
 * nobody to ask: the case stays a skip (spec/50 D6: never hang).
 */
function benchPrompts(): { byHand: NonNullable<CaseRunOptions["onByHand"]>; pause: (p: { caseId: string; where: string; step: { text: string } }) => Promise<boolean> } {
  let queue: Promise<unknown> = Promise.resolve();
  const ask = (question: string): Promise<string> => {
    const next = queue.then(
      () =>
        new Promise<string>((resolveAnswer) => {
          if (!process.stdin.isTTY) {
            console.warn("  ⚠ --at-bench needs a terminal to ask in; treating this one as not done");
            resolveAnswer("");
            return;
          }
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          rl.question(question, (answer) => {
            rl.close();
            resolveAnswer(answer.trim().toLowerCase());
          });
        }),
    );
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    byHand: async ({ caseId, instruction }): Promise<ByHandVerdict> => {
      const answer = await ask(`\n✋ By hand — ${caseId}\n   ${instruction}\n   [p]assed / [f]ailed / [s]kip: `);
      if (answer.startsWith("p")) return { status: "pass" };
      if (answer.startsWith("f")) {
        const note = await ask("   What happened instead? ");
        return { status: "fail", ...(note ? { note } : {}) };
      }
      return { status: "skip", note: "not done at the bench" };
    },
    pause: async ({ caseId, where, step }) => {
      const answer = await ask(
        `\n⏸ ${caseId} paused at ${where}: ${step.text.replace(/^pause\s*/, "")}\n   Do it in game, then press Enter (or s to stop): `,
      );
      return !answer.startsWith("s");
    },
  };
}

/** What an attached bench agent is asked for (its live grant decides): the server agent's surface. */
const ATTACHED_AGENT_CAPABILITIES: Capabilities = {
  worldTruth: true,
  pluginState: true,
  fixtures: true,
  fakePlayers: true,
  chat: true,
  benchMacros: true,
};

async function cmdRun(args: Args, dev?: DevRun): Promise<number> {
  const featureRun = args.flags["features"] !== undefined ? await prepareFeatureRun(args) : undefined;
  if (typeof featureRun === "number") return featureRun;
  const stepFiles = args._.slice(1);
  if (!featureRun && stepFiles.length === 0) {
    console.error(
      "usage: mc-test run <stepfile.mctest.yml> [more.mctest.yml ...] [--target <id>|all] [--matrix mc-test.yml] [--plugin built-sut.jar] [--out dir] [--concurrency N|auto] [--keep] [--reuse] [--no-share]\n" +
        "       mc-test run --features [mc-test/features.yml] [--section <s>] [--expectation <id>] [--at-bench] [--agent ws://host:port/mctp] …",
    );
    return 2;
  }
  // `--agent <url>`: run against a bench server that's already up (its world, its state) instead of booting one.
  const attachUrl = args.flags["agent"] && args.flags["agent"] !== "true" ? args.flags["agent"] : undefined;
  const matrixPath = resolve(args.flags["matrix"] ?? "mc-test.yml");
  if (!dev && !attachUrl && !existsSync(matrixPath)) {
    console.error(`matrix file not found: ${matrixPath} (pass --matrix, or --agent to use a running server)`);
    return 2;
  }
  const matrix: MatrixFile = dev
    ? { version: 1, targets: [dev.target] }
    : attachUrl
    ? { version: 1, targets: [{ id: args.flags["target"] && args.flags["target"] !== "true" ? args.flags["target"] : "bench", loader: "vanilla", mc: "" }] }
    : loadMatrix(matrixPath);

  // Target selection: a single `--target <id>`, or the WHOLE matrix when
  // `--target all` / `--all` is given (ROADMAP §6.3 — author once, run across the
  // matrix, aggregate into one JUnit + a skip matrix).
  const targetSel = args.flags["target"];
  const runAll = args.flags["all"] === "true" || targetSel === "all" || targetSel === undefined;
  let targets: MatrixTarget[];
  if (runAll) {
    targets = matrix.targets;
    if (targetSel === undefined) {
      console.log(`No --target given → running the whole matrix (${targets.length} targets). Pass --target <id[,id...]> for a subset.`);
    }
  } else {
    // Accept a single id or a comma-separated subset (the Gradle front door passes
    // its configured `targets` this way).
    const ids = targetSel!.split(",").map((s) => s.trim()).filter(Boolean);
    targets = [];
    for (const id of ids) {
      const target = findTarget(matrix, id);
      if (!target) {
        console.error(`target '${id}' not found in ${matrixPath}`);
        return 2;
      }
      targets.push(target);
    }
  }

  // --plugin <jar>: override each target's SUT with a build-graph artifact (the
  // Gradle front door passes the freshly-built jar so it is tested without
  // hand-editing mc-test.yml; `validate --against-commit` passes the jar it built
  // out of the worktree, which is the whole mechanism of the §5 lab controls).
  //
  // Where it lands depends on the target's SERVER family, exactly as provisioning
  // decides it (cli.ts ~:396): a Bukkit server takes the jar as its only plugin; a
  // MODDED server takes it as a mod. Overriding only `plugins` was silently wrong
  // for a modded target — the jar went to a folder nothing reads while the target's
  // own `mods:` path kept pointing at the working tree, so a negative control would
  // build the mutant and then test HEAD, and report green.
  //
  // On a modded target the override replaces the LOCAL (`path:`) mod entries only:
  // those are what a project builds, while `url:`/`modrinth:` entries are the
  // dependencies the SUT needs to load at all (fabric-api and friends). Dropping
  // those would replace "test the mutant" with "watch the loader fail".
  const pluginOverride = args.flags["plugin"] ? resolve(args.flags["plugin"]) : undefined;
  if (pluginOverride) {
    if (!existsSync(pluginOverride)) {
      console.error(`--plugin jar not found: ${pluginOverride} (build the SUT first)`);
      return 2;
    }
    targets = targets.map((t) => {
      if (!!t.server?.paper || loaderFamily(t.loader) === "bukkit") {
        return { ...t, plugins: [{ path: pluginOverride }] };
      }
      const dependencies = (t.mods ?? []).filter((m) => !m.path);
      const sut = (t.mods ?? []).find((m) => m.path);
      return {
        ...t,
        mods: [{ path: pluginOverride, ...(sut?.as ? { as: sut.as } : {}) }, ...dependencies],
      };
    });
  }

  // ── Preflight: check the session's dependencies BEFORE booting anything ──────
  // Runs on every session so a missing JDK or a full disk fails in a second with a
  // remedy, not four minutes into a boot with an unrelated-looking error. Only
  // BLOCKING failures abort (nothing truthful could come of the run); an unbuilt
  // agent jar or an absent display is left to degrade into an honest skip, which is
  // the whole point of capability negotiation. `--strict-preflight` refuses to run a
  // degraded session at all; `--no-preflight` opts out.
  if (args.flags["no-preflight"] !== "true" && !attachUrl && !dev) {
    const strictPre = args.flags["strict-preflight"] === "true";
    const report = await buildPreflight({
      matrixPath,
      targets,
      workDir: resolve(matrix.provision?.workDir ?? ".mc-test/run"),
    });
    const blocking = blockingFailures(report);
    const notable = report.checks.filter((c) => c.status !== "ok");
    if (blocking.length > 0 || (strictPre && notable.some((c) => c.status === "fail"))) {
      console.error(`\nPreflight failed — not booting:\n`);
      console.error(formatReport(report, { strict: strictPre }));
      console.error(`\n(re-check with \`mc-test doctor\`; bypass with --no-preflight)`);
      return 2;
    }
    if (notable.length > 0) {
      console.log("Preflight warnings (the affected steps will honestly skip):");
      for (const c of notable) {
        console.log(`  ${c.status === "warn" ? "!" : "✗"} ${c.label}: ${c.detail}`);
        if (c.remedy) console.log(`      → ${c.remedy}`);
      }
      console.log("");
    }
  }

  // A features run's `.mctest` expectations are test files like any other, named by their expectation.
  const tests = [...stepFiles.map((f) => loadSteps(resolve(f))), ...(featureRun?.plan.mctest.map((m) => m.test) ?? [])];
  const outDir = resolve(args.flags["out"] ?? "mc-test-report");
  // `--events` (bare/`stdout` → stdout, `stderr`, or a file path): the NDJSON run
  // stream a live consumer animates (spec §6, docs/EVENTS.md).
  const events = openEventStream(args.flags["events"]);
  const atBench = args.flags["at-bench"] === "true";
  const bench = atBench ? benchPrompts() : undefined;
  let video: ReturnType<typeof videoOptionOf>;
  try {
    video = videoOptionOf(args.flags["video"], process.env, onPath);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const runner = new Runner(dev?.registry ?? defaultRegistry(), events, {
    ...(bench ? { onMacroPause: bench.pause } : {}),
    ...(video ? { video } : {}),
  });
  const caseOptions: CaseRunOptions = {
    ...(featureRun ? { gate: setupGate(featureRun.plan) } : {}),
    ...(bench ? { onByHand: bench.byHand } : {}),
  };

  // Env policy: CLI flags win over matrix `provision`. `--keep` retains every env for
  // inspection; `--reuse` iterates against one stable, reset-between-runs dir per
  // target (rapid dev); `--no-share` disables the per-version runtime cache (item D).
  // Defaults: clean each env after its run, sharing the heavy regenerables across runs.
  const prov = matrix.provision ?? {};
  const runOpts: RunOpts = {
    keep: args.flags["keep"] === "true" || prov.keepWorkDir === true,
    reuse: args.flags["reuse"] === "true" || prov.reuse === true,
    shareRuntime: args.flags["no-share"] !== "true" && prov.shareRuntime !== false,
    ...(video ? { filmable: true } : {}),
  };
  // Code coverage (spec/50 §4.3): a target's `coverage: { includes, excludes? }`, or `--coverage <a.*,b.*>` for every target.
  const coverageFlag = args.flags["coverage"];
  if (coverageFlag === "true") {
    console.error("--coverage needs the classes to measure, e.g. --coverage dev.mrshawn.mapfactions.*");
    return 2;
  }
  const coverageTargets = (dev ? [] : targets).flatMap((t) => {
    const includes = coverageFlag
      ? coverageFlag.split(/[,:]/).map((s) => s.trim()).filter(Boolean)
      : t.coverage?.includes ?? [];
    // A target's own excludes (test code) still hold under --coverage: the classes it names are never product code.
    const excludes = t.coverage?.excludes ?? [];
    return includes.length ? [{ target: t, includes, excludes }] : [];
  });
  if (coverageTargets.length) {
    const cacheDir = expandHome(prov.cacheDir ?? "~/.mc-test/cache");
    const jars = await resolveJacoco(cacheDir);
    runOpts.coverage = new Map();
    for (const { target, includes, excludes } of coverageTargets) {
      const javaPath = await resolveJavaForMc(target.mc, {
        cacheDir,
        ...(prov.jdks ? { configured: prov.jdks } : {}),
        ...(prov.downloadJdks !== undefined ? { download: prov.downloadJdks } : {}),
      });
      runOpts.coverage.set(
        target.id,
        new TargetCoverage(target.id, join(outDir, "coverage", target.id), { includes, ...(excludes.length ? { excludes } : {}) }, jars, javaPath),
      );
    }
  }
  // Startup GC: reclaim env dirs orphaned by DEAD prior runs (Windows handle-leak
  // on the success path, or keepOnFailure retention) BEFORE booting anything, so
  // `.mc-test/run/` stays bounded instead of growing every run. Skipped under
  // --reuse (its stable dir is intentionally persistent and not sweep-eligible).
  if (!runOpts.reuse && !dev) {
    const workDir = resolve(prov.workDir ?? ".mc-test/run");
    const swept = sweepStaleEnvs(workDir);
    if (swept.removed.length) console.log(`Swept ${swept.removed.length} stale env dir(s) from ${workDir}.`);
    if (swept.leaked.length) {
      console.warn(`  ⚠ ${swept.leaked.length} stale env dir(s) still held (will retry next run): ${swept.leaked.join(", ")}`);
    }
  }

  // Per-target isolation (distinct leased ports + per-instance world copies, see
  // PaperProvisioner) makes every (target × test) job independent, so the matrix
  // runs through a bounded-concurrency pool (F4 / ROADMAP §6.3). `--concurrency N`
  // (`-j N`, or `auto`) sets the pool size; the default is 1 (sequential) so
  // output streams readably and we don't boot several servers at once unasked.
  // `runMatrix` preserves INPUT order in `results`, so the aggregated JUnit +
  // skip matrix are deterministic regardless of which job finishes first.
  // By default every test runs against every target (cross-product). With `--pair`,
  // stepfiles and targets are zipped 1:1 in the order given — so a heterogeneous
  // suite (e.g. a headless plugin test on `paper`, the client-GUI test on each
  // rendered loader) aggregates into ONE report with exactly N cells and no
  // wrong-driver skips. Requires an equal count of stepfiles and targets.
  const pair = args.flags["pair"] === "true";
  let jobs: { target: MatrixTarget; test: ReturnType<typeof loadSteps> }[];
  // Expand + LINT once per stepfile, before anything boots (spec §5.3): a branch
  // nothing selects and a dimension nothing asserts on are static properties of
  // the file, so an author hears about them in a second rather than after a
  // matrix of boots that "passed".
  const expanded = tests.map((test) => ({ test, cases: expandMatrix(test) }));
  const lints = expanded.flatMap(({ test, cases }) => lintMatrix(test, cases));
  if (lints.length) console.warn(`${renderLints(lints)}\n`);
  // The DECLARED universe (spec §4/§7): the full cross-product a parameterized
  // test declares, whatever coverage model actually runs. Under `coverage:
  // pairwise` this is larger than the executed subset, and results.json says so
  // rather than pinning completeness at a flattering 100%.
  let declared = 0;
  if (pair) {
    if (tests.length !== targets.length) {
      console.error(
        `--pair needs an equal number of stepfiles and targets (got ${tests.length} stepfile(s), ${targets.length} target(s)); they are zipped 1:1 in order.`,
      );
      return 2;
    }
    jobs = targets.map((target, i) => {
      declared += declaredCaseCount(tests[i]!);
      return { target, test: applyInvariants(tests[i]!) };
    });
  } else {
    jobs = targets.flatMap((target) => expanded.flatMap(({ test, cases }) => {
      declared += declaredCaseCount(test);
      // Expansion already compiled each case's `expect:` oracle; a test with no
      // `matrix:` still gets its invariant, judged as a single declared case.
      return cases.length
        ? cases.map(({ test: concrete }) => ({ target, test: concrete }))
        : [{ target, test: applyInvariants(test) }];
    }));
  }
  // A features run: its macro and by-hand expectations are one ordered sequence per target, on one boot.
  const sequence = featureRun?.plan.sequence ?? [];
  if (sequence.length) {
    declared += sequence.length * targets.length;
    jobs = [...targets.flatMap((target) => sequence.map((test) => ({ target, test }))), ...jobs];
  }
  // One person can't answer two terminals' questions at once: at the bench, one boot at a time.
  const concurrency = atBench || dev ? 1 : resolveConcurrency(args.flags["concurrency"], jobs.length);
  if (concurrency > 1) {
    console.log(`Running ${jobs.length} (target × test) job(s) with concurrency ${concurrency}.`);
  }
  // Environment-bound dimensions choose a provisioned variant. All otherwise
  // identical cases share one boot; an unbound/ordinary test remains a singleton.
  const groups = new Map<string, { target: MatrixTarget; tests: ReturnType<typeof loadSteps>[] }>();
  const inSequence = new Set(sequence);
  for (const [i, job] of jobs.entries()) {
    const env = job.test.matrixCase?.environmentKey;
    const key = inSequence.has(job.test)
      ? `${job.target.id}\u0000features`
      : env === undefined
        ? `${job.target.id}\u0000single\u0000${i}`
        : `${job.target.id}\u0000${env}`;
    const group = groups.get(key);
    if (group) group.tests.push(job.test);
    else groups.set(key, { target: job.target, tests: [job.test] });
  }
  const targetIds = [...new Set(targets.map((t) => t.id))].join(",");
  const sha = currentSha();
  // run-start announces the DECLARED universe — every (case × target) id the run
  // intends to produce — so a live trellis can draw the whole matrix before the
  // first case runs, instead of growing one node at a time.
  events?.runStart(declaredUniverse(jobs), {
    declared,
    coverageModel: jobs.some((job) => job.test.matrixCase?.coverage === "pairwise")
      ? "pairwise"
      : jobs.some((job) => job.test.matrixCase) ? "full" : "flat",
    target: targetIds,
    ...(sha ? { sha } : {}),
  });

  const groupedResults = await runMatrix(groups.size, concurrency, async (i) => {
    const group = [...groups.values()][i]!;
    const isSequence = group.tests.some((test) => inSequence.has(test));
    if (dev) {
      const results = await runOnDevSession(runner, dev, group.tests, outDir, isSequence ? caseOptions : {});
      for (const result of results) printResult(result);
      return results;
    }
    if (attachUrl) {
      if (!isSequence) {
        // A test file boots its own environment; there's none to boot against a running bench server.
        return group.tests.map((test) =>
          attachedSkip(test, group.target.id, "an .mctest expectation needs its own boot; run it without --agent"),
        );
      }
      console.log(`Running ${group.tests.length} case(s) against the bench server at ${attachUrl}…`);
      const token = args.flags["agent-token"] ?? process.env["MCTEST_AGENT_TOKEN"];
      const results = await runner.runTargetCases(
        group.tests,
        { target: group.target.id, driverPin: "server" },
        async () => ({
          host: "127.0.0.1",
          port: 0,
          agents: [{ url: attachUrl, advertised: ATTACHED_AGENT_CAPABILITIES, kind: "serverMod", ...(token ? { token } : {}) }],
          stop: async () => {},
        }),
        "Tester",
        outDir,
        caseOptions,
      );
      for (const result of results) printResult(result);
      return results;
    }
    return group.tests.length === 1 && !isSequence
      ? runOneTarget(runner, matrix, group.target, group.tests[0]!, outDir, runOpts).then((result) => [result])
      : runTargetGroup(runner, matrix, group.target, group.tests, outDir, runOpts, isSequence ? caseOptions : {});
  });
  const results = groupedResults.flat();

  // Coverage: merge each target's dumps, read every case's lines against the class dumps (spec/50 §4.3).
  const coverageReports: TargetCoverageReport[] = [];
  for (const coverage of runOpts.coverage?.values() ?? []) {
    if (!coverage.hasData) continue;
    try {
      const { target, cases } = await coverage.report(outDir);
      coverageReports.push(target);
      for (const result of results) {
        if (result.target !== coverage.target) continue;
        const lines = cases.get(caseIdOf(result.name, result.target, result.matrixCase?.id));
        if (lines) result.coverage = lines;
      }
      const pct = target.lines.total ? ((100 * target.lines.covered) / target.lines.total).toFixed(1) : "0";
      console.log(
        `Coverage [${target.target}]: ${target.lines.covered}/${target.lines.total} lines (${pct}%)` +
          (target.na.length ? `, ${target.na.length} mixin source(s) n/a` : "") +
          (target.mismatches.length ? ` — ⚠ ${target.mismatches.length} class(es) did not match their execution data` : ""),
      );
    } catch (err) {
      console.warn(`  ⚠ coverage report for '${coverage.target}' failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  }

  // One aggregated JUnit (one <testsuite> per target) + a typed results.json (spec §6:
  // commandcenter/40-testing-loop.md — the structured artifact other tooling parses
  // instead of scraping XML/console text) + a human HTML report + artifacts.
  const junitPath = join(outDir, "junit", "results.xml");
  writeJUnit(junitPath, results);
  const resultsJsonPath = join(outDir, "results.json");
  const reportOptions = { declared, lints, ...(coverageReports.length ? { coverage: coverageReports } : {}) };
  const report = buildResultsReport(results, targetIds, sha, reportOptions);
  writeResults(resultsJsonPath, results, targetIds, sha, reportOptions);
  // Cases decided before any session opened (preflight skip, no compatible driver,
  // a provisioning failure) never announced themselves through the runner. Emit
  // their start/end pair now so the stream accounts for EVERY case in the report.
  if (events) {
    for (const result of results) events.ensureAnnounced(toResultCase(result));
    events.runEnd(report);
    events.close();
  }
  const htmlPath = join(outDir, "report.html");
  writeHtml(htmlPath, results);
  let artifactCount = 0;
  for (const result of results) {
    const bundle = collectArtifacts(outDir, result);
    artifactCount += bundle.files.length;
  }

  // The cross-target skip matrix: which (test × target) cells were skipped and why.
  if (results.length > 1) {
    console.log(`\n${renderSkipMatrix(results)}`);
  }
  // D6: by-hand expectations nobody did are counted, and listed as a to-do.
  const handTodo = (featureRun?.byHand ?? []).filter(({ id }) =>
    results.some((r) => r.name === id && r.outcome === "skipped" && r.skip?.reason === "BY_HAND"),
  );
  if (handTodo.length) {
    console.log(`\nBy hand — ${handTodo.length} to do (run with --at-bench to go through them):`);
    for (const { id, instruction } of handTodo) console.log(`  ☐ ${id}: ${instruction}`);
  }
  console.log(`\nJUnit:   ${junitPath}`);
  console.log(`Results: ${resultsJsonPath}`);
  console.log(`HTML:    ${htmlPath}`);
  if (artifactCount) console.log(`Artifacts: ${join(outDir, "artifacts")}`);

  const failOnSkip = args.flags["fail-on-skip"] === "true";
  if (results.some((r) => r.outcome === "failed")) return 1;
  if (failOnSkip && results.some((r) => r.outcome === "skipped")) return 1;
  return 0;
}

/** What `mc-test dev` uses of this file: the same provisioning and the same run pipeline as `run`. */
function devHost(): DevHost {
  return {
    cli: fileURLToPath(import.meta.url),
    refusal: renderedLoaderSkip,
    hotSwapJar: resolve(REPO_ROOT, "agents/hotswap/build/libs/mc-test-hotswap.jar"),
    open: async (matrixPath, target, { beforeFirstBoot, serverJvmArgs, clientJvmArgs }) => {
      const matrix = loadMatrix(matrixPath);
      const prov = matrix.provision ?? {};
      sweepStaleEnvs(resolve(prov.workDir ?? ".mc-test/run"));
      const provision = buildProvision(matrix, target, {
        keep: false,
        reuse: false,
        shareRuntime: prov.shareRuntime !== false,
        jvmArgs: serverJvmArgs,
        beforeFirstBoot,
      });
      const bukkit = !!target.server?.paper || loaderFamily(target.loader) === "bukkit";
      if (target.driver !== "inprocess") return { provision, clientJars: [], bukkit };
      const clientJava = await resolveClientJava(target.mc, prov);
      const { launch } = await targetMetaFor(target, expandHome(prov.cacheDir ?? "~/.mc-test/cache"), clientJava);
      const descriptor = defaultRegistry().list().find((d) => d.id === "inprocess")!;
      return {
        provision,
        bukkit,
        startClient: () => descriptor.create({ ...launch, jvmArgs: clientJvmArgs }),
        clientJars: [
          ...(launch?.mods ?? []).map((source) => ({ kind: "sut" as const, source: resolve(source) })),
          ...(launch?.clientAgentJar ? [{ kind: "agent" as const, source: launch.clientAgentJar }] : []),
        ],
      };
    },
    run: cmdRun,
  };
}

/**
 * `mc-test validate` — the §5 lab controls. Runs the CURRENT check against the
 * code at another commit: `--expect-fail` demands the run go red (a negative
 * control over a known-bad commit), its absence demands green (a positive
 * control). Exits 0 only when the control behaved as claimed.
 */
async function cmdValidate(args: Args): Promise<number> {
  const checkFiles = args._.slice(1);
  const sha = args.flags["against-commit"];
  if (checkFiles.length === 0 || !sha || sha === "true") {
    console.error(
      "usage: mc-test validate <check.mctest.yml> [more...] --against-commit <sha> [--expect-fail]\n" +
        "       [--expect-cases \"dim=value,dim=value\"] [--repo <path>] [--build \"<cmd>\"] [--artifact <path>]\n" +
        "       [--target <id>] [--matrix mc-test.yml] [--out <dir>] [--keep]",
    );
    return 2;
  }
  if (args.flags["expect-cases"] && args.flags["expect-fail"] !== "true") {
    console.error("mc-test validate: --expect-cases only means something with --expect-fail (it names the cases that must go RED)");
    return 2;
  }

  const outDir = resolve(args.flags["out"] ?? "mc-test-validate-report");
  const { code } = await runValidation(
    {
      sha,
      repo: resolve(args.flags["repo"] ?? "."),
      expectFail: args.flags["expect-fail"] === "true",
      ...(args.flags["expect-cases"] ? { expectCases: args.flags["expect-cases"] } : {}),
      ...(args.flags["build"] && args.flags["build"] !== "true" ? { build: args.flags["build"] } : {}),
      ...(args.flags["artifact"] && args.flags["artifact"] !== "true" ? { artifact: args.flags["artifact"] } : {}),
      keep: args.flags["keep"] === "true",
    },
    {
      build: (worktree, command) => {
        // The command is authored by the user (or detected from their checkout);
        // run it through the shell so `./gradlew build -x test` works verbatim.
        execSync(command, { cwd: worktree, stdio: "inherit" });
      },
      runCheck: async ({ artifact }) => {
        // The CHECK comes from the working tree, the SUT from the worktree: the
        // whole point is judging old code by today's invariant.
        const runArgs: Args = {
          _: ["run", ...checkFiles],
          flags: {
            ...(args.flags["matrix"] ? { matrix: args.flags["matrix"] } : {}),
            ...(args.flags["target"] ? { target: args.flags["target"] } : {}),
            ...(args.flags["concurrency"] ? { concurrency: args.flags["concurrency"] } : {}),
            ...(args.flags["events"] ? { events: args.flags["events"] } : {}),
            ...(artifact ? { plugin: artifact } : {}),
            out: outDir,
          },
        };
        // `run` exits 1 on a red run — which is the EXPECTED outcome of a negative
        // control — so the verdict comes from the report, never from its exit code.
        await cmdRun(runArgs);
        const reportPath = join(outDir, "results.json");
        if (!existsSync(reportPath)) throw new Error(`the run produced no results.json at ${reportPath}`);
        return JSON.parse(readFileSync(reportPath, "utf8")) as ResultsReport;
      },
      log: (message) => console.log(message),
    },
  );
  if (code === 1) console.error(`\nControl did not behave as claimed — see above. Report: ${join(outDir, "results.json")}`);
  return code;
}

/**
 * `mc-test coverage export --ide <classesDir>` — the run's coverage as an `.exec`
 * IntelliJ can show (spec/50 §4.3). IntelliJ's Run › Show Coverage Data runs
 * JaCoCo's own analyzer over the module's compiled classes, so only bytes that
 * ran show: a remapped (Fabric) or loader-rewritten class never matches. The
 * runner's `RekeyExec` carries the hits onto the IDE's classes method by method.
 */
async function cmdCoverage(args: Args): Promise<number> {
  const sub = args._[1];
  const ide = args.flags["ide"];
  if (sub !== "export" || !ide || ide === "true") {
    console.error(
      "usage: mc-test coverage export --ide <classesDir> [--out intellij.exec] [--report mc-test-report] [--target <id>]",
    );
    return 2;
  }
  const reportDir = resolve(args.flags["report"] ?? "mc-test-report");
  const resultsPath = join(reportDir, "results.json");
  if (!existsSync(resultsPath)) {
    console.error(`no results.json in ${reportDir} — run with coverage first (a target's coverage:, or --coverage)`);
    return 2;
  }
  const report = JSON.parse(readFileSync(resultsPath, "utf8")) as ResultsReport;
  const all = report.coverage ?? [];
  const wanted = args.flags["target"];
  const pick = wanted ? all.find((c) => c.target === wanted) : all.length === 1 ? all[0] : undefined;
  if (!pick) {
    console.error(
      all.length === 0
        ? `${resultsPath} has no coverage — run with coverage first (a target's coverage:, or --coverage)`
        : `pick a target with --target: ${all.map((c) => c.target).join(", ")}`,
    );
    return 2;
  }
  const classesDir = resolve(ide);
  if (!existsSync(classesDir)) {
    console.error(`no compiled classes at ${classesDir} (build the module first, e.g. ./gradlew classes)`);
    return 2;
  }
  const out = resolve(args.flags["out"] ?? join(reportDir, "coverage", pick.target, "intellij.exec"));
  mkdirSync(dirname(out), { recursive: true });
  const { cliJar } = await resolveJacoco(expandHome("~/.mc-test/cache"));
  const delimiter = process.platform === "win32" ? ";" : ":";
  const ran = pick.classdump.map((d) => resolve(reportDir, d)).join(delimiter);
  const env = { ...process.env };
  delete env["JAVA_TOOL_OPTIONS"];
  const stdout = execFileSync(
    "java",
    ["-cp", cliJar, jacocoResource("RekeyExec.java"), resolve(reportDir, pick.exec), ran, classesDir, out],
    { env, encoding: "utf8" },
  );
  for (const line of stdout.trim().split(/\r?\n/)) console.log(`  ${line.trim()}`);
  console.log(`\nIntelliJ: Run › Show Coverage Data… › + › ${out}`);
  return 0;
}

/**
 * `mc-test validate-features [features.yml]` — check a project's features file
 * (commandcenter spec/50 §4.1): ids unique, every `how` resolves (macro calls
 * through the agent core's own GuideCheck binder; test files load), approvals
 * pinned and unchanged, and with `--guide` the guide's boxes ↔ expectations in
 * both directions. Exits 1 on any error.
 */
async function cmdValidateFeatures(args: Args): Promise<number> {
  const given = args._[1] ?? (args.flags["features"] && args.flags["features"] !== "true" ? args.flags["features"] : undefined);
  const path = resolve(given ?? defaultFeaturesPath());
  if (!existsSync(path)) {
    console.error(`no features file at ${path} (mc-test/features.yml, or pass its path)`);
    return 2;
  }
  const loaded = loadFeatures(path);
  const problems = await validateFeatures(loaded, {
    guides: listFlag(args, "guide"),
    macros: listFlag(args, "macros"),
    lang: listFlag(args, "lang"),
  });
  for (const problem of problems) console.log(formatProblem(problem));
  const all = allExpectations(loaded.file ?? { features: [] });
  const approved = all.filter(({ expectation }) => expectation?.state === "approved").length;
  const proposed = all.filter(({ expectation }) => expectation?.state === "proposed").length;
  const errors = problems.filter((problem) => problem.severity === "error").length;
  console.log(
    `${(loaded.file.features ?? []).length} feature(s), ${all.length} expectation(s) (${approved} approved, ` +
      `${proposed} proposed): ${errors} error(s), ${problems.length - errors} warning(s)`,
  );
  return errors ? 1 : 0;
}

/**
 * `mc-test watch --agent <url>` — judge every macro run on a running bench
 * server, a `/m` typed in game included, and stream each as a case
 * (`origin: "bench"`) on `--events` (spec/50 D7). Runs until stopped (Ctrl-C),
 * or `--runs <n>` runs ended; reconnects when the server restarts.
 */
async function cmdWatch(args: Args): Promise<number> {
  const url = args.flags["agent"];
  if (!url || url === "true") {
    console.error(
      "usage: mc-test watch --agent ws://host:port/mctp [--events <stdout|stderr|file>] [--out <dir>] [--runs <n>] [--agent-token <t>] [--target <name>]",
    );
    return 2;
  }
  const events = openEventStream(args.flags["events"] ?? "stdout");
  const outDir = args.flags["out"] && args.flags["out"] !== "true" ? resolve(args.flags["out"]) : undefined;
  const runs = args.flags["runs"] && args.flags["runs"] !== "true" ? Number(args.flags["runs"]) : undefined;
  if (runs !== undefined && !(runs > 0)) {
    console.error("--runs needs a number of runs");
    return 2;
  }
  const token = args.flags["agent-token"] ?? process.env["MCTEST_AGENT_TOKEN"];
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  try {
    const results = await watchBench({
      url,
      ...(token ? { token } : {}),
      ...(args.flags["target"] && args.flags["target"] !== "true" ? { target: args.flags["target"] } : {}),
      ...(events ? { events } : {}),
      ...(outDir ? { resultsPath: join(outDir, "results.json") } : {}),
      ...(runs !== undefined ? { runs } : {}),
      signal: controller.signal,
      // The human lines go to stderr, so stdout can carry the NDJSON stream alone.
      log: (line) => console.error(line),
    });
    console.error(`watched ${results.length} run(s)${outDir ? ` — ${join(outDir, "results.json")}` : ""}`);
    return 0;
  } catch (err) {
    console.error(`mc-test watch: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  } finally {
    events?.close();
  }
}

/**
 * Automated breadth-first exploration in disposable environments. The existing
 * interactive Explore MCP command below retains its note/proposal-only role.
 */
async function cmdCrawl(args: Args): Promise<number> {
  const path = args._[1];
  if (!path) throw new Error("crawl requires an exploration profile: mc-test crawl <profile.explore.yml> --target <id>");
  const profile = loadExplorationProfile(resolve(path));
  if (args.flags["seed"] !== undefined) profile.seed = args.flags["seed"];
  const matrixPath = resolve(args.flags["matrix"] ?? "mc-test.yml");
  const matrix = loadMatrix(matrixPath);
  const id = args.flags["target"];
  if (!id) throw new Error("crawl requires one explicit --target <id>");
  const target = findTarget(matrix, id);
  if (!target) throw new Error(`Unknown target: ${id}`);
  target.serverProps = { "level-seed": "mc-test-exploration", ...target.serverProps };
  const extraMacros = args.flags["macros"];
  if (extraMacros) target.macros = [...(target.macros === undefined ? [] : Array.isArray(target.macros) ? target.macros : [target.macros]), ...extraMacros.split(",").map((p) => resolve(p))];
  const out = resolve(args.flags["out"] ?? "mc-test-report/exploration");
  // Reuse would preserve plugin data outside world/, corrupting branch isolation.
  if (args.flags["reuse"] === "true") throw new Error("crawl requires disposable environments; --reuse is unavailable");
  if (args.flags["no-preflight"] !== "true") {
    const preflight = await buildPreflight({ matrixPath, targets: [target], workDir: resolve(matrix.provision?.workDir ?? ".mc-test/run") });
    if (blockingFailures(preflight).length) { console.error(formatReport(preflight)); return 2; }
  }
  const prov = matrix.provision ?? {};
  const cache = expandHome(prov.cacheDir ?? "~/.mc-test/cache");
  const opts: RunOpts = { keep: args.flags["keep"] === "true", reuse: false, shareRuntime: prov.shareRuntime !== false };
  const includes = args.flags["coverage"];
  if (includes === "true") throw new Error("--coverage needs class patterns, e.g. --coverage dev.example.*");
  const settings = includes ? { includes: includes.split(/[,:]/).map((s) => s.trim()).filter(Boolean), excludes: target.coverage?.excludes } : target.coverage;
  let coverage: TargetCoverage | undefined;
  if (settings) {
    const jars = await resolveJacoco(cache);
    const java = await resolveJavaForMc(target.mc, { cacheDir: cache, ...(prov.jdks ? { configured: prov.jdks } : {}) });
    coverage = new TargetCoverage(target.id, join(out, "coverage"), settings, jars, java);
    opts.coverage = new Map([[target.id, coverage]]);
  }
  const clientJava = target.driver === "inprocess" ? await resolveClientJava(target.mc, prov) : undefined;
  const meta = await targetMetaFor(target, cache, clientJava);
  const { freezeExplorationArtifacts } = await import("./explore/Artifacts.js");
  const artifacts = await freezeExplorationArtifacts({ target, meta, agents: resolveAgentJars(target), cacheDir: cache, directory: join(out, "artifacts") });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const report = await exploreBreadthFirst(profile, {
      target: target.id, signal: controller.signal,
      open: () => openPlayerExploration({ profile, registry: defaultRegistry(), meta, provision: buildProvision(matrix, target, opts) }),
      progress: (report) => {
        writeExplorationReport(out, report);
        console.log(`Exploration: ${report.attempts} transitions, ${report.states} states (${report.stopReason})`);
      },
    });
    report.environment = {
      loader: target.loader, mc: target.mc, driver: target.driver,
      artifacts,
      serverProps: target.serverProps,
    };
    for (const a of artifacts) if (!existsSync(a.path) || createHash("sha256").update(readFileSync(a.path)).digest("hex") !== a.sha256) report.errors.push(`Artifact changed during exploration: ${a.path}`);
    if (coverage?.hasData) {
      try { attachExplorationCoverage(report, await coverage.report(out)); }
      catch (error) { report.errors.push(`Coverage report failed: ${String(error)}`); }
    }
    writeExplorationReport(out, report);
    console.log(`Exploration report: ${join(out, "exploration.html")}`);
    return explorationExitCode(report);
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

async function cmdExplore(args: Args): Promise<number> {
  // Provisioning prints as it goes: none of it may reach the MCP channel.
  console.log = (...parts: unknown[]) => console.error(...parts);
  const flag = (name: string) => (args.flags[name] && args.flags[name] !== "true" ? args.flags[name] : undefined);
  const featuresPath = resolve(flag("features") ?? defaultFeaturesPath());
  if (!existsSync(featuresPath)) {
    console.error(`no features file at ${featuresPath} (mc-test/features.yml, or --features <path>)`);
    return 2;
  }
  const loaded = loadFeatures(featuresPath);
  const section = flag("section");
  const attachUrl = flag("agent");
  const token = flag("agent-token") ?? process.env["MCTEST_AGENT_TOKEN"];
  let scratchDir = flag("scratch") ? resolve(flag("scratch")!) : undefined;
  let stop: (() => Promise<void>) | undefined;

  const connect = async (url: string, auth?: string): Promise<Session> => {
    const client = new MctpClient();
    await client.connect(url, 10_000);
    const session = new Session(client);
    await session.create({
      protocolVersion: PROTOCOL_VERSION,
      requiredCapabilities: ["benchMacros", "fakePlayers"],
      ...(auth ? { auth: { token: auth } } : {}),
    });
    return session;
  };

  let bench: Promise<Session>;
  if (attachUrl) {
    bench = connect(attachUrl, token);
  } else {
    const matrixPath = resolve(flag("matrix") ?? join(dirname(featuresPath), "mc-test.yml"));
    if (!existsSync(matrixPath)) {
      console.error(`matrix file not found: ${matrixPath} (--matrix and --target boot a bench; --agent uses one that's up)`);
      return 2;
    }
    const matrix = loadMatrix(matrixPath);
    const targetId = flag("target") ?? matrix.targets[0]?.id;
    const target = targetId ? findTarget(matrix, targetId) : undefined;
    if (!target) {
      console.error(`target '${targetId ?? ""}' not found in ${matrixPath}`);
      return 2;
    }
    const scratch = mkdtempSync(join(tmpdir(), "mctest-explore-"));
    scratchDir = scratch;
    const folders = target.macros === undefined ? [] : [target.macros].flat();
    const withScratch: MatrixTarget = { ...target, macros: [...folders, scratch] };
    bench = (async () => {
      console.error(`booting ${target.id} for Explore…`);
      const handle = await buildProvision(matrix, withScratch, { keep: false, reuse: false, shareRuntime: true })();
      stop = () => handle.stop();
      const conn = handle.agents?.[0];
      if (!conn) throw new Error(`${target.id} booted without an agent: nothing to explore with`);
      const session = await connect(conn.url);
      // The world the explored checks expect: the file's own setup, then the section's features' setup.
      const steps = [
        ...(loaded.file.run?.setup ?? []),
        ...loaded.file.features.filter((f) => featureInSection(f, section)).flatMap((f) => f.setup ?? []),
      ];
      for (const step of steps) {
        const req = { name: step.macro, ...(step.args ? { args: step.args } : {}), ...(step.as ? { as: step.as } : {}) };
        try {
          const run = await runJudgedMacro(session, req, { timeoutMs: step.timeoutMs ?? 120_000 });
          console.error(`setup ${run.title}: ${run.verdict} — ${run.reason}`);
        } catch (err) {
          console.error(`setup ${step.macro}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      console.error(`bench ${target.id} is up${section ? ` for §${section}` : ""}`);
      return session;
    })();
    bench.catch((err: unknown) => console.error(`bench: ${err instanceof Error ? err.message : String(err)}`));
  }

  const tools = exploreTools({
    session: () => bench,
    featuresPath,
    root: loaded.root,
    macroFolders: macroFolders(loaded),
    ...(scratchDir ? { scratchDir } : {}),
    log: (line) => console.error(line),
  });
  await serveMcp(tools, { name: "mc-test-explore", version: "1", instructions: EXPLORE_INSTRUCTIONS }, process.stdin, process.stdout);
  await stop?.().catch(() => {});
  if (!attachUrl && scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  return 0;
}

function cmdList(args: Args): number {
  const matrixPath = resolve(args.flags["matrix"] ?? "mc-test.yml");
  if (!existsSync(matrixPath)) {
    console.error(`matrix file not found: ${matrixPath}`);
    return 2;
  }
  const matrix = loadMatrix(matrixPath);
  console.log(`Targets in ${matrixPath}:`);
  for (const t of matrix.targets) {
    console.log(`  - ${t.id}  (loader=${t.loader} mc=${t.mc} driver=${t.driver ?? "auto"})`);
  }
  return 0;
}

const INIT_MATRIX = `# mc-test.yml — environment matrix.
# Run: npx mc-test run src/mctest/example.mctest.yml --target paper-1.20.4
version: 1
provision:
  eulaAccepted: true   # you accept Mojang's EULA by setting this (required to boot a server)
  bindHost: 127.0.0.1  # loopback only
targets:
  - id: paper-1.20.4
    loader: paper
    mc: "1.20.4"
    driver: headless
    server: { paper: { build: latest } }
    plugins:
      - { path: ./build/libs/your-plugin.jar }   # <-- point at your built plugin jar (or use the Gradle plugin)
    agents: [server-bukkit]                        # server-truth: assertPluginState / fixtures
`;

const INIT_TEST = `# yaml-language-server: $schema=https://mc-test.dev/schema/mctest-stepfile.schema.json
name: example
requires:
  command: true
  containerGui: true
steps:
  - join: { username: Tester }
  - command: "your-command"          # e.g. the command that opens your plugin's GUI
  - waitForScreen: { titleContains: "Your GUI Title" }
  - click: { label: "Some Button" }
  - assertChat: { contains: "expected message" }
  # Prove it from real server state (requires agents: [server-bukkit]):
  # - assertPluginState: { plugin: "YourPlugin", query: "your.query", args: {}, expect: true }
`;

/** Write a file only if absent; report which happened (never overwrites user files). */
function scaffold(path: string, content: string, label: string): string {
  if (existsSync(path)) return `exists   ${label}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  return `created  ${label}`;
}

/** `mc-test init` — scaffold a matrix + a sample step file in `--dir` (default cwd). */
function cmdInit(args: Args): number {
  const dir = resolve(args.flags["dir"] ?? ".");
  console.log("mc-test init:");
  console.log(`  ${scaffold(join(dir, "mc-test.yml"), INIT_MATRIX, "mc-test.yml")}`);
  console.log(
    `  ${scaffold(join(dir, "src", "mctest", "example.mctest.yml"), INIT_TEST, "src/mctest/example.mctest.yml")}`,
  );
  console.log("\nNext:");
  console.log("  1. Edit mc-test.yml → point plugins[].path at your built plugin jar.");
  console.log("  2. Edit src/mctest/example.mctest.yml → your command/GUI/assertions.");
  console.log("  3. npx mc-test doctor   # check Java, ports, downloads");
  console.log("  4. npx mc-test run src/mctest/example.mctest.yml --target paper-1.20.4");
  console.log("\nSee docs/GETTING_STARTED.md and docs/AUTHORING.md.");
  return 0;
}

/** Detected/declared values that fill a generated CI workflow (docs/CI.md). */
interface CiOpts {
  engineRepo: string;
  engineRef: string;
  java: string;
  node: string;
  buildCommand: string;
  testsGlob: string;
  agents: string;
  matrix: string;
  targets: string;
}

/**
 * The thin caller workflow (default): references the reusable workflow in the engine
 * repo, so engine updates flow automatically and the consumer file stays ~15 lines.
 * Requires the engine repo to be reachable from Actions (public, or same-owner with
 * reusable-workflow access). In the template, `\${{ }}` escapes a GitHub expression so
 * JS does not treat it as interpolation.
 */
function ciCallerWorkflow(o: CiOpts): string {
  return `# Generated by \`mc-test init-ci\` — see docs/CI.md. Safe to edit + commit.
#
# Builds your plugin/mod, runs your .mctest.yml tests across mc-test.yml, and publishes
# the HTML report (${o.matrix === "mc-test.yml" ? "mc-test-report/report.html" : "the report"})
# as a downloadable workflow artifact AND to GitHub Pages.
#
# To host on GitHub Pages (one-time): repo Settings → Pages → Build and deployment →
# Source: "GitHub Actions". The report is ALWAYS uploaded as an artifact too, so this
# works even if you never enable Pages. Pin the engine to a tag (…@v1.2.3) for
# reproducible runs once the engine tags releases.
name: mc-test

on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read
  pages: write       # publish the report to GitHub Pages
  id-token: write    # required by the Pages deploy

concurrency:
  group: mc-test-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  mc-test:
    uses: ${o.engineRepo}/.github/workflows/mc-test-ci.yml@${o.engineRef}
    with:
      java-version: '${o.java}'
      node-version: '${o.node}'
      build-command: '${yamlSq(o.buildCommand)}'
      tests: '${yamlSq(o.testsGlob)}'
      targets: '${yamlSq(o.targets)}'
      matrix: '${yamlSq(o.matrix)}'
      # Engine agent jars to build so server-truth steps (assertPluginState / mod.loaded)
      # RUN instead of honest-skipping. Space-separated. Paper/Spigot plugins: "server-bukkit".
      # Modded servers: "server-fabric server-neoforge". See docs/CI.md.
      agents: '${yamlSq(o.agents)}'
      pages: true
`;
}

/**
 * The `--standalone` workflow: fully self-contained, no dependency on the engine repo's
 * reusable workflow (it clones + builds the engine inline). Bigger, but pins everything
 * and survives the engine repo being private/unavailable. Mirrors mc-test-ci.yml.
 */
function ciStandaloneWorkflow(o: CiOpts): string {
  return `# Generated by \`mc-test init-ci --standalone\` — see docs/CI.md. Safe to edit + commit.
#
# Self-contained: clones + builds the mc-test engine inline (no reusable-workflow
# dependency), builds your plugin/mod, runs your tests, and publishes the HTML report
# as a workflow artifact + to GitHub Pages (one-time: Settings → Pages → Source:
# "GitHub Actions"; the artifact is always uploaded regardless).
name: mc-test

on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: mc-test-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  run:
    name: Build SUT + run mc-test
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - name: Checkout project (SUT)
        uses: actions/checkout@v4
      - name: Checkout mc-test engine
        uses: actions/checkout@v4
        with:
          repository: ${o.engineRepo}
          ref: ${o.engineRef}
          path: .mc-test-engine
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '${o.java}'
      - uses: actions/setup-node@v4
        with:
          node-version: '${o.node}'
          cache: npm
          cache-dependency-path: .mc-test-engine/package-lock.json
      - uses: gradle/actions/setup-gradle@v4
      - name: Build mc-test engine
        working-directory: .mc-test-engine
        run: |
          npm ci
          npm run build -w @mc-test/protocol
          npm run build -w @mc-test/driver-headless
          npm run build -w @mc-test/driver-inprocess
          npm run build -w @mc-test/driver-pixel
          npm run build -w @mc-test/runner
      - name: Build agent jars (best-effort)
        working-directory: .mc-test-engine
        run: |
          gradle -p agents :core:publishToMavenLocal
          for agent in ${o.agents}; do
            echo "::group::build agent $agent"
            gradle -p agents ":\${agent}:build" || echo "::warning::agent '$agent' failed to build — its steps will honest-skip"
            echo "::endgroup::"
          done
      - name: Build SUT
        run: ${o.buildCommand}
      - name: Run mc-test
        env:
          TESTS_GLOB: '${yamlSq(o.testsGlob)}'
          TARGETS: '${yamlSq(o.targets)}'
          MATRIX: '${yamlSq(o.matrix)}'
        run: |
          shopt -s globstar nullglob
          FILES=( $TESTS_GLOB )
          if [ \${#FILES[@]} -eq 0 ]; then echo "::error::no step files matched '$TESTS_GLOB'"; exit 1; fi
          echo "Running \${#FILES[@]} step file(s): \${FILES[*]}"
          node .mc-test-engine/packages/runner/dist/cli.js run "\${FILES[@]}" \\
            --target "$TARGETS" --matrix "$MATRIX" --out mc-test-report
      - name: Upload report artifact
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: mc-test-report
          path: mc-test-report/
          if-no-files-found: warn
      - name: Upload Pages artifact
        if: \${{ always() && hashFiles('mc-test-report/**') != '' }}
        uses: actions/upload-pages-artifact@v3
        with:
          path: mc-test-report/
  publish:
    name: Publish report to GitHub Pages
    needs: run
    if: \${{ always() && needs.run.result != 'cancelled' }}
    runs-on: ubuntu-latest
    continue-on-error: true
    environment:
      name: github-pages
      url: \${{ steps.deploy.outputs.page_url }}
    steps:
      - id: deploy
        uses: actions/deploy-pages@v4
`;
}

/** Escape a value for a single-quoted YAML scalar. */
function yamlSq(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * `mc-test init-ci` — scaffold a GitHub Actions workflow into the consuming project
 * that builds the SUT, runs the .mctest.yml tests across the matrix, and publishes
 * report.html as a workflow artifact + to GitHub Pages. Never overwrites an existing
 * workflow. Defaults are detected from the project (Gradle vs Maven, tests dir); flags
 * override. `--standalone` emits a self-contained workflow instead of the thin caller.
 */
function cmdInitCi(args: Args): number {
  const dir = resolve(args.flags["dir"] ?? ".");
  const hasGradlew = existsSync(join(dir, "gradlew")) || existsSync(join(dir, "gradlew.bat"));
  const hasPom = existsSync(join(dir, "pom.xml"));
  const o: CiOpts = {
    engineRepo: args.flags["engine-repo"] ?? "Shawn11564/mc-test",
    engineRef: args.flags["engine-ref"] ?? "main",
    java: args.flags["java"] ?? "21",
    node: args.flags["node"] ?? "20",
    buildCommand: args.flags["build-command"] ?? (hasPom && !hasGradlew ? "mvn -B package" : "./gradlew build"),
    testsGlob:
      args.flags["tests"] ??
      (existsSync(join(dir, "mctests")) ? "mctests/**/*.mctest.yml" : "src/mctest/**/*.mctest.yml"),
    agents: args.flags["agents"] ?? "server-bukkit",
    matrix: args.flags["matrix"] ?? "mc-test.yml",
    targets: args.flags["target"] ?? "all",
  };
  const standalone = args.flags["standalone"] === "true";
  const content = standalone ? ciStandaloneWorkflow(o) : ciCallerWorkflow(o);
  const wfPath = join(dir, ".github", "workflows", "mc-test.yml");

  console.log(`mc-test init-ci${standalone ? " (standalone)" : ""}:`);
  console.log(`  ${scaffold(wfPath, content, ".github/workflows/mc-test.yml")}`);
  console.log(`  build command: ${o.buildCommand}`);
  console.log(`  step files:    ${o.testsGlob}`);
  console.log(`  agents:        ${o.agents}`);
  if (!standalone) console.log(`  engine:        ${o.engineRepo}@${o.engineRef} (reusable workflow)`);
  console.log("\nNext:");
  console.log("  1. Review .github/workflows/mc-test.yml (agents/targets/build command).");
  console.log("  2. To host the report on GitHub Pages: repo Settings → Pages → Source: \"GitHub Actions\".");
  console.log("     (The report is always uploaded as a downloadable artifact too — Pages is optional.)");
  console.log("  3. Commit + push. Each push/PR builds your tests and publishes report.html.");
  console.log("\nSee docs/CI.md.");
  return 0;
}

/**
 * `mc-test clean` — reclaim provisioning workspace (item E). Removes finished/orphaned
 * env dirs under `workDir` (default: only those whose owning PID is dead, like the
 * startup sweep; `--all` wipes every entry incl. reuse + live ones). `--runtime` also
 * clears the shared per-version runtime cache (item D). `--dry-run` reports only.
 */
function cmdClean(args: Args): number {
  const matrixPath = resolve(args.flags["matrix"] ?? "mc-test.yml");
  let prov: NonNullable<MatrixFile["provision"]> = {};
  if (existsSync(matrixPath)) {
    try {
      prov = loadMatrix(matrixPath).provision ?? {};
    } catch {
      /* tolerate a bad/missing matrix — fall back to defaults */
    }
  }
  const workDir = resolve(prov.workDir ?? ".mc-test/run");
  const all = args.flags["all"] === "true";
  const dryRun = args.flags["dry-run"] === "true";
  const verb = dryRun ? "Would remove" : "Removed";
  const mb = (n: number): string => (n / 1024 / 1024).toFixed(1);

  const report = purgeWorkspace(workDir, { all, dryRun });
  console.log(`mc-test clean: ${workDir}`);
  console.log(`  ${verb} ${report.removed.length} env dir(s), ${mb(report.freedBytes)} MB${all ? " (--all)" : ""}.`);
  if (report.keptLive.length) {
    console.log(`  Kept ${report.keptLive.length} env(s) owned by a live run (pass --all to force).`);
  }
  if (report.leaked.length) {
    console.warn(`  ⚠ ${report.leaked.length} dir(s) still held: ${report.leaked.join(", ")}`);
  }

  // --runtime also clears the shared per-version runtime cache (item D). Off by default:
  // it is the cache that AVOIDS re-downloading ~130 MB per build, so keep it unless asked.
  if (args.flags["runtime"] === "true") {
    const runtimeDir = join(expandHome(prov.cacheDir ?? "~/.mc-test/cache"), "runtime");
    if (existsSync(runtimeDir)) {
      const bytes = dirSizeBytes(runtimeDir);
      if (!dryRun) reliableRemove(runtimeDir);
      console.log(`  ${verb} shared runtime cache (${mb(bytes)} MB) at ${runtimeDir}.`);
    }
  }
  return 0;
}

/**
 * Resolve one agent name to its built-jar path for preflight, honoring a target's
 * `agentSources` override. Mirrors `resolveAgents`/`resolveClientAgent` but never
 * throws on an unknown name — the matrix loader owns that error.
 */
function preflightAgentJar(
  target: MatrixTarget,
  name: string,
): { jarPath: string; kind: "server" | "client" } | null {
  const known = KNOWN_AGENTS[name];
  const knownClient = KNOWN_CLIENT_AGENTS[name];
  const builtIn = known?.jarPath ?? knownClient?.jarPath;
  if (!builtIn) return null;
  const override = target.agentSources?.[name]?.path;
  return {
    // A user-supplied override is CWD-relative; the built-in path is monorepo-relative.
    jarPath: override ? resolve(override) : resolve(REPO_ROOT, builtIn),
    kind: known ? "server" : "client",
  };
}

/**
 * Build the preflight report for a set of targets. Shared by `doctor` and the
 * pre-session gate in `run` so both judge the environment by exactly the same
 * rules (and only against what the SELECTED targets actually need).
 */
async function buildPreflight(opts: {
  matrixPath: string;
  targets: MatrixTarget[];
  workDir: string;
  matrixError?: string;
}): Promise<DoctorReport> {
  const needs = deriveNeeds(opts.targets, preflightAgentJar);
  return runPreflight({
    probe: defaultProbe(),
    needs,
    targets: opts.targets,
    matrixPath: opts.matrixPath,
    matrixError: opts.matrixError,
    workDir: opts.workDir,
  });
}

/**
 * `mc-test doctor` — the preflight you run before a session. Checks only what the
 * selected targets need (JDK, disk, agent jars, Gradle when something must be
 * built, a display or the pinned Docker image for rendered rows) and exits
 * NON-ZERO with a remedy line for every unmet dependency. `--strict` also fails on
 * warnings; `--target` narrows the preflight to the rows you intend to run.
 */
async function cmdDoctor(args: Args): Promise<number> {
  const matrixPath = resolve(args.flags["matrix"] ?? "mc-test.yml");
  const strict = args.flags["strict"] === "true";

  // Load the matrix defensively: a parse error is itself a reported check rather
  // than a stack trace, so doctor still prints the host-level findings.
  let matrix: MatrixFile | undefined;
  let matrixError: string | undefined;
  if (existsSync(matrixPath)) {
    try {
      matrix = loadMatrix(matrixPath);
    } catch (err) {
      matrixError = err instanceof Error ? err.message : String(err);
    }
  }

  let targets = matrix?.targets ?? [];
  const sel = args.flags["target"];
  if (sel && sel !== "all" && matrix) {
    const ids = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const picked: MatrixTarget[] = [];
    for (const id of ids) {
      const t = findTarget(matrix, id);
      if (!t) {
        console.error(`target '${id}' not found in ${matrixPath}`);
        return 2;
      }
      picked.push(t);
    }
    targets = picked;
  }

  const workDir = resolve(matrix?.provision?.workDir ?? ".mc-test/run");
  const report = await buildPreflight({ matrixPath, targets, workDir, matrixError });

  console.log(
    `mc-test doctor — preflight for ${report.targetCount} target(s)${sel && sel !== "all" ? ` (--target ${sel})` : ""}\n`,
  );
  console.log(formatReport(report, { strict }));

  // Network/ports are host conditions rather than declared dependencies, so they
  // stay advisory (an offline run against a warm cache is perfectly valid).
  let net = false;
  try {
    net = (await fetch("https://fill.papermc.io/v3/projects/paper")).ok;
  } catch {
    net = false;
  }
  if (!net) console.log("\n  ! PaperMC fill API unreachable (offline? cached server jars still work)");
  try {
    await findFreePort("127.0.0.1", 25700, 25899);
  } catch {
    console.log("  ! no free port in 25700–25899");
  }

  return exitCode(report, { strict });
}

/** Top-level usage, printed on `--help`/`-h`/`help`/no-command and on an unknown command. */
const USAGE = `mc-test — automated testing for Minecraft plugins & mods

usage: mc-test <command> [options]

commands:
  run <stepfile.mctest.yml> [more...]   run test(s) against the matrix
        [--target <id>|<id,id,...>|all] [--matrix mc-test.yml]
        [--plugin built-sut.jar] [--out dir] [--fail-on-skip]
        [--concurrency N|auto] (-j)     run the (target × test) matrix in parallel
        [--pair]                        zip stepfiles↔targets 1:1 (not cross-product)
        [--keep]                        retain every env dir under .mc-test/run (inspect)
        [--reuse]                       rapid dev: reuse+reset one env dir per target
        [--no-share]                    don't share libraries/cache/versions across runs
        [--no-preflight]                skip the pre-session dependency check
        [--strict-preflight]            refuse to run a degraded session (any unmet dep)
        [--events <stdout|stderr|file>[,…]] NDJSON run events for a live consumer (several sinks: each gets every line)
        [--coverage <a.*,b.*>]          JaCoCo coverage per case of these classes (or a target's coverage:)
        [--video [fps]]                 film each rendered-client case off its private Xvfb (Linux;
                                        default 4 fps) into <artifacts>/video/ — MP4 when ffmpeg is
                                        on PATH or MC_TEST_FFMPEG names one, else frames + frames.ffconcat
  run --features [mc-test/features.yml] run a project's APPROVED expectations, in order, on one boot per
                                        target: check macros judged by the runner, by-hand ones listed
        [--section <s>] [--expectation <id>]   only one section / feature / expectation
        [--at-bench]                    a person is there: by-hand steps and macro pauses ask them
        [--agent ws://host:port/mctp]   use a bench server that's already running (its world as it is)
        [--agent-token <t>]             its handshake token (else MCTEST_AGENT_TOKEN)
  watch --agent ws://host:port/mctp     judge every macro run on a running bench server — a /m typed in
                                        game included — as it happens; each run is a case (origin: bench)
        [--events <stdout|stderr|file>] [--out <dir>] [--runs <n>] [--agent-token <t>] [--target <name>]
  crawl <profile.explore.yml> --target <id> [--matrix mc-test.yml] [--out dir]
           [--coverage <class-patterns>] [--seed <seed>] [--macros <folders>]
           breadth-first player exploration; evidence, replay profiles, guide and optional server code coverage

  explore [--features mc-test/features.yml] [--section <s>]   a bench server as MCP tools on stdio, for an
                                        Explore session: run macros (judged), drive actors, read what players
                                        are told and what menus show, propose expectations (never anything else)
        (--matrix mc-test/mc-test.yml --target <id> | --agent ws://host:port/mctp [--agent-token <t>] [--scratch <dir>])
  dev start --target <id> [--matrix mc-test.yml] [--session <name>] [--idle <minutes>]
                                        keep one server (and rendered client) running between checks
  dev test <stepfile.mctest.yml> [more...] | --features   run checks on it, each from a known state
        [--reset auto|clean|none]       auto: verified reset, else a clean restart (default)
        plus run's --out/--events/--fail-on-skip/--section/--expectation
  dev apply [--build "<cmd>"] [--no-build] [--restart]   build, then load the edit: hot swap where dev.hotSwap
                                        allows it, else restart only the side whose jar changed
  dev restart [--side server|client|both] · dev reset [--clean] · dev reconnect
  dev inspect [--query <q>] [--plugin <p>] [--args <json>] [--block=x,y,z] [--entities=x,y,z,radius] [--screen]
  dev screenshot · dev status · dev logs [--side server|client|session] [--lines <n>] [--since-change] · dev stop
        every dev command takes [--session <name>] and [--json]
  dev mcp [--matrix mc-test.yml]        the same commands as MCP tools on stdio, for an agent
  validate-features [features.yml]      check a features file: ids, how (macros via GuideCheck, test files),
        [--guide <md>[,<md>]]           approval pins; with --guide, boxes ↔ expectations both ways
        [--macros <dir>] [--lang <en_us.json>]
  validate <check.mctest.yml> [more...] run TODAY's check against ANOTHER COMMIT's code —
        --against-commit <sha>          the lab controls (docs/AUTHORING.md, spec §5)
        [--expect-fail]                 negative control: it MUST go red (default: must be green)
        [--expect-cases "d=v,d=v"]      ...on exactly these combinations, and no others
        [--repo <path>] [--build "<cmd>"] [--artifact <jar>] [--keep]
        plus run's --target/--matrix/--out/--events
  list                                  list targets in the matrix [--matrix mc-test.yml]
  doctor                                preflight the deps your matrix needs — JDK, disk,
                                        agent jars, Gradle, display/Docker rendered image.
                                        Exits non-zero per unmet dependency, with a fix.
        [--matrix mc-test.yml] [--target <id>|<id,id,...>] [--strict]
  clean                                 reclaim .mc-test/run env dirs [--all] [--runtime] [--dry-run]
  coverage export --ide <classesDir>    write the run's coverage as an .exec IntelliJ shows
        [--out intellij.exec] [--report mc-test-report] [--target <id>]
  init                                  scaffold mc-test.yml + a sample test [--dir <dir>]
  init-ci                               scaffold a GitHub Actions workflow that runs your
                                        tests + publishes report.html [--dir <dir>]
        [--standalone]                  self-contained workflow (no reusable-workflow dep)
        [--build-command <cmd>] [--tests <glob>] [--agents "a b"] [--engine-ref <ref>]

docs: docs/GETTING_STARTED.md · docs/AUTHORING.md · docs/CI.md`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];

  // Help is a first-class request, not an error: `--help` (a parsed flag), `-h` or
  // `help` (a positional), or no command at all prints usage to STDOUT and exits 0.
  // `mc-test --help` must be a clean success — it is the CI smoke test and a stated
  // v1.0 acceptance gate. (A genuinely unknown command still errors to stderr, below.)
  if (
    args.flags["help"] === "true" ||
    command === undefined ||
    command === "-h" ||
    command === "help"
  ) {
    console.log(USAGE);
    process.exit(0);
  }

  let code: number;
  try {
    switch (command) {
      case "run":
        code = await cmdRun(args);
        break;
      case "validate":
        code = await cmdValidate(args);
        break;
      case "list":
        code = cmdList(args);
        break;
      case "init":
        code = cmdInit(args);
        break;
      case "init-ci":
        code = cmdInitCi(args);
        break;
      case "doctor":
        code = await cmdDoctor(args);
        break;
      case "clean":
        code = cmdClean(args);
        break;
      case "coverage":
        code = await cmdCoverage(args);
        break;
      case "validate-features":
        code = await cmdValidateFeatures(args);
        break;
      case "watch":
        code = await cmdWatch(args);
        break;
      case "explore":
        code = await cmdExplore(args);
        break;
      case "crawl":
        code = await cmdCrawl(args);
        break;
      case "dev":
        code = await cmdDev(args, devHost());
        break;
      default:
        console.error(`mc-test: unknown command '${command}'\n`);
        console.error(USAGE);
        code = 2;
    }
  } catch (err) {
    // loadSteps/loadMatrix/provision embed helpful messages (file path, parse error);
    // surface them as one line rather than dumping a raw Node stack trace at the user.
    console.error(`mc-test: ${err instanceof Error ? err.message : String(err)}`);
    code = 2;
  }
  process.exit(code);
}

void main();
