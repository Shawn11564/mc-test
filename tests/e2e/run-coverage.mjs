#!/usr/bin/env node
/**
 * Per-case code coverage through `mc-test run` (commandcenter spec/50 §3.2, §4.3): can the runner tell which case ran
 * which line of a mod, on each loader? For each lane this writes an mc-test.yml whose target has
 * `coverage: { includes }` and `macros:`, and a step file whose two matrix cases each run one check macro as an op
 * actor; then runs it with the real CLI. The runner puts the JaCoCo agent on the server JVM through the provisioner's
 * `jvmArgs` (`output=tcpserver` + `classdumpdir`), dumps and resets after boot, after each case and at teardown, and
 * reports every case against the class dump into results.json. The e2e then checks, from results.json and the files
 * the run left:
 *
 *   1. both cases ran green, and the boot ran the SUT's entry class (instrumentation works under the loader);
 *   2. attribution: each case covers its own marker lines and NOT the other case's (the negative control);
 *   3. the loader-rewrite hazard: against the deployed jar, exactly the classes the loader rewrites don't match
 *      their execution data (Fabric strips @Environment members), so a jar-based report reads them as not run (a false
 *      red); results.json, reported against the class dump, has no mismatch on any lane;
 *   4. classes that never loaded still show (as not run), and mixin sources are n/a, not uncovered;
 *   5. IntelliJ: `mc-test coverage export --ide <classes>` writes intellij.exec keyed to the IDE's classes, which must
 *      match every one of them, cover exactly the lines the class dump covers, and leave only stripped methods behind.
 *
 * Lanes:
 *   neoforge      SUT = MapFactions (--sut, default ../MapFactions): `raid start` vs founding a bank + faction.
 *   fabric        SUT = mc-test's own server-fabric agent (a remapped Fabric mod with a mixin), plus Fabric API under
 *                 JaCoCo: `/macro list` vs `/actor list`.
 *   fabric-strip  SUT = tests/fixtures/fabric-env-strip (`./gradlew build` there): `/covfix plain` vs `/covfix shared`.
 *
 * A lane whose SUT, agent jar or sources are missing is an honest skip. Needs the runner built (`npm run build`).
 * Leaves each run under .mc-test/coverage-e2e/<lane>-<stamp>/.
 *
 *   node tests/e2e/run-coverage.mjs [neoforge|fabric|fabric-strip] [--sut ../MapFactions]   (default: every lane)
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveArtifact } from "../../packages/runner/dist/provision/sources.js";
import { resolveJavaForMc } from "../../packages/runner/dist/provision/jdk.js";

const run = promisify(execFile);

const JACOCO_CLI = {
  url: "https://repo1.maven.org/maven2/org/jacoco/org.jacoco.cli/0.8.12/org.jacoco.cli-0.8.12-nodeps.jar",
  sha256: "594c01125b84864a7fc5a9efab19b71b7de36b27346863f6d7cd0cd45400ceb0",
};
const MC = "1.21.1";
const CLI = resolve("packages/runner/dist/cli.js");
const CACHE = resolve(".mc-test/cache");
/** The env-strip fixture mod (tests/fixtures/fabric-env-strip): `./gradlew build` there first. */
const FIXTURE = resolve("tests/fixtures/fabric-env-strip");

const argSut = process.argv.indexOf("--sut");
const SUT_DIR = resolve(argSut > 0 ? process.argv[argSut + 1] : "../MapFactions");
const wanted = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--sut");

/** The newest built jar in `dir` matching `re`, skipping sources/slim jars. */
function newestJar(dir, re) {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir).filter((f) => re.test(f) && !/sources|slim/.test(f)).map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

const FABRIC_API = { modrinth: { project: "fabric-api", loader: "fabric", gameVersion: MC }, as: "fabric-api.jar" };

