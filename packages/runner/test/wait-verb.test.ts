/** The `wait` step (commandcenter spec/53): a fixed runner-side hold for filmed runs. */
import { describe, it, expect } from "vitest";
import { STEP_VERBS } from "@mc-test/protocol";
import { parse } from "yaml";
import { parseStepDocument } from "../src/config/loadSteps.js";
import { executeStep, MAX_WAIT_MS, VERB_CAPABILITY, waitMsOf } from "../src/engine/StepExecutor.js";

describe("wait", () => {
  it("is a canonical verb that needs no capability", () => {
    expect(STEP_VERBS).toContain("wait");
    expect(VERB_CAPABILITY.wait).toBeNull();
  });

  it("takes a number or { ms }, and refuses anything past a minute", () => {
    expect(waitMsOf(1500)).toBe(1500);
    expect(waitMsOf({ ms: 250 })).toBe(250);
    expect(() => waitMsOf("2s")).toThrow(/milliseconds/);
    expect(() => waitMsOf(MAX_WAIT_MS + 1)).toThrow(/milliseconds/);
    expect(() => waitMsOf(-1)).toThrow(/milliseconds/);
  });

  it("parses from a step file and holds for about that long without touching a session", async () => {
    const test = parseStepDocument(parse("name: w\nsteps:\n  - wait: 120\n"), "w.mctest.yml");
    const step = test.steps[0]!;
    expect(step.verb).toBe("wait");
    const started = Date.now();
    const detail = await executeStep(() => {
      throw new Error("a wait must not route to any session");
    }, step, { host: "127.0.0.1", port: 25565, defaultUsername: "Tester" });
    expect(detail).toBe("waited 120 ms");
    expect(Date.now() - started).toBeGreaterThanOrEqual(110);
  });
});
