#!/usr/bin/env node
/**
 * Runner-judged macros over MCTP (PROTOCOL.md §7.5; commandcenter spec/50 §3.1, §4.2): boots a real NeoForge and Fabric
 * 1.21.1 server (each with its server agent) and MCTEST_MACROS pointing at a scratch folder, starts macros with
 * `bench.runMacro` through the RUNNER's own controller (`runJudgedMacro`, packages/runner), and follows each one
 * through `event.macroStart` / `event.macroStep` / `event.macroEnd`. Every check is judged by the runner's judge from the
 * evidence window the step reports; the agent's own reading arrives as `hint` and is only compared.
 *
 *   1. a passing macro: started once, every step starts and ends once, in order, nested `run` steps one level deeper,
 *      every check the runner judges passes (positive control), and the events are the §3.6 envelope;
 *   2. a macro whose expect must fail: the runner says fail and shows what the player was told instead, the run
 *      carries on past it, and a `-/` failure is "carriedOn" (negative control);
 *   3. a macro whose command is refused: that step fails, the run ends "stopped", the next step never starts;
 *   4. the runner's verdict never comes from `hint`: the same judge, given a window with the matching message taken
 *      out, says fail although hint says pass (tamper control, no server needed); live, hint and verdict agree;
 *   5. bad requests are refused: an unknown macro, and `as` naming a player the agent doesn't own;
 *   6. bench.stopMacro ends a run that would wait 10 minutes, at once;
 *   7. a `pause` nobody is there for stops the run and reads as a skip; at the bench, bench.continueMacro goes on;
 *   8. a `/m` typed by a player (an op actor here) reports itself too, `startedBy: "command"`, no session.
 *
 * A lane whose agent jar isn't built is an honest skip. Needs the runner built (`npm run build`).
 *
 *   node tests/e2e/run-macro-mctp.mjs [neoforge|fabric]   (default: both)
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { provisionModded } from "../../packages/runner/dist/provision/ModdedProvisioner.js";
import { findFreePort } from "../../packages/runner/dist/provision/serverCommon.js";
import { resolveJavaForMc } from "../../packages/runner/dist/provision/jdk.js";
import { resolveModrinth } from "../../packages/runner/dist/provision/modrinth.js";
import { MctpClient, Session, judgeCheck, runJudgedMacro } from "../../packages/runner/dist/index.js";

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
      mods: [{
        path: await resolveModrinth({ project: "fabric-api", loader: "fabric", gameVersion: "1.21.1" }, o.cacheDir),
        as: "fabric-api.jar",
      }],
    }),
  },
];

const MACROS = `
macro greet who
  # Two checks that hold, then a nested macro with one more.
  /tellraw {who} {"text":"Your ticket is #42."}
  expect {who} told "ticket is #42"
  expect {who} not told "ticket is #43" within 1s
  run inner {who}
end

macro inner who
  say inner for {who}
  /tellraw {who} {"text":"Inner done"}
  expect {who} told "inner done"
end

macro wrong who
  # The expect must fail: the player is told #42, not #43. The run carries on.
  /tellraw {who} {"text":"Your ticket is #42."}
  expect {who} told "ticket is #43" within 1s
  -/actor {who} cmd gamemode creative
  /tellraw {who} {"text":"still going"}
end

macro refused who
  # A non-op actor's /gamemode is refused, which stops the macro.
  /actor {who} cmd gamemode creative
  /tellraw {who} {"text":"never"}
end

macro slow
  # Would wait ten minutes: only bench.stopMacro ends it in time.
  wait 10m
  /say never
end

macro handy who
  # A step only a person can do, between two that a macro can.
  /tellraw {who} {"text":"before"}
  pause Do the thing by hand, then continue.
  /tellraw {who} {"text":"after"}
  expect {who} told "after"
end

macro echo.own
  # Run as an actor ({me}), the engine's own ✔ lines go to that actor: they must never be evidence.
  /tellraw {me} {"text":"Allies: "}
  expect {me} told "Allies:"
  expect {me} not told "Allies: South" within 1s
end

macro echo.green
  # The second check must FAIL: nobody told {me} "the secret word"; only the engine's own ✔ line said it.
  /tellraw {me} {"text":"nothing to see"}
  expect {me} not told "the secret word" within 1s
  expect {me} told "the secret word" within 1s
end
`;

const failures = [];
let currentLane = "";
function assert(cond, label) {
  console.log(`  ${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures.push(currentLane ? `${currentLane}: ${label}` : label);
  return cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Prints one run as a live view would: one line per step as it ends, indented by depth. */
