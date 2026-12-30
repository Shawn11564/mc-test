#!/usr/bin/env node
/**
 * `mc-test run --features` on a real NeoForge 1.21.1 server (commandcenter spec/50 §4.2), with the fixture project
 * tests/fixtures/features-project (a "ticket desk" made of macros; its features.yml has a passing check, a check that
 * must fail, a by-hand expectation, an .mctest expectation and a proposed one):
 *
 *   1. boot: the CLI boots the target from the project's mc-test.yml, runs the approved expectations in order on one
 *      boot (the run's and the feature's setup macros first), judges each check in the runner, lists the by-hand one
 *      as a to-do, runs the .mctest one in its own boot, and never runs the proposed one. results.json has one case
 *      per approved expectation with the right verdict, and the --events log replays into the same cases and steps
 *      (what Command Center's live view does with it);
 *   2. attach: the same features run with --agent against a server that is already up (the bench-server way): the
 *      same verdicts, its world as it is, and the .mctest expectation an honest skip (it needs its own boot).
 *
 * The lanes need the NeoForge agent built (agents/server-neoforge: ./gradlew build) and the runner built.
 *
 *   node tests/e2e/run-features.mjs [boot|attach]   (default: both)
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { replayEvents } from "../../packages/runner/dist/index.js";
import { provisionModded } from "../../packages/runner/dist/provision/ModdedProvisioner.js";
import { findFreePort } from "../../packages/runner/dist/provision/serverCommon.js";
import { resolveJavaForMc } from "../../packages/runner/dist/provision/jdk.js";

const run = promisify(execFile);
const PROJECT = resolve("tests/fixtures/features-project");
const CLI = resolve("packages/runner/dist/cli.js");
const AGENT = resolve("agents/server-neoforge/build/libs/agent-server-neoforge-1.21.1.jar");
const wanted = process.argv[2];

const failures = [];
let lane = "";
function assert(cond, label) {
  console.log(`  ${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures.push(`${lane}: ${label}`);
  return cond;
}

async function cli(args, label) {
  const out = await run(process.execPath, [CLI, ...args], { cwd: PROJECT, maxBuffer: 64 << 20 }).catch((e) => e);
  const text = `${out.stdout ?? ""}${out.stderr ?? ""}`;
  console.log(`  (${label}: exit ${out.code ?? 0})`);
  return { code: out.code ?? 0, text };
}

/** The checks both lanes share: verdicts per expectation, and a log that replays into them. */
function checkRun(dir, { attached }) {
  const results = JSON.parse(readFileSync(join(dir, "report", "results.json"), "utf8"));
  const byExp = new Map(results.cases.map((c) => [c.expectation, c]));
  const status = (id) => byExp.get(id)?.status;
  assert(status("tickets.take.told") === "pass", `tickets.take.told passes (${status("tickets.take.told")})`);
  const red = byExp.get("tickets.once.refused");
  assert(red?.status === "fail" && red.failed_step === "0.2:expect",
    `tickets.once.refused is red at its check (${red?.status}, ${red?.failed_step})`);
  assert(red?.actual === 'Bob was told "Your ticket is #43."', `…showing what Bob was told instead (${red?.actual})`);
  assert(red?.judged_by === "runner", "…judged by the runner");
  const hand = byExp.get("tickets.take.menu");
  assert(hand?.status === "skip" && hand.how === "hand" && /^BY_HAND/.test(hand.skip_reason ?? ""),
    `the by-hand expectation is a counted skip (${hand?.skip_reason})`);
  assert(!byExp.has("tickets.once.desk-says-so"), "the proposed expectation never ran");
  const test = byExp.get("desk.open.test");
  if (attached) assert(test?.status === "skip" && /ATTACHED/.test(test.skip_reason ?? ""), `the .mctest expectation is an honest skip when attached (${test?.skip_reason})`);
  else assert(test?.status === "pass", `the .mctest expectation passes in its own boot (${test?.status})`);
  const first = byExp.get("tickets.take.told");
  const setupSteps = (first?.steps ?? []).filter((s) => !s.step.includes(".") && s.step.startsWith("-"));
  assert(setupSteps.map((s) => `${s.step}=${s.status}`).join(" ") === "-1:macro=pass -2:macro=pass",
    `the run's and the feature's setup ran first, green (${setupSteps.map((s) => `${s.step}=${s.status}`).join(" ")})`);

  const events = readFileSync(join(dir, "events.ndjson"), "utf8").split(/\r?\n/).filter(Boolean);
  const replayed = replayEvents(events);
  assert(JSON.stringify(replayed.cases.map((c) => [c.id, c.expectation, c.status])) ===
    JSON.stringify(results.cases.map((c) => [c.id, c.expectation, c.status])),
    "the event log rebuilds the same cases, expectations and verdicts");
  const steps = (cases, key) => cases.map((c) => (c.steps ?? []).map((s) => `${s.step}=${s.status}`).join(","));
  assert(JSON.stringify(steps(replayed.cases)) === JSON.stringify(steps(results.cases)),
    "…and the same steps, the macros' own included");
  const types = new Set(events.map((l) => JSON.parse(l).type));
  assert(["run-start", "case-start", "step-start", "step-pass", "step-fail", "case-end", "run-end"].every((t) => types.has(t)),
    "the log carries all seven event types");
  return results;
}

