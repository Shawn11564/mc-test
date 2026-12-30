#!/usr/bin/env node
/** Real NeoForge + two isolated rendered clients. Run on Linux under Xvfb (see PLAYER_EXPLORATION.md).
 * Fails on missing prerequisites, stale chat, incorrect authoritative state, or missing menu discovery.
 * This is sequential acceptance of the profile, followed separately by the CLI's BFS smoke lane.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, cpSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { leasePort } from "@mc-test/port-lease";
import { provisionServer } from "../../packages/runner/dist/provision/provisionServer.js";
import { defaultRegistry } from "../../packages/runner/dist/drivers/DriverRegistry.js";
import { loadExplorationProfile } from "../../packages/runner/dist/explore/Profile.js";
import { openPlayerExploration } from "../../packages/runner/dist/explore/PlayerRuntime.js";
import { stateId, updateFeatureSummary, attachExplorationCoverage } from "../../packages/runner/dist/explore/BreadthFirst.js";
import { writeExplorationReport } from "../../packages/runner/dist/explore/ExplorationReporter.js";
import { resolveJacoco, TargetCoverage } from "../../packages/runner/dist/coverage/Coverage.js";
import { freezeExplorationArtifacts } from "../../packages/runner/dist/explore/Artifacts.js";

if (process.platform !== "linux" || !process.env.DISPLAY) throw new Error("Run on Linux under xvfb-run; this test never opens a desktop window");
process.env.MC_TEST_RENDERED_LOADERS = "neoforge";
process.env.ALSOFT_DRIVERS = "null";
const root = resolve(process.env.MAPFACTIONS_ROOT ?? "../MapFactions");
const out = resolve(".mc-test/connected-factions/acceptance"); mkdirSync(out, { recursive: true });
const instanceDir = mkdtempSync(join(tmpdir(), "mc-test-connected-factions-"));
const target = { mods: [{ path: join(root, "build/libs/mapfactions-1.0.0.jar") }] };
const meta = { launch: { clientAgentJar: resolve("agents/client-neoforge/build/libs/agent-client-neoforge.jar") } };
const artifacts = await freezeExplorationArtifacts({ target, meta, agents: [{ name: "server-neoforge", jarPath: resolve("agents/server-neoforge/build/libs/agent-server-neoforge-1.21.1.jar") }], cacheDir: out, directory: join(out, "artifacts") });
const mod = target.mods[0].path, agent = target.agentSources["server-neoforge"].path, clientAgent = meta.launch.clientAgentJar;
const profile = loadExplorationProfile("examples/factions/mapfactions.connected.explore.yml");
const cacheDir = resolve(process.env.MC_TEST_SERVER_CACHE ?? ".mc-test/linux-cache");
const coverage = new TargetCoverage("connected-factions", join(out, "coverage"), { includes: ["dev.mrshawn.mapfactions.*"], excludes: ["dev.mrshawn.mapfactions.gametest.*"] }, await resolveJacoco(cacheDir), "java");
const leases = [await leasePort({ from: 26400, to: 26599 }), await leasePort({ from: 26400, to: 26599 })];
let server, runtime, capture;
const negativeControls = [];
const report = { version: 1, name: "Connected MapFactions profile acceptance", target: "connected-factions", seed: "mapfactions", profile, startedAt: new Date().toISOString(), stopReason: "acceptance", states: 0, attempts: 0, replayedActions: 0, edges: [], limitations: ["Sequential acceptance run; use crawl for breadth-first exploration.", "Setup uses an operator-created bank, appraised map, currency and teleports. Alice is an operator; Bob is an ordinary player."], errors: [], knownFeatures: [], environment: { loader: "neoforge", mc: "1.21.1", driver: "inprocess", artifacts } };
try {
  capture = await coverage.newBoot();
  server = await provisionServer({ loader: "neoforge", mc: "1.21.1", loaderVersion: "21.1.251", bindHost: "127.0.0.1", gamePort: leases[0].port, instanceDir, cacheDir, mods: [{ path: mod }], agents: [{ name: "server-neoforge", jarPath: agent, port: leases[1].port }], eulaAccepted: true, ops: ["Alice"], serverProps: { "level-type": "minecraft:flat", "level-seed": "mapfactions", "spawn-protection": 0, difficulty: "peaceful" }, jvmArgs: [capture.jvmArg], env: { MCTEST_MACROS: resolve("examples/factions/macros") }, onLog: line => { if (/MCTP listening|Done \(/.test(line)) console.log(line); } });
  coverage.addJars([mod]); await coverage.afterBoot(capture);
  runtime = await openPlayerExploration({ profile, registry: defaultRegistry(), meta: { target: "connected-factions", loader: "neoforge", mc: "1.21.1", driverPin: "inprocess", launch: { mc: "1.21.1", loader: "neoforge", loaderVersion: "21.1.251", mods: [mod], clientAgentJar: clientAgent, display: "xvfb", workDir: join(out, "clients") } }, provision: async () => ({ host: server.host, port: server.port, agents: [{ url: server.agentEndpoints[0].url, advertised: { pluginState: true, worldTruth: true, fixtures: true, benchMacros: true, fakePlayers: true } }], stop: async () => {} }) });
  let before = await runtime.observe();
  assert.equal(before.state.facts.Bob.online, true); assert.equal(before.state.facts.Alice.online, true);
  assert(before.state.players.Bob.commands.some(command => command.startsWith("faction ")), "Actual server command suggestions missing");
  assert(!before.state.players.Bob.commands.some(command => command.startsWith("mapfactions admin")), "Ordinary player received admin suggestions");
  const sequence = ["found", "uninvited", "invite", "joined", "roles", "house", "allow", "deny", "allow", "land", "outsider-unclaim", "unclaim", "left", "invite", "joined", "kick", "house-disband", "disband", "menu"];
  const path = [];
  for (const id of sequence) {
    const action = profile.actions.find(action => action.id === id);
    const edgeId = `acceptance-${report.attempts + 1}-${id}`;
    await coverage.afterCase(capture, `${edgeId}.setup`);
    const result = await runtime.perform(action);
    await coverage.afterCase(capture, edgeId);
    const after = await runtime.observe();
    report.attempts++; report.states++;
    report.edges.push({ id: edgeId, from: stateId(before), to: stateId(after), depth: path.length + 1, action, path: [...path, action], ...result, before: before.evidence, after: after.evidence });
    updateFeatureSummary(report); writeExplorationReport(out, report);
    console.log(`${result.status}: ${id}${result.detail ? ` — ${result.detail}` : ""}`);
    assert.equal(result.status, "verified", JSON.stringify(result));
    if (id === "uninvited") {
      // Repeating an old confirmation without sending a command MUST fail its fresh-chat check.
      const stale = await runtime.perform({ id: "stale-chat-negative", feature: "negative", steps: [], player: "Bob", checks: [{ verb: "assertChat", args: { contains: "haven't been invited", timeoutMs: 250 } }] });
      assert.equal(stale.status, "failed", "Old chat incorrectly satisfied a new action");
      negativeControls.push({ id: "stale-chat", ...stale });
    }
    if (id === "land") {
      const wrong = await runtime.perform({ id: "wrong-owner-negative", feature: "negative", steps: [], checks: [{ verb: "assertPluginState", args: { query: "mapfactions.player.managedClaims.count", args: { name: "Bob" }, expect: { equals: 1 } } }] });
      assert.equal(wrong.status, "failed", "Wrong ownership incorrectly passed");
      negativeControls.push({ id: "wrong-owner", ...wrong });
    }
    path.push(action); before = after;
  }
  const menuAction = before.actions.find(a => a.source === "menu" && a.player === "Alice" && String(a.steps[0].args.label).includes("Capital"));
  assert(menuAction, "No automatic menu action discovered from real inventory slots");
  const checkedMenu = { ...menuAction, checks: [{ verb: "waitForScreen", args: { titleContains: "Capital", kind: "containerGui" } }] };
  const menuId = "acceptance-20-discovered-menu";
  await coverage.afterCase(capture, `${menuId}.setup`);
  const click = await runtime.perform(checkedMenu); assert.equal(click.status, "verified", JSON.stringify(click));
  await coverage.afterCase(capture, menuId);
  const afterClick = await runtime.observe();
  report.attempts++; report.states++;
  report.edges.push({ id: menuId, from: stateId(before), to: stateId(afterClick), depth: path.length + 1, action: checkedMenu, path: [...path, checkedMenu], ...click, before: before.evidence, after: afterClick.evidence });
  console.log("PASS: two isolated clients, real command discovery, fresh chat, inventory clicks, faction lifecycle, relic placement, claim/unclaim and authoritative negative controls");
} catch (error) { report.errors.push(String(error)); process.exitCode = 1; console.error(error); }
finally {
  try { await runtime?.close(); } finally {
    try { if (capture) await coverage.beforeStop(capture); } finally {
      try { await server?.stop(); } finally { capture?.release(); leases.forEach(lease => lease.release()); }
    }
  }
  if (coverage.hasData) {
    const measured = await coverage.report(out);
    attachExplorationCoverage(report, measured);
    if (measured.target.mismatches.length) {
      report.errors.push(`Coverage bytecode mismatches: ${measured.target.mismatches.join(", ")}`);
      process.exitCode = 1;
    }
  }
  writeFileSync(join(out, "negative-controls.json"), JSON.stringify(negativeControls, null, 2));
  if (existsSync(join(instanceDir, "logs"))) cpSync(join(instanceDir, "logs"), join(out, "server-logs"), { recursive: true });
  for (const artifact of artifacts) assert.equal(createHash("sha256").update(readFileSync(artifact.path)).digest("hex"), artifact.sha256, "Artifact changed during acceptance");
  report.finishedAt = new Date().toISOString(); updateFeatureSummary(report); writeExplorationReport(out, report);
}
