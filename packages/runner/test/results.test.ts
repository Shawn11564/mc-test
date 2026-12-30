/**
 * results.json (spec commandcenter/40-testing-loop.md §6): a real run's aggregated
 * results must validate against `schema/results.schema.json`, and the run-level
 * totals must be consistent with the per-case statuses — no case silently
 * uncounted, no fabricated pass.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { buildResultsReport, writeResults, type ResultsReport } from "../src/index.js";
import type { TestResult } from "../src/model/result.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const schemaPath = join(here, "..", "schema", "results.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

function validator() {
  const ajv = new Ajv({ strict: false, allErrors: true });
  return ajv.compile(schema);
}

function expectValid(data: unknown): void {
  const validate = validator();
  const ok = validate(data);
  if (!ok) {
    throw new Error(`results.json should validate but did not:\n${JSON.stringify(validate.errors, null, 2)}`);
  }
}

const PASSED: TestResult = {
  name: "regions-open-testregion",
  target: "paper-1.21.1",
  loader: "paper",
  mc: "1.21.1",
  driver: "headless",
  outcome: "passed",
  durationMs: 1234,
  steps: [{ index: 0, verb: "join", outcome: "passed", durationMs: 100 }],
};

const FAILED: TestResult = {
  name: "regions-open-testregion",
  target: "fabric-1.21.1",
  loader: "fabric",
  mc: "1.21.1",
  driver: "inprocess",
  outcome: "failed",
  durationMs: 5000,
  steps: [
    { index: 0, verb: "join", outcome: "passed", durationMs: 100 },
    {
      index: 1,
      verb: "assertChat",
      outcome: "failed",
      durationMs: 200,
      error: { message: "chat did not contain 'Region loaded'", reason: "ASSERT_FAILED" },
    },
  ],
  failure: { message: "step 1 (assertChat) failed: chat did not contain 'Region loaded'", type: "ASSERT_FAILED" },
  artifacts: ["mc-test-report/artifacts/fabric-1.21.1/regions-open-testregion/failure-step1.png"],
};

const PROVISION_ERROR: TestResult = {
  name: "regions-open-testregion",
  target: "neoforge-1.21.1",
  outcome: "failed",
  durationMs: 0,
  steps: [],
  failure: { message: "MOD_NOT_LOADED: OpenRegions not found in the neoforge boot log", type: "ProvisionError" },
};

const SKIPPED: TestResult = {
  name: "regions-open-testregion",
  target: "old-legacy-1.7.10",
  outcome: "skipped",
  durationMs: 0,
  steps: [],
  skip: {
    category: "capability",
    reason: "NO_COMPATIBLE_DRIVER",
    unmet: ["clientScreens"],
    message: "no driver satisfies required capabilities {clientScreens}",
  },
};

const RESULTS = [PASSED, FAILED, PROVISION_ERROR, SKIPPED];

describe("results.json — schema conformance", () => {
  it("a real (mixed pass/fail/error/skip) run validates against the schema", () => {
    const report = buildResultsReport(RESULTS, "paper-1.21.1,fabric-1.21.1,neoforge-1.21.1,old-legacy-1.7.10");
    expectValid(report);
  });

  it("an empty run still validates", () => {
    expectValid(buildResultsReport([], "paper-1.21.1"));
  });
});

describe("results.json — case mapping", () => {
  const report: ResultsReport = buildResultsReport(RESULTS, "irrelevant-for-this-block");

  it("counts a skip as DECLARED but not EXECUTED (a skip counts against coverage, spec §4)", () => {
    expect(report.declared).toBe(4);
    expect(report.executed).toBe(3);
  });

  it("classifies a passed test as pass", () => {
    const c = report.cases.find((c) => c.id === "regions-open-testregion@paper-1.21.1")!;
    expect(c.status).toBe("pass");
    expect(c.ms).toBe(1234);
  });

  it("classifies a step-level failure as fail, recording the failed step + evidence", () => {
    const c = report.cases.find((c) => c.id === "regions-open-testregion@fabric-1.21.1")!;
    expect(c.status).toBe("fail");
    expect(c.failed_step).toBe("1:assertChat");
    expect(c.evidence).toEqual(FAILED.artifacts);
  });

  it("classifies a ProvisionError (infra never ran the test) as error, not fail", () => {
    const c = report.cases.find((c) => c.id === "regions-open-testregion@neoforge-1.21.1")!;
    expect(c.status).toBe("error");
  });

  it("classifies an honest skip as skip, carrying the reason", () => {
    const c = report.cases.find((c) => c.id === "regions-open-testregion@old-legacy-1.7.10")!;
    expect(c.status).toBe("skip");
    expect(c.skip_reason).toContain("NO_COMPATIBLE_DRIVER");
  });

  it("run-level totals sum to the case count and match per-case statuses", () => {
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.errored).toBe(1);
    expect(report.skipped).toBe(1);
    expect(report.passed + report.failed + report.errored + report.skipped).toBe(report.cases.length);
  });
});

/** A features-run case: one macro expectation whose second check failed (spec/50 §4.1–§4.2). */
const MACRO_FAILED: TestResult = {
  name: "org.membership.leader-only",
  target: "neoforge-1.21.1",
  loader: "neoforge",
  mc: "1.21.1",
  driver: "server",
  outcome: "failed",
  durationMs: 2100,
  steps: [
    {
      index: 0,
      verb: "macro",
      outcome: "failed",
      status: "fail",
      durationMs: 2000,
      startedAt: "2026-10-16T19:27:00.000Z",
      expected: 'Bob is told "Only the faction leader can do that" within 5 s',
      actual: "Bob was told nothing in 5 s",
      error: { message: "member.leader-only who=Bob (as Alice): 1 of 2 checks failed" },
      macro: {
        runId: "mr_1a2b3c4d",
        macro: "member.leader-only",
        title: "member.leader-only who=Bob",
        who: "Alice",
        end: "done",
        verdict: "fail",
        reason: "1 of 2 checks failed",
        checks: { passed: 1, failed: 1 },
        hintDisagreements: 0,
        steps: [
          {
            label: "0.1:command",
            seq: 1,
            depth: 0,
            kind: "command",
            text: "-/actor Bob cmd faction flag set",
            where: "orgchecks.macro:21",
            status: "pass",
            agentStatus: "carriedOn",
            detail: "Only the faction leader can do that",
            durationMs: 50,
            startedAt: "2026-10-16T19:27:00.010Z",
          },
          {
            label: "0.2:expect",
            seq: 2,
            depth: 0,
            kind: "expect",
            text: 'expect Bob told "Only the faction leader can do that"',
            where: "orgchecks.macro:22",
            status: "fail",
            agentStatus: "observed",
            expected: 'Bob is told "Only the faction leader can do that" within 5 s',
            actual: "Bob was told nothing in 5 s",
            who: "Bob",
            told: [],
            windowMs: 5000,
            closedBy: "timeout",
            hint: "fail",
            durationMs: 5000,
            startedAt: "2026-10-16T19:27:00.060Z",
          },
        ],
      },
    },
  ],
  failure: { message: "member.leader-only who=Bob (as Alice): 1 of 2 checks failed", type: "MACRO_CHECK_FAILED" },
  checks: {
    expected: 'Bob is told "Only the faction leader can do that" within 5 s',
    actual: "Bob was told nothing in 5 s",
  },
  expectation: { id: "org.membership.leader-only", feature: "org.membership", section: "2.3 Membership", how: "macro" },
};

