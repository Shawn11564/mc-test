#!/usr/bin/env node
/**
 * `mc-test watch` on a real bench server (commandcenter spec/50 D7, §4.2): boots a real NeoForge and Fabric 1.21.1
 * server with its agent and MCTEST_MACROS, starts `mc-test watch --agent <url> --events <file> --out <dir> --runs 2`
 * as its own process, joins a real client (Mineflayer "Tester", an operator) and TYPES two macros in chat:
 *
 *   /m greet Bob   — its check holds: the watch judges it a pass;
 *   /m wrong Bob   — its check must fail: the watch judges it red, with what Bob was told instead.
 *
 * Nobody but the person typing started those runs: the agent reports every run to every client (startedBy
 * "command", no session), and the watcher judges them with the runner's own judge. Checked from the files the watch
 * left: both runs are cases with origin "bench", who "Tester", the right verdicts and evidence, and the event log
 * replays into the same cases and steps (what Command Center's live view does with it).
 *
 * A lane whose agent jar isn't built is an honest skip. Needs the runner built (`npm run build`).
 *
 *   node tests/e2e/run-watch.mjs [neoforge|fabric]   (default: both)
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBot } from "mineflayer";
import { MctpClient, Session, replayEvents } from "../../packages/runner/dist/index.js";
import { provisionModded } from "../../packages/runner/dist/provision/ModdedProvisioner.js";
import { findFreePort } from "../../packages/runner/dist/provision/serverCommon.js";
import { resolveJavaForMc } from "../../packages/runner/dist/provision/jdk.js";
import { resolveModrinth } from "../../packages/runner/dist/provision/modrinth.js";

const CLI = resolve("packages/runner/dist/cli.js");
const LANES = [
  {
    id: "neoforge",
    jar: "agents/server-neoforge/build/libs/agent-server-neoforge-1.21.1.jar",
    boot: (o) => provisionModded({ ...o, loader: "neoforge", mc: "1.21.1", loaderVersion: "21.1.234", mods: [] }),
  },
  {
    id: "fabric",
    jar: "agents/server-fabric/build/libs/agent-server-fabric-1.21.1.jar",
    boot: async (o) => provisionModded({
      ...o, loader: "fabric", mc: "1.21.1", loaderVersion: "0.16.5",
      mods: [{ path: await resolveModrinth({ project: "fabric-api", loader: "fabric", gameVersion: "1.21.1" }, o.cacheDir), as: "fabric-api.jar" }],
    }),
  },
];

const MACROS = `
macro greet who
  /tellraw {who} {"text":"Your ticket is #42."}
  expect {who} told "ticket is #42"
end

macro wrong who
  /tellraw {who} {"text":"Your ticket is #42."}
  expect {who} told "ticket is #43" within 1s
end
`;

const failures = [];
let currentLane = "";
function assert(cond, label) {
  console.log(`  ${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures.push(`${currentLane}: ${label}`);
  return cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLane(lane) {
  currentLane = lane.id;
  if (!existsSync(lane.jar)) return console.log(`\nSKIP ${lane.id}: ${lane.jar} isn't built`);
  console.log(`\n=== ${lane.id} 1.21.1 ===`);
  const instanceDir = mkdtempSync(join(tmpdir(), "mctest-watch-"));
  const macroDir = mkdtempSync(join(tmpdir(), "mctest-watch-macros-"));
  const outDir = mkdtempSync(join(tmpdir(), "mctest-watch-out-"));
  writeFileSync(join(macroDir, "e2e.macro"), MACROS);
  process.env.MCTEST_MACROS = macroDir;
  const cacheDir = resolve(".mc-test/cache");
  const javaPath = await resolveJavaForMc("1.21.1", { cacheDir });
  const gamePort = await findFreePort("127.0.0.1", 25800, 25999);
  const agentPort = await findFreePort("127.0.0.1", gamePort + 1, 25999);
  let server;
  let watcher;
  let bot;
  const client = new MctpClient();
  try {
    server = await lane.boot({
      bindHost: "127.0.0.1", gamePort, instanceDir, cacheDir, javaPath,
      agents: [{ name: `server-${lane.id}`, jarPath: resolve(lane.jar), port: agentPort }],
      ops: ["Tester"], eulaAccepted: true, bootTimeoutMs: 300000,
    });
    const url = server.agentEndpoints[0]?.url ?? `ws://127.0.0.1:${agentPort}/mctp`;
    await client.connect(url);
    const session = new Session(client);
    await session.create({ protocolVersion: "1.0", requiredCapabilities: ["fakePlayers"] });
    await session.call("player.spawnFake", { name: "Bob", persist: true });

    // The watch, as its own process: what Command Center keeps attached to a bench server.
    const events = join(outDir, "events.ndjson");
    watcher = spawn(process.execPath, [CLI, "watch", "--agent", url, "--events", events, "--out", outDir, "--runs", "2"]);
    const stderr = [];
    watcher.stderr.on("data", (d) => stderr.push(...String(d).split(/\r?\n/).filter(Boolean)));
    const exited = new Promise((res) => watcher.once("exit", (code) => res(code)));
    for (let i = 0; i < 100 && !stderr.some((l) => l.startsWith("watching")); i++) await sleep(100);
    assert(stderr.some((l) => l.startsWith("watching")), "the watch attached to the bench server");

    bot = await new Promise((res, rej) => {
      const b = createBot({ host: "127.0.0.1", port: gamePort, username: "Tester", version: "1.21.1", auth: "offline" });
      b.once("spawn", () => res(b));
      b.once("error", rej);
      b.once("kicked", (r) => rej(new Error(`kicked: ${r}`)));
    });
    bot.on("error", () => {});
    await sleep(1000);
    bot.chat("/m greet Bob");
    for (let i = 0; i < 100 && stderr.filter((l) => /^[✓✗○]/.test(l)).length < 1; i++) await sleep(100);
    bot.chat("/m wrong Bob");
    const code = await Promise.race([exited, sleep(60000).then(() => "timeout")]);
    assert(code === 0, `the watch ended after its 2 runs (exit ${code})`);
    for (const l of stderr) console.log(`    watch: ${l}`);

    const resultsPath = join(outDir, "results.json");
    if (!assert(existsSync(resultsPath), "it wrote results.json")) return;
    const results = JSON.parse(readFileSync(resultsPath, "utf8"));
    const [greet, wrong] = results.cases;
    assert(results.cases.length === 2 && results.cases.every((c) => c.origin === "bench"), "two cases, both origin bench");
    assert(results.cases.every((c) => c.config.who === "Tester" && c.config.startedBy === "command"),
      `both typed by Tester (${results.cases.map((c) => `${c.config.who}/${c.config.startedBy}`).join(", ")})`);
    assert(/^greet\[mr_[0-9a-f]{8}\]@bench$/.test(greet?.id ?? ""), `named by macro and run (${greet?.id})`);
    assert(greet?.status === "pass", `/m greet Bob is judged a pass (${greet?.status})`);
    assert(wrong?.status === "fail" && wrong.failed_step === "0.2:expect", `/m wrong Bob is judged red at its check (${wrong?.status}, ${wrong?.failed_step})`);
    assert(wrong?.actual === 'Bob was told "Your ticket is #42."', `…with what Bob was told instead (${wrong?.actual})`);
    const lines = readFileSync(events, "utf8").split(/\r?\n/).filter(Boolean);
    const replayed = replayEvents(lines);
    assert(JSON.stringify(replayed.cases.map((c) => [c.id, c.status, c.origin])) === JSON.stringify(results.cases.map((c) => [c.id, c.status, c.origin])),
      "the event log rebuilds the same cases");
    const steps = (cs) => cs.map((c) => (c.steps ?? []).map((s) => `${s.step}=${s.status}`).join(","));
    assert(JSON.stringify(steps(replayed.cases)) === JSON.stringify(steps(results.cases)), "…step for step");
  } finally {
    watcher?.kill();
    bot?.quit?.();
    await client.close().catch(() => {});
    await server?.stop().catch(() => {});
    delete process.env.MCTEST_MACROS;
  }
}

async function main() {
  const wanted = process.argv[2];
  for (const lane of LANES.filter((l) => !wanted || l.id === wanted)) await runLane(lane);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}): ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log("\nmc-test watch PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