const LANES = [
  {
    id: "neoforge",
    agent: "server-neoforge",
    agentJar: "agents/server-neoforge/build/libs/agent-server-neoforge-1.21.1.jar",
    sutJar: () => newestJar(join(SUT_DIR, "build/libs"), /^mapfactions-.*\.jar$/),
    sources: join(SUT_DIR, "src/main/java"),
    ideClasses: join(SUT_DIR, "build/classes/java/main"),
    pkg: "dev/mrshawn/mapfactions",
    includes: ["dev.mrshawn.mapfactions.*"],
    entry: "MapFactions",
    target: (sutJar) => ({ loader: "neoforge", loaderVersion: "21.1.234", mods: [{ path: sutJar, as: "mapfactions.jar" }] }),
    // Check A: a player in no faction tries to start a raid. Check B: found bank Capital, then faction North.
    macros: {
      "check-a": ["-/mapfactions raid start"],
      "check-b": ["/mapfactions admin bank create Capital", "/faction create North Capital"],
    },
    markers: {
      "check-a": [["raid/RaidService.java", "mapfactions.raid.error.not_leader_or_head"]],
      "check-b": [["org/OrgService.java", "\"mapfactions.bank.created\""], ["org/OrgService.java", "\"mapfactions.faction.created\""]],
    },
    mixins: true,
  },
  {
    id: "fabric",
    agent: "server-fabric",
    agentJar: "agents/server-fabric/build/libs/agent-server-fabric-1.21.1.jar",
    sutJar: () => resolve("agents/server-fabric/build/libs/agent-server-fabric-1.21.1.jar"), // the agent IS the SUT
    sources: resolve("agents/server-fabric/src/main/java"),
    ideClasses: resolve("agents/server-fabric/build/classes/java/main"),
    pkg: "io/mctest/agent/serverfabric",
    includes: ["io.mctest.agent.serverfabric.*", "net.fabricmc.fabric.*"],
    entry: "McTestServerMod",
    target: () => ({ loader: "fabric", loaderVersion: "0.16.5", mods: [FABRIC_API] }),
    // Check A: list the macros. Check B: list the actors (Alice is one).
    macros: { "check-a": ["/macro list"], "check-b": ["/actor list"] },
    markers: {
      "check-a": [["mappings/MacroCommands.java", "String needle = filter.toLowerCase(Locale.ROOT);"]],
      "check-b": [["mappings/ActorCommands.java", "\" [session]\""]],
    },
    mixins: true,
  },
  {
    id: "fabric-strip",
    agent: "server-fabric",
    agentJar: "agents/server-fabric/build/libs/agent-server-fabric-1.21.1.jar",
    sutJar: () => resolve(FIXTURE, "build/libs/fixture-env-strip-1.21.1.jar"),
    sources: resolve(FIXTURE, "src/main/java"),
    ideClasses: resolve(FIXTURE, "build/classes/java/main"),
    // In the IDE's class the stripped method exists; it never ran on the server, so it must read as not run.
    ideNotRun: [["Shared.java", "MinecraftClient.getInstance()"]],
    ideNotCarried: ["clientOnly"],
    pkg: "io/mctest/fixture/envstrip",
    includes: ["io.mctest.fixture.envstrip.*"],
    entry: "EnvStripMod",
    // Shared has a client-only (@Environment(CLIENT)) method that Fabric strips on a dedicated server, so the bytes
    // that run aren't the jar's. Plain has none: the control.
    rewritten: ["Shared"],
    target: (sutJar) => ({ loader: "fabric", loaderVersion: "0.16.5", mods: [FABRIC_API, { path: sutJar, as: "fixture-env-strip.jar" }] }),
    macros: { "check-a": ["/covfix plain"], "check-b": ["/covfix shared"] },
    markers: {
      "check-a": [["Plain.java", "// coverage marker: plain"]],
      "check-b": [["Shared.java", "// coverage marker: shared"]],
    },
  },
];

