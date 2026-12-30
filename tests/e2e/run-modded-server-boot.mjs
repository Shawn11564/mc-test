#!/usr/bin/env node
/**
 * F5 real-boot E2E harness — MODDED SERVERS. Boots a real Fabric/Forge/NeoForge dedicated
 * server per loader (no display needed), downloads a real third-party mod from Modrinth
 * (FerriteCore), and asserts over MCTP that the loader actually loaded it — the
 * `truth.assertPluginState { mod.loaded }` query against the co-selected server-* truth agent,
 * driven by the cost-1 `server` driver (a server-truth-only session, NO player join).
 *
 *   node tests/e2e/run-modded-server-boot.mjs
 *
 * Prereqs: the runner built (`npm run build`). The server-* truth agents are ACCEPTANCE-ONLY
 * (ForgeGradle/NeoGradle/Loom + network + mappings), so this harness GATES each loader on its
 * built agent jar: a loader whose agent is not built is an HONEST SKIP (printed, not a failure) —
 * never a false green. Fabric (Loom) is the showcase most likely to build in the e2e lane.
 *
 * It asserts step markers, not just exit codes, so a false green (exit 0 without the real
 * mod.loaded assertion) is caught.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const CLI = "packages/runner/dist/cli.js";
const MATRIX = "tests/e2e/modded-server.matrix.yml";
const POSITIVE = "examples/regions/regions.modloaded.mctest.yml";
const NEGATIVE = "tests/e2e/modloaded-negative.mctest.yml";
// World-truth + fixtures: drives the agent's actual block-read + gamerule/time/weather Mojmap paths
// (not just the loader-presence probe), with a negative control that asserts a wrong block id → RED.
const WORLDTRUTH = "examples/regions/regions.worldtruth.mctest.yml";
const WORLDTRUTH_NEGATIVE = "tests/e2e/worldtruth-negative.mctest.yml";

const LOADERS = [
  { id: "fabric", target: "fabric-server-1.21", jar: "agents/server-fabric/build/libs/agent-server-fabric.jar" },
  { id: "neoforge", target: "neoforge-server-1.21", jar: "agents/server-neoforge/build/libs/agent-server-neoforge.jar" },
  { id: "forge", target: "forge-server-1.20.1", jar: "agents/server-forge/build/libs/agent-server-forge.jar" },
];

/** Run the CLI once; return { exit, out } with stdout+stderr combined. */
function runCase(stepFile, target, out = "mc-test-report") {
  const r = spawnSync(
    process.execPath,
    [CLI, "run", stepFile, "--target", target, "--matrix", MATRIX, "--out", out],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return { exit: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Assert exit code + that every `includes` marker is present (and no `excludes`). */
function check(label, { exit, out }, expectExit, includes = [], excludes = []) {
  const problems = [];
  if (exit !== expectExit) problems.push(`exit ${exit} (expected ${expectExit})`);
  for (const m of includes) if (!out.includes(m)) problems.push(`missing marker: ${JSON.stringify(m)}`);
  for (const m of excludes) if (out.includes(m)) problems.push(`forbidden marker present: ${JSON.stringify(m)}`);
  const ok = problems.length === 0;
  console.log(`${ok ? "✓ PASS" : "✗ FAIL"}  ${label}`);
  if (!ok) {
    for (const p of problems) console.log(`        - ${p}`);
    console.log(
      out
        .split("\n")
        .filter((l) => /PASSED|FAILED|SKIPPED|mod\.loaded|boot-log|ferritecore|error|Error/i.test(l))
        .map((l) => `        ${l}`)
        .join("\n"),
    );
  }
  return ok;
}

if (!existsSync(CLI)) {
  console.error("runner not built — run: npm run build");
  process.exit(2);
}

const results = [];
// The builds name their jars after the Minecraft version; the CLI resolves either name.
const isBuilt = ({ jar, target }) => existsSync(jar) || existsSync(jar.replace(/\.jar$/, `-${{ "fabric-server-1.21": "1.21.1", "neoforge-server-1.21": "1.21.1", "forge-server-1.20.1": "1.20.1" }[target]}.jar`));
const built = LOADERS.filter(isBuilt);
for (const { id, jar } of LOADERS.filter((l) => !isBuilt(l))) {
  console.log(`○ SKIP  ${id} modded server — ${jar} not built (acceptance-only; build with the ${id} toolchain)`);
}

if (built.length) {
  // ONE aggregated positive run across every built loader → a single mc-test-report/report.html
  // with one green card per loader (each: modded server boots + FerriteCore downloaded from
  // Modrinth + mod.loaded = true over MCTP; no player joined — driver: server).
  results.push(
    check(
      `modded servers boot + download FerriteCore + mod.loaded GREEN over MCTP (${built.map((l) => l.id).join(", ")})`,
      runCase(POSITIVE, built.map((l) => l.target).join(",")),
      0,
      ["PASSED (", "mod.loaded = true", "ferritecore"],
    ),
  );
  // NEGATIVE control — only meaningful with a real agent: a mod that ISN'T installed → RED. Written
  // to a separate out dir so the main report.html keeps showing the green positive run.
  const fabric = built.find((l) => l.id === "fabric") ?? built[0];
  results.push(
    check(
      "negative: asserting an absent mod is loaded → RED (not a rubber stamp)",
      runCase(NEGATIVE, fabric.target, "mc-test-report/_negative"),
      1,
      ["FAILED (", "assertPluginState: FAILED"],
    ),
  );

  // WORLD-TRUTH + FIXTURES: the SAME servers, a richer test that drives each agent's real block-read +
  // gamerule/time/weather Mojmap paths over MCTP (runtime verification of mappings/Names.java beyond the
  // mod.loaded probe). Aggregated across every built loader → one report card per loader.
  results.push(
    check(
      `modded servers world-truth + fixtures GREEN over MCTP (${built.map((l) => l.id).join(", ")})`,
      runCase(WORLDTRUTH, built.map((l) => l.target).join(","), "mc-test-report/_worldtruth"),
      0,
      ["PASSED (", "minecraft:bedrock", "minecraft:air", "fixture gamerule", "fixture reset"],
    ),
  );
  // NEGATIVE control for world-truth: assert a block id that isn't there → RED (proves getBlock's
  // `expect` reads REAL world state, not a rubber stamp).
  results.push(
    check(
      "negative: asserting a wrong block id → RED (world-truth isn't a rubber stamp)",
      runCase(WORLDTRUTH_NEGATIVE, fabric.target, "mc-test-report/_worldtruth_negative"),
      1,
      ["FAILED (", "block assertion failed"],
    ),
  );
}

if (built.length === 0) {
  console.log("\nNo server-* agent jars are built — every modded-server boot was honestly skipped");
  console.log("(the agents are acceptance-only). Build e.g. agents/server-fabric (Loom) to run the real boots.");
  console.log("The cost-1 `server` driver, mod.loaded probe, and modrinth resolver are covered offline by the unit suites.");
  process.exit(0);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} modded-server E2E checks passed (${built.length} loader(s) with a built agent).`);
process.exit(passed === results.length ? 0 : 1);
