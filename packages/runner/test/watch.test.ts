/**
 * `mc-test watch` (commandcenter spec/50 D7): attached to a bench server, it
 * judges every macro run there — a `/m` typed in game, another runner's
 * `bench.runMacro` — with the same judge a test run uses, and streams each as a
 * case with `origin: "bench"`. Against the scripted agent, which (like the real
 * one) sends every run's events to every client.
 */
import { afterEach, describe, expect, it } from "vitest";
import { MctpClient } from "../src/drivers/MctpClient.js";
import { Session } from "../src/engine/Session.js";
import { EventStream, buildResultsReport, replayEvents, runJudgedMacro, watchBench } from "../src/index.js";
import { MockMacroAgent, toldWindow } from "./mockMacroAgent.js";

const MACROS = {
  greet: {
    steps: [
      { kind: "command" as const, text: '/tellraw Bob {"text":"Your ticket is #42."}' },
      { kind: "expect" as const, text: 'expect Bob told "ticket is #42"', check: toldWindow("Bob", "ticket is #42", ["Your ticket is #42."]) },
    ],
  },
  wrong: {
    steps: [
      { kind: "command" as const, text: '/tellraw Bob {"text":"Your ticket is #42."}' },
      {
        kind: "expect" as const,
        text: 'expect Bob told "ticket is #43" within 1s',
        check: toldWindow("Bob", "ticket is #43", ["Your ticket is #42."], { windowMs: 1000, closedBy: "timeout", hint: "fail" }),
      },
    ],
  },
  slow: { steps: [{ kind: "wait" as const, text: "wait 10m" }], hang: true },
};

let agent: MockMacroAgent | undefined;
const clients: MctpClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await agent?.stop();
  agent = undefined;
});

function recorder() {
  const lines: string[] = [];
  let tick = 0;
  return { lines, stream: new EventStream((l) => lines.push(l.trimEnd()), undefined, () => new Date(Date.UTC(2026, 9, 16, 0, 0, tick++))) };
}

async function otherRunner(url: string): Promise<Session> {
  const client = new MctpClient();
  clients.push(client);
  await client.connect(url);
  const session = new Session(client);
  await session.create({ protocolVersion: "1.0", requiredCapabilities: ["benchMacros"] });
  return session;
}

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
};

describe("mc-test watch", () => {
  it("judges a /m typed in game and another runner's run, each a case with origin bench", async () => {
    agent = new MockMacroAgent({ macros: MACROS, actors: ["Bob"] });
    const { url } = await agent.start();
    const { lines, stream } = recorder();
    const log: string[] = [];
    const watching = watchBench({ url, events: stream, runs: 2, log: (l) => log.push(l) });
    await until(() => log.some((l) => l.startsWith("watching")));

    agent.typed("wrong", "Bob", "Tester"); // someone typed /m wrong Bob in game
    await until(() => log.length >= 2);
    const runner = await otherRunner(url); // a features run going on at the same time
    const theirs = await runJudgedMacro(runner, { name: "greet", args: "Bob" });
    const results = await watching;

    expect(results.map((r) => `${r.name.split("[")[0]}:${r.outcome}:${r.origin}`)).toEqual(["wrong:failed:bench", "greet:passed:bench"]);
    expect(results[0]!.config).toMatchObject({ who: "Tester", startedBy: "command" });
    expect(results[1]!.config).toMatchObject({ startedBy: "mctp", runId: theirs.runId });
    // The same judge: what the watcher says is what the runner that started it says.
    expect(results[1]!.outcome).toBe(theirs.verdict === "pass" ? "passed" : "failed");
    const report = buildResultsReport(results, "bench");
    expect(report.cases[0]).toMatchObject({ status: "fail", origin: "bench", failed_step: "0.2:expect", actual: 'Bob was told "Your ticket is #42."' });
    expect(log.find((l) => l.startsWith("✗"))).toContain("(as Tester, typed)");
  });

  it("REPLAY: its event log rebuilds the cases it judged", async () => {
    agent = new MockMacroAgent({ macros: MACROS, actors: ["Bob"] });
    const { url } = await agent.start();
    const { lines, stream } = recorder();
    const log: string[] = [];
    const watching = watchBench({ url, events: stream, runs: 2, log: (l) => log.push(l) });
    await until(() => log.some((l) => l.startsWith("watching")));
    agent.typed("greet", "Bob");
    await until(() => log.length >= 2);
    agent.typed("wrong", "Bob");
    const results = await watching;
    const report = buildResultsReport(results, "bench");
    const replayed = replayEvents(lines);
    expect(replayed.cases.map((c) => `${c.id}|${c.status}|${c.origin}`)).toEqual(report.cases.map((c) => `${c.id}|${c.status}|${c.origin}`));
    const row = (s: { step: string; status: string }) => `${s.step}=${s.status}`;
    expect(replayed.cases.map((c) => c.steps.map(row))).toEqual(report.cases.map((c) => (c.steps ?? []).map(row)));
  });

  it("doesn't judge a run that began before it attached (its first steps were never seen)", async () => {
    agent = new MockMacroAgent({ macros: MACROS, actors: ["Bob"], tickMs: 200 });
    const { url } = await agent.start();
    const early = await otherRunner(url); // keeps a client connected so the typed run has somewhere to go
    void early;
    agent.typed("greet", "Bob"); // already going
    const log: string[] = [];
    const watching = watchBench({ url, runs: 1, log: (l) => log.push(l) });
    await until(() => log.some((l) => l.startsWith("watching")));
    agent.typed("wrong", "Bob");
    const results = await watching;
    expect(results.map((r) => r.name.split("[")[0])).toEqual(["wrong"]);
  });

  it("a run cut off by the server going away is an error, and the watch reconnects", async () => {
    agent = new MockMacroAgent({ macros: MACROS, actors: ["Bob"] });
    const { url } = await agent.start();
    const log: string[] = [];
    const watching = watchBench({ url, runs: 2, retryMs: 50, log: (l) => log.push(l) });
    await until(() => log.some((l) => l.startsWith("watching")));
    agent.typed("slow"); // hangs
    await new Promise((r) => setTimeout(r, 100));
    agent.dropConnections(); // the bench server restarts
    await until(() => log.filter((l) => l.startsWith("watching")).length >= 2);
    agent.typed("greet", "Bob");
    const results = await watching;
    expect(results.map((r) => `${r.name.split("[")[0]}:${r.outcome}`)).toEqual(["slow:failed", "greet:passed"]);
    expect(results[0]!.failure?.message).toContain("connection closed");
    expect(log.some((l) => l.includes("trying again"))).toBe(true);
  });

  it("refuses an agent that doesn't run macros for a runner", async () => {
    agent = new MockMacroAgent({ macros: MACROS, capabilities: ["worldTruth"] });
    const { url } = await agent.start();
    await expect(watchBench({ url })).rejects.toThrow(/no benchMacros/);
  });
});