const failures = [];
let currentLane = "";
function assert(cond, label) {
  console.log(`  ${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures.push(`${currentLane}: ${label}`);
  return cond;
}

/** {ci, mi} for one line of one source file in a JaCoCo XML report; null when the line has no code. */
function lineCoverage(xml, pkg, file, nr) {
  const pkgStart = xml.indexOf(`<package name="${pkg}">`);
  if (pkgStart < 0) return null;
  const block = xml.slice(pkgStart, xml.indexOf("</package>", pkgStart));
  const sfStart = block.indexOf(`<sourcefile name="${file}">`);
  if (sfStart < 0) return null;
  const sf = block.slice(sfStart, block.indexOf("</sourcefile>", sfStart));
  const m = sf.match(new RegExp(`<line nr="${nr}" mi="(\\d+)" ci="(\\d+)"`));
  return m ? { mi: Number(m[1]), ci: Number(m[2]) } : null;
}

/** The report's LINE counter for one class, e.g. {missed, covered}. */
function classLines(xml, className) {
  const at = xml.indexOf(`<class name="${className}"`);
  if (at < 0) return null;
  if (xml[xml.indexOf(">", at) - 1] === "/") return { missed: 0, covered: 0 }; // <class …/>: no code, no counters
  const counters = [...xml.slice(at, xml.indexOf("</class>", at))
    .matchAll(/<counter type="LINE" missed="(\d+)" covered="(\d+)"\/>/g)];
  const last = counters.at(-1);
  return last ? { missed: Number(last[1]), covered: Number(last[2]) } : null;
}

const mismatches = (out) => out.split(/\r?\n/).filter((l) => /does not match/i.test(l));

function yaml(value, indent = "") {
  // Just enough YAML for a generated mc-test.yml / step file: JSON is valid YAML.
  return `${indent}${JSON.stringify(value, null, 2).split("\n").join(`\n${indent}`)}\n`;
}

async function runLane(lane) {
  currentLane = lane.id;
  console.log(`\n=== ${lane.id} ${MC} ===`);
  const sutJar = lane.sutJar();
  if (!sutJar || !existsSync(sutJar)) return console.log(`SKIP ${lane.id}: the SUT isn't built (${sutJar ?? "no jar"})`);
  if (!existsSync(lane.agentJar)) return console.log(`SKIP ${lane.id}: ${lane.agentJar} isn't built`);
  if (!existsSync(lane.sources)) return console.log(`SKIP ${lane.id}: no sources at ${lane.sources}`);

  const outDir = resolve(".mc-test/coverage-e2e", `${lane.id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const reportDir = join(outDir, "report");
  const macroDir = join(outDir, "macros");
  mkdirSync(macroDir, { recursive: true });
  writeFileSync(join(macroDir, "checks.macro"), Object.entries(lane.macros)
    .map(([name, lines]) => `macro ${name}\n${lines.map((l) => `  ${l}`).join("\n")}\nend\n`).join("\n"));
  const targetId = `${lane.id}-${MC}`;
  writeFileSync(join(outDir, "mc-test.yml"), yaml({
    version: 1,
    provision: { eulaAccepted: true, bindHost: "127.0.0.1", cacheDir: CACHE, workDir: join(outDir, "run"), keepOnFailure: false },
    targets: [{
      id: targetId, mc: MC, driver: "server", agents: [lane.agent], ops: ["Alice"], macros: macroDir,
      agentSources: { [lane.agent]: { path: resolve(lane.agentJar) } },
      coverage: { includes: lane.includes },
      ...lane.target(sutJar),
    }],
  }));
  writeFileSync(join(outDir, "checks.mctest.yml"), yaml({
    name: "coverage-checks",
    requires: { benchMacros: true },
    matrix: { check: { values: Object.keys(lane.macros) } },
    steps: [{ spawnFakePlayer: { name: "Alice" } }, { macro: { name: "$check", as: "Alice" } }],
  }));
  console.log(`SUT jar: ${sutJar}\nout: ${outDir}`);

  // The run itself: the real CLI, nothing in the environment (no JAVA_TOOL_OPTIONS).
  const env = { ...process.env };
  delete env.JAVA_TOOL_OPTIONS;
  const cli = await run(process.execPath, [CLI, "run", join(outDir, "checks.mctest.yml"), "--matrix", join(outDir, "mc-test.yml"),
    "--target", targetId, "--out", reportDir], { env, maxBuffer: 64 << 20 }).catch((e) => e);
  const console_ = `${cli.stdout ?? ""}${cli.stderr ?? ""}`;
  writeFileSync(join(outDir, "cli.log"), console_);
  const resultsPath = join(reportDir, "results.json");
  if (!assert(existsSync(resultsPath), `mc-test run wrote results.json (exit ${cli.code ?? 0}; log in cli.log)`)) return;
  const results = JSON.parse(readFileSync(resultsPath, "utf8"));
  const caseOf = (check) => results.cases.find((c) => c.id === `coverage-checks[check=${check}]@${targetId}`);
  const cov = results.coverage?.find((c) => c.target === targetId);

  console.log("--- the run ---");
  assert(Object.keys(lane.macros).every((c) => caseOf(c)?.status === "pass"),
    `both check cases are green (${Object.keys(lane.macros).map((c) => `${c}=${caseOf(c)?.status}`).join(", ")})`);
  if (!assert(cov != null, "results.json has the target's coverage")) return;
  assert(/^jacoco /.test(cov.tool) && cov.includes.join() === lane.includes.join(), `coverage is JaCoCo over ${cov.includes.join(", ")}`);
  assert(Object.keys(lane.macros).every((c) => caseOf(c)?.coverage?.exec && existsSync(join(reportDir, caseOf(c).coverage.exec))),
    "every case has its own .exec on disk");
  assert(cov.mismatches.length === 0, `against classdumpdir, every class matches its execution data (${cov.mismatches.length} mismatches)`);
  const entryFile = `${lane.pkg}/${lane.entry}.java`;
  assert((cov.files[entryFile]?.covered.length ?? 0) > 0, `the run covers the SUT's entry class ${lane.entry} (${cov.files[entryFile]?.covered.length ?? 0} lines)`);

  console.log("--- attribution, per case (results.json) ---");
  const marks = Object.entries(lane.markers).flatMap(([owner, list]) => list.map(([file, needle]) => {
    const lines = readFileSync(join(lane.sources, lane.pkg, file), "utf8").split(/\r?\n/);
    const nr = lines.findIndex((l) => l.includes(needle)) + 1;
    if (nr === 0) throw new Error(`${needle} not found in ${file}`);
    const slash = file.lastIndexOf("/");
    return { owner, file, nr, source: `${lane.pkg}/${file}`, pkg: `${lane.pkg}${slash < 0 ? "" : `/${file.slice(0, slash)}`}`,
      base: file.slice(slash + 1), cls: `${lane.pkg}/${file.replace(/\.java$/, "")}` };
  }));
  for (const check of Object.keys(lane.macros)) {
    const lines = caseOf(check)?.coverage?.lines ?? {};
    for (const m of marks) {
      const hit = (lines[m.source] ?? []).includes(m.nr);
      if (m.owner === check) assert(hit, `${check} covers ${m.base}:${m.nr}`);
      else assert(!hit && (cov.files[m.source]?.lines ?? []).includes(m.nr), `${check} does NOT cover ${m.base}:${m.nr} (a line with code)`);
    }
  }

  console.log("--- never-loaded classes and mixins ---");
  const notRun = Object.entries(cov.files).filter(([, f]) => f.covered.length === 0 && f.lines.length > 0).length;
  console.log(`  ${Object.keys(cov.files).length} source files, ${notRun} never run; ${cov.lines.covered}/${cov.lines.total} lines`);
  if (lane.mixins) {
    assert(cov.na.length > 0 && cov.na.every((s) => !(s in cov.files)),
      `mixin sources are n/a, not uncovered (${cov.na.length}, e.g. ${cov.na.slice(0, 2).join(", ")})`);
  }

  // The loader-rewrite hazard, independently of the runner: the same execs reported against the jar as deployed.
  console.log("--- the loader-rewrite hazard (against the deployed jar) ---");
  const cliJar = await resolveArtifact(JACOCO_CLI, join(CACHE, "jacoco"));
  const javaPath = await resolveJavaForMc(MC, { cacheDir: CACHE });
  const jacoco = async (...args) => {
    const r = await run(javaPath, ["-jar", cliJar, ...args], { env, maxBuffer: 64 << 20 });
    return r.stdout + r.stderr;
  };
  const classesDir = join(outDir, "jar-classes");
  mkdirSync(classesDir, { recursive: true });
  const props = await run(javaPath, ["-XshowSettings:properties", "-version"], { env });
  const javaHome = (props.stdout + props.stderr).match(/^\s*java\.home = (.+)$/m)?.[1]?.trim();
  await run(join(javaHome, "bin", process.platform === "win32" ? "jar.exe" : "jar"), ["xf", sutJar, lane.pkg], { cwd: classesDir, env });
  const allExec = join(reportDir, cov.exec);
  const dumps = cov.classdump.map((d) => join(reportDir, d));
  const report = async (exec, classfiles, tag) => {
    const out = await jacoco("report", exec, ...classfiles.flatMap((c) => ["--classfiles", c]), "--sourcefiles", lane.sources,
      "--xml", join(outDir, `${tag}.xml`));
    return { out, xml: readFileSync(join(outDir, `${tag}.xml`), "utf8") };
  };
  const vsJar = await report(allExec, [classesDir], "all-vs-jar");
  const vsDump = await report(allExec, dumps, "all-vs-dump");
  const rewritten = [...new Set(mismatches(vsJar.out).map((l) => l.match(/class (\S+) /)?.[1]).filter(Boolean))]
    .filter((c) => c.startsWith(`${lane.pkg}/`)).sort();
  const expected = (lane.rewritten ?? []).map((c) => `${lane.pkg}/${c}`).sort();
  assert(rewritten.join() === expected.join(), expected.length
    ? `against the jar, exactly the rewritten SUT classes don't match: ${rewritten.join(", ") || "none"}`
    : `against the jar, every SUT class matches (the loader ran the jar's bytes)${rewritten.length ? `: ${rewritten.join(", ")}` : ""}`);
  assert(mismatches(vsDump.out).length === 0, "against the run's class dumps, every class matches");
  for (const m of marks.filter((mk) => rewritten.includes(mk.cls))) {
    const caseExec = join(reportDir, caseOf(m.owner).coverage.exec);
    const jarSide = lineCoverage((await report(caseExec, [classesDir], `${m.owner}-vs-jar`)).xml, m.pkg, m.base, m.nr);
    const hit = (caseOf(m.owner).coverage.lines[m.source] ?? []).includes(m.nr);
    assert(!(jarSide?.ci > 0) && hit,
      `${m.base}:${m.nr} reads NOT covered against the jar [ci=${jarSide?.ci ?? "-"}] but covered in results.json: the false red classdumpdir fixes`);
  }

  console.log("--- IntelliJ (mc-test coverage export --ide) ---");
  if (!lane.ideClasses || !existsSync(lane.ideClasses)) {
    console.log(`  skipped: no IDE classes at ${lane.ideClasses}`);
    return;
  }
  const ideExec = join(outDir, "intellij.exec");
  const exp = await run(process.execPath, [CLI, "coverage", "export", "--ide", lane.ideClasses, "--report", reportDir, "--out", ideExec,
    "--target", targetId], { env }).catch((e) => e);
  const expOut = `${exp.stdout ?? ""}${exp.stderr ?? ""}`;
  for (const l of expOut.trim().split(/\r?\n/)) console.log(`  ${l.trim()}`);
  if (!assert(existsSync(ideExec), "mc-test coverage export wrote intellij.exec")) return;
  const ide = await report(ideExec, [lane.ideClasses], "intellij");
  assert(mismatches(ide.out).length === 0, `the re-keyed .exec matches every IDE class (${mismatches(ide.out).length} mismatches)`);
  const notCarried = expOut.split(/\r?\n/).flatMap((l) => l.match(/so not run: (.+)$/)?.[1].split(", ") ?? []);
  assert([...new Set(notCarried)].sort().join() === [...(lane.ideNotCarried ?? [])].sort().join(),
    `only the stripped methods are left behind (${notCarried.join(", ") || "none"})`);
  // Nothing that ran may go missing: per SUT class, the IDE view covers exactly the lines the class dump covers.
  const lost = [...vsDump.xml.matchAll(/<class name="([^"]+)"/g)].map((m) => m[1])
    .filter((cls) => cls.startsWith(`${lane.pkg}/`))
    .map((cls) => ({ cls, dump: classLines(vsDump.xml, cls)?.covered ?? 0, ide: classLines(ide.xml, cls)?.covered ?? 0 }))
    .filter((c) => c.dump !== c.ide);
  assert(lost.length === 0, `every SUT class covers the same lines in the IDE as in the class dump${lost.length ? `: ${lost.slice(0, 4).map((c) => `${c.cls} ${c.dump}→${c.ide}`).join(", ")}` : ""}`);
  for (const m of marks) {
    const c = lineCoverage(ide.xml, m.pkg, m.base, m.nr);
    assert(c?.ci > 0, `in the IDE's classes, ${m.base}:${m.nr} reads covered [ci=${c?.ci ?? "-"}]`);
  }
  for (const [file, needle] of lane.ideNotRun ?? []) {
    const nr = readFileSync(join(lane.sources, lane.pkg, file), "utf8").split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;
    const c = lineCoverage(ide.xml, lane.pkg, file, nr);
    assert(c != null && c.ci === 0 && c.mi > 0, `in the IDE's classes, the stripped ${file}:${nr} reads not run`);
  }
  console.log(`  open in IntelliJ: ${ideExec}`);
}

async function main() {
  for (const lane of LANES.filter((l) => !wanted || l.id === wanted)) await runLane(lane);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}): ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log("\nCoverage through mc-test run PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