describe("results.json — macro checks (spec/50)", () => {
  const report = buildResultsReport([MACRO_FAILED], "neoforge-1.21.1");
  const c = report.cases[0]!;

  it("a features-run macro case validates against the schema", () => {
    expectValid(report);
  });

  it("is a fail (a check broke), naming the macro's own red step", () => {
    expect(c.status).toBe("fail");
    expect(c.failed_step).toBe("0.2:expect");
  });

  it("carries the expectation, how it's tested and who judged it", () => {
    expect(c).toMatchObject({
      expectation: "org.membership.leader-only",
      feature: "org.membership",
      section: "2.3 Membership",
      how: "macro",
      judged_by: "runner",
    });
  });

  it("lists the macro step, then the macro's own steps with their evidence", () => {
    expect(c.steps!.map((s) => `${s.step}=${s.status}`)).toEqual(["0:macro=fail", "0.1:command=pass", "0.2:expect=fail"]);
    expect(c.steps![2]).toMatchObject({ parent: "0:macro", who: "Bob", told: [], window_ms: 5000, closed_by: "timeout", hint: "fail" });
    expect(c.expected).toBe('Bob is told "Only the faction leader can do that" within 5 s');
  });

  it("a skipped by-hand expectation has no judge", () => {
    const hand: TestResult = {
      name: "org.membership.kick-by-menu",
      target: "neoforge-1.21.1",
      outcome: "skipped",
      durationMs: 0,
      steps: [],
      skip: { category: "manual", reason: "BY_HAND", unmet: [], message: "Members → shift-click Bob's head" },
      expectation: { id: "org.membership.kick-by-menu", feature: "org.membership", how: "hand" },
    };
    const row = buildResultsReport([hand], "neoforge-1.21.1").cases[0]!;
    expect(row.status).toBe("skip");
    expect(row.judged_by).toBeUndefined();
    expect(row.how).toBe("hand");
  });
});

