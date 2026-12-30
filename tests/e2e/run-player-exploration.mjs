#!/usr/bin/env node
/** Real Paper + Mineflayer regression: discovery, isolation, two clients, negative oracle, replay, JaCoCo. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { stringify } from "yaml";

const dir = resolve(".mc-test/player-exploration-e2e");
mkdirSync(dir, { recursive: true });
const cli = resolve("packages/runner/dist/cli.js");
const paper = process.env.MC_TEST_PAPER_JAR;
const matrix = join(dir, "matrix.yml");
const required = [cli, "agents/server-bukkit/build/libs/mc-test-agent-bukkit.jar", "examples/regions/plugin/target/regions-plugin.jar"];
for (const f of required) assert(existsSync(f), `Missing ${f}; build the runner, Bukkit agent, and regions plugin first`);
writeFileSync(matrix, stringify({ version: 1, provision: { eulaAccepted: true, workDir: join(dir, "run"), keepOnFailure: false, ...(process.env.MC_TEST_CACHE_DIR ? { cacheDir: process.env.MC_TEST_CACHE_DIR } : {}) }, targets: [{
  id: "exploration-paper", loader: "paper", mc: process.env.MC_TEST_MC ?? "1.20.4", driver: "headless",
  server: paper ? { path: resolve(paper) } : { paper: { project: "paper", version: "1.20.4", build: "latest" } },
  plugins: [{ path: resolve("examples/regions/plugin/target/regions-plugin.jar"), as: "regions.jar" }], agents: ["server-bukkit"],
  serverProps: { "level-seed": "exploration-e2e", "spawn-protection": 0 },
}] }));

async function run(profile, label, extra = []) {
  const file = join(dir, `${label}.explore.yml`);
  const out = join(dir, label);
  writeFileSync(file, stringify(profile));
  const code = await new Promise((resolveCode, reject) => {
    const child = spawn(process.execPath, [cli, "crawl", file, "--matrix", matrix, "--target", "exploration-paper", "--out", out, "--no-preflight", ...extra], { stdio: "inherit" });
    child.on("error", reject); child.on("exit", resolveCode);
  });
  return { code, out, report: JSON.parse(readFileSync(join(out, "exploration.json"), "utf8")) };
}

const base = { version: 1, name: "Real player exploration", players: ["Tester", "Bot2"], roots: ["or"], seed: "e2e", setup: [
  { verb: "fixture", args: { fixture: "playerPosition", args: { player: "Tester", x: 0.5, y: -60, z: 0.5 } } },
  { verb: "fixture", args: { fixture: "playerPosition", args: { player: "Bot2", x: 4.5, y: -60, z: 0.5 } } },
], discovery: { commands: false, menus: false }, budget: { depth: 1, actions: 1, settleMs: 300, durationMs: 300000 }, probes: [{ id: "created", query: "regions.exists", args: { name: "Sanctuary" } }], actions: [{
  id: "create", feature: "regions.create", when: { "facts.created": false },
  steps: [{ verb: "command", args: "or" }, { verb: "click", args: { label: "Regions" } }, { verb: "click", args: { label: "Create" } }, { player: "Bot2", verb: "command", args: "or" }, { player: "Bot2", verb: "click", args: { label: "Regions" } }],
  checks: [{ player: "Bot2", verb: "assertPluginState", args: { query: "regions.exists", args: { name: "Sanctuary" }, expect: true } }, { verb: "assertChat", args: { contains: "Region created: Sanctuary", timeoutMs: 1500 } }],
}] };
const positive = await run(base, "positive", ["--coverage", "com.example.openregions.*"]);
assert.equal(positive.code, 0, JSON.stringify(positive.report.errors));
assert(positive.report.edges.some((e) => e.status === "verified"));
assert(positive.report.codeCoverage?.explorationLines > 0, "Actual player activity must execute SUT code");
assert(positive.report.edges.some((e) => e.after?.Bot2?.menu), "Second connected client's menu must be recorded");
for (const f of readdirSync(join(positive.out, "replays"))) {
  // Exported YAML must load and execute through exactly the same front door.
  const { parse } = await import("yaml");
  const p = parse(readFileSync(join(positive.out, "replays", f), "utf8"));
  const result = await run(p, "replay");
  assert.equal(result.code, 0, JSON.stringify(result.report));
}
const negative = structuredClone(base);
negative.actions[0].checks[0].args.expect = false;
const red = await run(negative, "negative");
assert.equal(red.code, 1);
assert(red.report.edges.some((e) => e.status === "failed"), "Broken oracle must be red");

const discovered = await run({ ...base, players: ["Tester"], setup: base.setup.slice(0, 1), probes: [], actions: [], discovery: { commands: true, menus: true }, budget: { depth: 3, actions: 5, durationMs: 600000, settleMs: 300 } }, "discovery");
assert.equal(discovered.code, 0, JSON.stringify(discovered.report.errors));
assert(discovered.report.edges.some((e) => e.depth > 1 && e.action.source === "menu" && e.status === "exercised"), "Must discover and click a real menu after opening it");
assert(discovered.report.edges.some((e) => e.status === "unexplored"), "Budget gaps must remain visible");
console.log(`PASS: connected-client exploration, negative oracle, replay, BFS discovery, and code coverage. Reports: ${dir}`);
