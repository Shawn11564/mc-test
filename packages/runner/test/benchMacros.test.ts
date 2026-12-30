/**
 * Runner-judged macro runs end to end against a scripted agent
 * (`mockMacroAgent.ts`): `runJudgedMacro` starts the run with `bench.runMacro`,
 * follows `event.macroStart/Step/End`, judges every window itself, and keeps an
 * unattended run from hanging (PROTOCOL.md §7.5; commandcenter spec/50 D2, D6).
 */
import { afterEach, describe, expect, it } from "vitest";
import { MctpClient } from "../src/drivers/MctpClient.js";
import { Session } from "../src/engine/Session.js";
import {
  MacroStartError,
  parseMacroShorthand,
  runJudgedMacro,
  type JudgedMacroStep,
} from "../src/engine/BenchMacros.js";
import { MockMacroAgent, toldWindow, type MockMacroAgentOptions } from "./mockMacroAgent.js";

const MACROS: MockMacroAgentOptions["macros"] = {
  greet: {
    steps: [
      { kind: "command", text: '/tellraw Bob {"text":"Your ticket is #42."}' },
      { kind: "expect", text: 'expect Bob told "ticket is #42"', check: toldWindow("Bob", "ticket is #42", ["Your ticket is #42."]) },
      {
        kind: "expect",
        text: 'expect Bob not told "ticket is #43" within 1s',
        check: toldWindow("Bob", "ticket is #43", ["Your ticket is #42."], { negate: true, windowMs: 1000, closedBy: "timeout" }),
      },
      { kind: "run", text: "run inner Bob" },
      { kind: "say", text: "say inner for Bob", depth: 1 },
      { kind: "expect", text: 'expect Bob told "inner done"', depth: 1, check: toldWindow("Bob", "inner done", ["Inner done"]) },
    ],
  },
  wrong: {
    steps: [
      { kind: "command", text: '/tellraw Bob {"text":"Your ticket is #42."}' },
      {
        kind: "expect",
        text: 'expect Bob told "ticket is #43" within 1s',
        check: toldWindow("Bob", "ticket is #43", ["Your ticket is #42."], { windowMs: 1000, closedBy: "timeout", hint: "fail" }),
      },
      { kind: "command", text: "-/actor Bob cmd gamemode creative", status: "carriedOn", detail: "Unknown or incomplete command" },
      { kind: "command", text: '/tellraw Bob {"text":"still going"}' },
    ],
  },
  refused: {
    steps: [
      { kind: "command", text: "/actor Bob cmd gamemode creative", status: "failed", detail: "You do not have permission" },
      { kind: "command", text: '/tellraw Bob {"text":"never"}' },
    ],
  },
  liar: {
    // The agent claims a pass, but the window it reports doesn't hold the message.
    steps: [
      { kind: "expect", text: 'expect Bob told "You joined North"', check: toldWindow("Bob", "You joined North", ["You left North"], { hint: "pass" }) },
    ],
  },
  handy: {
    steps: [
      { kind: "command", text: "/give Alice minecraft:map" },
      { kind: "pause", text: "pause Use the map, then continue." },
      { kind: "expect", text: 'expect Alice told "Map filled"', check: toldWindow("Alice", "Map filled", ["Map filled in"]) },
    ],
  },
  silent: { steps: [{ kind: "command", text: "/say nothing to check" }] },
  hangs: { steps: [{ kind: "wait", text: "wait 10m" }], hang: true },
};

let agent: MockMacroAgent | undefined;
let client: MctpClient | undefined;

async function connect(opts: Partial<MockMacroAgentOptions> = {}): Promise<{ session: Session; agent: MockMacroAgent }> {
  agent = new MockMacroAgent({ macros: MACROS, actors: ["Alice", "Bob"], ...opts });
  const { url } = await agent.start();
  client = new MctpClient();
  await client.connect(url);
  const session = new Session(client);
  await session.create({ protocolVersion: "1.0", requiredCapabilities: ["benchMacros"] });
  return { session, agent };
}

afterEach(async () => {
  await client?.close().catch(() => {});
  await agent?.stop();
  client = undefined;
  agent = undefined;
});