async function bootLane() {
  lane = "boot";
  console.log("\n=== boot: mc-test run --features (the CLI boots the target) ===");
  const dir = mkdtempSync(join(tmpdir(), "mctest-features-e2e-"));
  const { code, text } = await cli(["run", "--features", "--target", "neoforge-1.21.1", "--out", join(dir, "report"),
    "--events", join(dir, "events.ndjson")], "run --features");
  assert(code === 1, "a red check makes the run exit 1");
  assert(/Features: 4 approved expectation\(s\) — 2 macro, 1 \.mctest, 1 by hand; 1 proposed not run/.test(text),
    "it says what it will run, and that proposed ones don't");
  assert(/By hand — 1 to do/.test(text) && /☐ tickets\.take\.menu: Open the ticket menu/.test(text), "it lists the by-hand to-do");
  if (!existsSync(join(dir, "report", "results.json"))) return assert(false, "results.json was written");
  checkRun(dir, { attached: false });
}

async function attachLane() {
  lane = "attach";
  console.log("\n=== attach: mc-test run --features --agent (a server that's already up) ===");
  const cacheDir = resolve(".mc-test/cache");
  const javaPath = await resolveJavaForMc("1.21.1", { cacheDir });
  const gamePort = await findFreePort("127.0.0.1", 25800, 25999);
  const agentPort = await findFreePort("127.0.0.1", gamePort + 1, 25999);
  const instanceDir = mkdtempSync(join(tmpdir(), "mctest-features-bench-"));
  process.env.MCTEST_MACROS = join(PROJECT, "macros");
  let server;
  try {
    server = await provisionModded({
      loader: "neoforge", mc: "1.21.1", loaderVersion: "21.1.234", mods: [],
      bindHost: "127.0.0.1", gamePort, instanceDir, cacheDir, javaPath,
      agents: [{ name: "server-neoforge", jarPath: AGENT, port: agentPort }],
      eulaAccepted: true, bootTimeoutMs: 300000,
    });
    const url = server.agentEndpoints[0]?.url ?? `ws://127.0.0.1:${agentPort}/mctp`;
    const dir = mkdtempSync(join(tmpdir(), "mctest-features-e2e-"));
    const { code, text } = await cli(["run", "--features", "--agent", url, "--out", join(dir, "report"),
      "--events", join(dir, "events.ndjson")], "run --features --agent");
    assert(code === 1, "a red check makes the run exit 1");
    assert(/against the bench server at ws:\/\//.test(text), "it ran against the running server");
    if (!existsSync(join(dir, "report", "results.json"))) return assert(false, "results.json was written");
    const results = checkRun(dir, { attached: true });
    assert(results.cases.every((c) => c.id.endsWith("@bench")), "cases are named for the bench");
  } finally {
    delete process.env.MCTEST_MACROS;
    await server?.stop().catch(() => {});
  }
}

async function main() {
  if (!existsSync(AGENT)) {
    console.log(`SKIP: ${AGENT} isn't built (cd agents/server-neoforge && ./gradlew build)`);
    return;
  }
  if (!wanted || wanted === "boot") await bootLane();
  if (!wanted || wanted === "attach") await attachLane();
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}): ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log("\nmc-test run --features PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