function printer() {
  return {
    onStepEnd(s) {
      const mark = s.verdict
        ? (s.verdict === "pass" ? "✔" : "✘")
        : s.status === "pass" ? (s.agentStatus === "carriedOn" ? "~" : "·") : s.status === "skip" ? "○" : "✘";
      const why = s.verdict === "fail" ? `  — ${s.actual}` : s.status !== "pass" && s.detail ? `  — ${s.detail}` : "";
      console.log(`    ${"  ".repeat(s.depth)}${mark} ${s.seq} ${s.kind} ${s.text}${why}`);
    },
  };
}

async function run(session, name, args, extra = {}) {
  console.log(`  ▶ ${name} ${args ?? ""}`);
  const result = await runJudgedMacro(session, { name, ...(args ? { args } : {}), ...(extra.as ? { as: extra.as } : {}) }, {
    timeoutMs: extra.timeoutMs ?? 30000,
    hooks: { ...printer(), ...(extra.onPause ? { onPause: extra.onPause } : {}) },
  });
  console.log(`    ■ ${result.end}: ${result.verdict} — ${result.reason}`);
  return result;
}

async function main() {
  console.log("=== tamper control (the runner's judge, no server) ===");
  const honest = { who: "Bob", text: "ticket is #42", negate: false, windowMs: 5000, closedBy: "match", hint: "pass",
    told: [{ seq: 7, text: "Your ticket is #42." }] };
  assert(judgeCheck(honest) === "pass", "an honest window with the message passes");
  assert(judgeCheck({ ...honest, told: [] }) === "fail", "the same window without the message fails although hint says pass");
  assert(judgeCheck({ ...honest, negate: true, closedBy: "match" }) === "fail", "a negated check whose message arrived fails");
  assert(judgeCheck({ ...honest, negate: true, told: [], closedBy: "match" }) === "fail",
    "a negated check whose window was cut short is not a pass");
  assert(judgeCheck({ ...honest, text: "listed it as #{=n}", told: [{ seq: 1, text: "The bank listed it as #12." }] }) === "pass",
    "a {=capture} pattern matches one word");

  const wanted = process.argv[2];
  for (const lane of LANES.filter((l) => !wanted || l.id === wanted)) await runLane(lane);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}): ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log("\nRunner-judged macros PASSED");
}