describe("runJudgedMacro", () => {
  it("POSITIVE: every step starts and ends once, in order, nested ones deeper, and every check passes", async () => {
    const { session } = await connect();
    const live: string[] = [];
    const run = await runJudgedMacro(
      session,
      { name: "greet", args: "Bob" },
      {
        hooks: {
          onStepStart: (s) => live.push(`start ${s.seq}`),
          onStepEnd: (s) => live.push(`end ${s.seq}=${s.status}`),
        },
      },
    );
    expect(run.verdict).toBe("pass");
    expect(run.end).toBe("done");
    expect(run.steps.map((s) => `${s.depth}:${s.kind}`)).toEqual([
      "0:command",
      "0:expect",
      "0:expect",
      "0:run",
      "1:say",
      "1:expect",
    ]);
    expect(live).toEqual([1, 2, 3, 4, 5, 6].flatMap((n) => [`start ${n}`, `end ${n}=pass`]));
    expect(run.checks).toEqual({ passed: 3, failed: 0 });
    expect(run.reason).toBe("3/3 checks passed");
    expect(run.title).toBe("greet who=Bob");
  });

  it("NEGATIVE: a check that must fail is red with what the player was told instead; the run carries on", async () => {
    const { session } = await connect();
    const run = await runJudgedMacro(session, { name: "wrong", args: "Bob" });
    expect(run.verdict).toBe("fail");
    const check = run.steps.find((s) => s.kind === "expect")!;
    expect(check.verdict).toBe("fail");
    expect(check.expected).toBe('Bob is told "ticket is #43" within 1 s');
    expect(check.actual).toBe('Bob was told "Your ticket is #42."');
    // A `-/` failure carries on: it is not a failed step.
    const carried = run.steps.find((s) => s.text.startsWith("-/actor"))!;
    expect(carried.agentStatus).toBe("carriedOn");
    expect(carried.status).toBe("pass");
    expect(run.end).toBe("done");
    expect(run.steps.at(-1)!.status).toBe("pass");
    expect(run.reason).toContain("1 of 1 checks failed");
  });

  it("a refused command stops the run: its step fails, the next never starts, the run is red", async () => {
    const { session } = await connect();
    const run = await runJudgedMacro(session, { name: "refused", args: "Bob" });
    expect(run.steps).toHaveLength(1);
    expect(run.steps[0]!.status).toBe("fail");
    expect(run.end).toBe("stopped");
    expect(run.verdict).toBe("fail");
    expect(run.reason).toContain("You do not have permission");
  });

  it("TAMPER: an agent whose hint says pass over a window without the message is judged fail", async () => {
    const { session } = await connect();
    const run = await runJudgedMacro(session, { name: "liar", args: "Bob" });
    expect(run.verdict).toBe("fail");
    expect(run.hintDisagreements).toBe(1);
    expect(run.steps[0]!.check!.hint).toBe("pass");
    expect(run.steps[0]!.verdict).toBe("fail");
  });

  it("UNATTENDED: a pause stops the run at once and reads as a skip that needs a person (never a hang)", async () => {
    const { session, agent } = await connect();
    const run = await runJudgedMacro(session, { name: "handy", as: "Alice" });
    expect(run.verdict).toBe("skip");
    expect(run.reason).toMatch(/^needs a person at mock\.macro:3: Use the map, then continue\./);
    expect(agent.calls.map((c) => c.method)).toEqual(["bench.runMacro", "bench.stopMacro"]);
    const pause = run.steps.find((s) => s.kind === "pause")!;
    expect(pause.status).toBe("skip");
    expect(run.steps.some((s) => s.kind === "expect")).toBe(false);
  });

  it("AT THE BENCH: a pause waits for the person, then the run goes on", async () => {
    const { session, agent } = await connect();
    const asked: JudgedMacroStep[] = [];
    const run = await runJudgedMacro(
      session,
      { name: "handy", as: "Alice" },
      {
        timeoutMs: 400,
        hooks: {
          onPause: async (step) => {
            asked.push(step);
            await new Promise((r) => setTimeout(r, 600)); // longer than the budget: person time doesn't count
            return true;
          },
        },
      },
    );
    expect(asked.map((s) => s.kind)).toEqual(["pause"]);
    expect(agent.calls.map((c) => c.method)).toEqual(["bench.runMacro", "bench.continueMacro"]);
    expect(run.verdict).toBe("pass");
    expect(run.steps.find((s) => s.kind === "pause")!.status).toBe("pass");
  });

  it("a run past its budget is stopped with bench.stopMacro and reads as an error", async () => {
    const { session, agent } = await connect();
    const run = await runJudgedMacro(session, { name: "hangs" }, { timeoutMs: 300 });
    expect(run.verdict).toBe("error");
    expect(run.reason).toContain("budget");
    expect(agent.calls.map((c) => c.method)).toContain("bench.stopMacro");
    expect(run.end).toBe("stopped");
  });

  it("a macro with no checks passes only because no step failed, and says so", async () => {
    const { session } = await connect();
    const run = await runJudgedMacro(session, { name: "silent" });
    expect(run.verdict).toBe("pass");
    expect(run.reason).toBe("no checks: every step ran without failing");
  });

  it("events that beat the reply naming the run are kept", async () => {
    const { session } = await connect({ eventsBeforeReply: true });
    const run = await runJudgedMacro(session, { name: "greet", args: "Bob" });
    expect(run.steps).toHaveLength(6);
    expect(run.steps[0]!.status).toBe("pass");
    expect(run.verdict).toBe("pass");
  });

  it("refused requests reject with MacroStartError: an unknown macro, an `as` the agent doesn't own", async () => {
    const { session } = await connect();
    await expect(runJudgedMacro(session, { name: "nope" })).rejects.toBeInstanceOf(MacroStartError);
    await expect(runJudgedMacro(session, { name: "greet", args: "Bob", as: "Notch" })).rejects.toThrow(
      /not an agent-owned actor/,
    );
  });

  it("a connection that drops mid-run ends the run as an error at once, not after the budget", async () => {
    const { session, agent } = await connect({ tickMs: 50 });
    const started = Date.now();
    const pending = runJudgedMacro(session, { name: "hangs" }, { timeoutMs: 60_000 });
    setTimeout(() => agent.dropConnections(), 100);
    const run = await pending;
    expect(run.verdict).toBe("error");
    expect(run.reason).toContain("connection closed");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("parses the /m shorthand", () => {
    expect(parseMacroShorthand("member.leader-only Bob")).toEqual({ name: "member.leader-only", args: "Bob" });
    expect(parseMacroShorthand("/m expedition.take Carol n=2")).toEqual({ name: "expedition.take", args: "Carol n=2" });
    expect(parseMacroShorthand("world.prep")).toEqual({ name: "world.prep" });
  });
});