describe("results.json — file write", () => {
  it("writes a file that round-trips through JSON.parse and validates", () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-test-results-"));
    const path = join(dir, "results.json");
    writeResults(path, RESULTS, "paper-1.21.1,fabric-1.21.1,neoforge-1.21.1,old-legacy-1.7.10", "deadbeef");
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expectValid(parsed);
    expect(parsed.sha).toBe("deadbeef");
    expect(parsed.cases).toHaveLength(4);
  });

  it("carries the invariant verdict + exception flag of a matrix case, and still validates", () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-test-results-"));
    const path = join(dir, "results.json");
    const judged: TestResult = {
      ...PASSED,
      name: "placement",
      outcome: "failed",
      failure: { message: "step 1000 (getBlock) failed", type: "INVARIANT_FAILED" },
      steps: [{ index: 1000, verb: "getBlock", outcome: "failed", durationMs: 5 }],
      matrixCase: { id: "face=north,neighbor=free", config: { face: "north", neighbor: "free" }, coverage: "pairwise", environmentKey: "" },
      invariant: {
        ref: "placement#except[0].expect[0]",
        expected: "block 0,64,-1 is *_sign",
        actual: "block assertion failed at 0,64,-1: expected *_sign, got minecraft:stone",
        exception: "except[0]: MC-12345 — tracked, not accepted",
      },
    };
    // declared (8) > executed (1): a pairwise run must never claim the whole universe.
    writeResults(path, [judged], "paper-1.21.1", "deadbeef", {
      declared: 8,
      lints: [{ rule: "dead-dimension", ref: "placement#matrix.held", message: "held is theater" }],
    });
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expectValid(parsed);
    expect(parsed.declared).toBe(8);
    expect(parsed.executed).toBe(1);
    expect(parsed.coverage_model).toBe("pairwise");
    expect(parsed.cases[0]).toMatchObject({
      id: "placement[face=north,neighbor=free]@paper-1.21.1",
      status: "fail",
      failed_step: "1000:getBlock",
      expected: "block 0,64,-1 is *_sign",
      invariant_ref: "placement#except[0].expect[0]",
      exception: "except[0]: MC-12345 — tracked, not accepted",
    });
    expect(parsed.cases[0].config).toMatchObject({ face: "north", neighbor: "free" });
    // §5.3 lints ride along in the report, so the coverage web can render them.
    expect(parsed.lints).toEqual([
      { rule: "dead-dimension", ref: "placement#matrix.held", message: "held is theater" },
    ]);
  });

  it("omits sha entirely rather than writing null/empty when unavailable", () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-test-results-"));
    const path = join(dir, "results.json");
    writeResults(path, [PASSED], "paper-1.21.1");
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect("sha" in parsed).toBe(false);
    expectValid(parsed);
  });
});