async function runLane(lane) {
  currentLane = lane.id;
  if (!existsSync(lane.jar)) {
    console.log(`\nSKIP ${lane.id}: ${lane.jar} isn't built (cd agents/server-${lane.id} && ./gradlew build)`);
    return;
  }
  console.log(`\n=== ${lane.id} 1.21.1 ===`);
  const instanceDir = mkdtempSync(join(tmpdir(), "mctest-macro-mctp-"));
  const macroDir = mkdtempSync(join(tmpdir(), "mctest-macro-mctp-files-"));
  writeFileSync(join(macroDir, "e2e.macro"), MACROS);
  process.env.MCTEST_MACROS = macroDir; // the provisioner's child inherits process.env
  const gamePort = await findFreePort("127.0.0.1", 25800, 25999);
  const agentPort = await findFreePort("127.0.0.1", gamePort + 1, 25999);
  const cacheDir = resolve(".mc-test/cache");
  const javaPath = await resolveJavaForMc("1.21.1", { cacheDir });
  let server;
  const client = new MctpClient();
  try {
    server = await lane.boot({
      bindHost: "127.0.0.1", gamePort, instanceDir, cacheDir, javaPath,
      agents: [{ name: `server-${lane.id}`, jarPath: resolve(lane.jar), port: agentPort }],
      ops: ["Alice"], eulaAccepted: true, bootTimeoutMs: 300000,
    });
    await client.connect(server.agentEndpoints[0]?.url ?? `ws://127.0.0.1:${agentPort}/mctp`);
    const session = new Session(client);
    let created;
    try {
      created = await session.create({ protocolVersion: "1.0", requiredCapabilities: ["benchMacros", "fakePlayers"] });
    } catch (e) {
      assert(false, `session.create with requiredCapabilities [benchMacros] is accepted (${e.message})`);
      return;
    }
    assert(created.grantedCapabilities?.includes("benchMacros"), "the agent grants benchMacros");
    // Raw frames, to check the wire shape the controller hides.
    const frames = [];
    client.onNotification((method, params) => frames.push({ method, params }));
    await session.call("player.spawnFake", { name: "Bob", persist: true });
    await session.call("player.spawnFake", { name: "Alice", persist: true });
    await sleep(500);

    console.log("\n--- 1. a passing macro ---");
    const greet = await run(session, "greet", "Bob");
    assert(greet.end === "done" && greet.verdict === "pass", "greet ends done and the runner says pass");
    assert(greet.steps.every((s) => s.status && s.endedAt), "every step started and ended exactly once");
    assert(greet.steps.map((s) => `${s.depth}:${s.kind}`).join(" ") ===
      "0:command 0:expect 0:expect 0:run 1:say 1:command 1:expect",
      `steps in order, nested ones a level deeper (${greet.steps.map((s) => `${s.depth}:${s.kind}`).join(" ")})`);
    const greetChecks = greet.steps.filter((s) => s.check);
    assert(greetChecks.length === 3 && greetChecks.every((s) => s.verdict === "pass"), "the runner judges all 3 checks pass");
    assert(greetChecks[1].check.negate && greetChecks[1].check.closedBy === "timeout",
      "the negated check watched its whole 1 s window");
    assert(greet.title === "greet who=Bob" && greet.startedBy === "mctp", `event.macroStart named the run (${greet.title}, ${greet.startedBy})`);
    const mine = frames.filter((f) => f.params?.data?.runId === greet.runId);
    assert(mine.length > 0 && mine.every((f) => f.params.sessionId === created.sessionId && f.params.tsMs > 0 && f.params.data),
      "every event is the §3.6 envelope {sessionId, tsMs, data} naming the session that started it");
    assert(mine[0]?.method === "event.macroStart" && mine.at(-1)?.method === "event.macroEnd",
      "macroStart comes first and macroEnd last");

    console.log("\n--- 2. an expect that must fail ---");
    const wrong = await run(session, "wrong", "Bob");
    const wrongCheck = wrong.steps.find((s) => s.kind === "expect");
    assert(wrongCheck?.verdict === "fail" && wrong.verdict === "fail", "the runner judges the #43 check fail, and the run red");
    assert(wrongCheck?.check.told.some((t) => t.text.includes("#42")), `its evidence shows what Bob was told instead (${wrongCheck?.actual})`);
    assert(wrong.steps.find((s) => s.text?.startsWith("-/actor"))?.agentStatus === "carriedOn", "the -/ refusal is carriedOn");
    assert(wrong.end === "done" && wrong.steps.at(-1)?.status === "pass", "the run carried on to its last step");

    console.log("\n--- 3. a refused command stops the run ---");
    const refused = await run(session, "refused", "Bob");
    assert(refused.steps[0]?.status === "fail", "the refused /actor step fails");
    assert(refused.end === "stopped" && refused.verdict === "fail", "the run ends stopped, and red");
    assert(refused.steps.length === 1, "the step after it never started");
    // The reason is what the server said in red — both lines of a syntax error, down to where — not a pointer to
    // a chat a report reader never saw.
    const refusedWhy = refused.steps[0]?.detail ?? "";
    assert(/<--\[HERE\]/.test(refusedWhy) && !/red message above/.test(refusedWhy),
      `its reason is what the server said (${JSON.stringify(refusedWhy)})`);

    console.log("\n--- 4. hints vs verdicts (live) ---");
    assert([greet, wrong].every((r) => r.hintDisagreements === 0), "with an honest agent, its hint and the runner's verdict agree");

    console.log("\n--- 5. refused requests ---");
    const unknown = await runJudgedMacro(session, { name: "nope" }).then(() => null, (e) => e);
    assert(unknown?.name === "MacroStartError", `an unknown macro is refused (${unknown?.message})`);
    const notOurs = await runJudgedMacro(session, { name: "greet", args: "Bob", as: "Notch" }).then(() => null, (e) => e);
    assert(/not an agent-owned actor/.test(notOurs?.message ?? ""), `as: a player the agent doesn't own is refused (${notOurs?.message})`);
    const badStop = await session.call("bench.stopMacro", { runId: "mr_00000000" }).then(() => null, (e) => e);
    assert(badStop?.code === -32602, "bench.stopMacro of an unknown run is invalidParams");

    console.log("\n--- 6. bench.stopMacro ---");
    const t0 = Date.now();
    const slow = await run(session, "slow", undefined, { timeoutMs: 1500 });
    assert(slow.verdict === "error" && slow.end === "stopped", `a run past its budget is stopped and reads as an error (${slow.reason})`);
    assert(Date.now() - t0 < 10000, "it ended within seconds, not ten minutes");
    const again = await session.call("bench.stopMacro", { runId: slow.runId });
    assert(again.stopped === false, "stopping it again says it had already finished");

    console.log("\n--- 7. pauses ---");
    const unattended = await run(session, "handy", "Bob");
    assert(unattended.verdict === "skip" && /needs a person/.test(unattended.reason), `unattended, a pause stops the run: a skip (${unattended.reason})`);
    assert(!unattended.steps.some((s) => s.kind === "expect"), "nothing after the pause ran");
    let asked = 0;
    const attended = await run(session, "handy", "Bob", { onPause: async () => { asked++; await sleep(300); return true; } });
    assert(asked === 1 && attended.verdict === "pass", "at the bench, the pause waits for the person and bench.continueMacro goes on");

    console.log("\n--- 8. a /m typed in game ---");
    const before = frames.length;
    await session.call("player.act", { name: "Alice", verb: "command", args: { command: "op Alice" } }).catch(() => {});
    await session.call("player.act", { name: "Alice", verb: "command", args: { command: "m greet Bob" } });
    const deadline = Date.now() + 15000;
    while (!frames.slice(before).some((f) => f.method === "event.macroEnd") && Date.now() < deadline) await sleep(100);
    const typed = frames.slice(before);
    const start = typed.find((f) => f.method === "event.macroStart");
    assert(start?.params.data.startedBy === "command" && start?.params.data.who === "Alice",
      `the typed run announced itself: startedBy command, who Alice (${JSON.stringify(start?.params.data)})`);
    assert(start && !("sessionId" in start.params), "a typed run carries no session");
    const checks = typed.filter((f) => f.method === "event.macroStep" && f.params.data.check);
    assert(checks.length === 3 && checks.every((f) => judgeCheck(f.params.data.check) === "pass"),
      "the runner's judge passes every check of the typed run from its windows");

    // Found by Explore on MapFactions (2026-10-17): run as an actor, the engine's ✔ lines went to that actor and
    // into its told log, so a negated check read its own echo (a false red) and a later check could read an
    // earlier one's (a false green).
    console.log("\n--- 9. the engine's own lines are never evidence ---");
    const own = await run(session, "echo.own", undefined, { as: "Alice" });
    assert(own.verdict === "pass", `a negated check passes though its own ✔ line went to the same actor (${own.reason})`);
    const green = await run(session, "echo.green", undefined, { as: "Alice" });
    const second = green.steps.filter((s) => s.check)[1];
    assert(second?.verdict === "fail" && green.verdict === "fail",
      `a check is never satisfied by the engine's own line (${second?.verdict}: ${second?.actual})`);
    const windows = [...own.steps, ...green.steps].flatMap((s) => s.check?.told ?? []);
    assert(windows.every((t) => !/[✔✘]/.test(t.text)), `no window holds an engine line (${JSON.stringify(windows.map((t) => t.text))})`);
  } finally {
    await client.close().catch(() => {});
    await server?.stop().catch(() => {});
    delete process.env.MCTEST_MACROS;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
