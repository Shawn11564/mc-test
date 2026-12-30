/**
 * Structured `results.json`, written beside the JUnit XML (docs/CI.md; spec
 * commandcenter/40-testing-loop.md §6). Where JUnit exists for CI dashboards that
 * already speak that format, results.json is the TYPED artifact other tools (the
 * CC Testing module — spec §9 phase 3) parse instead of scraping XML/console text.
 *
 * A "case" is one (test x target) cell, or — for a parameterized test — one
 * (matrix case x target) cell whose `config` carries the bound dimension values.
 * With the `expect:` invariant DSL (spec §4-§5) a case also carries the oracle's
 * verdict: `expected` / `actual` / `invariant_ref`, and `exception` when a
 * per-case `except:` override judged it instead of the shared invariant.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Outcome, StepResult, TestResult } from "../model/result.js";
import type { TargetCoverageReport } from "../coverage/Coverage.js";

export type CaseStatus = "pass" | "fail" | "error" | "skip";

/**
 * One step of a case, as the `--events` stream named it (`step` is the same
 * label, so a replay can be checked against the report step for step). A
 * `macro` step is followed by the macro's own steps (`<i>.<seq>:<kind>`,
 * `parent: "<i>:macro"`), each with the runner's verdict and, for a check, the
 * evidence window it was judged from.
 */
export interface ResultStep {
  step: string;
  status: CaseStatus;
  ms: number;
  started_at?: string;
  detail?: string;
  skip_reason?: string;
  parent?: string;
  depth?: number;
  kind?: string;
  text?: string;
  where?: string;
  expected?: string;
  actual?: string;
  who?: string;
  told?: Array<{ seq: number; text: string }>;
  window_ms?: number;
  closed_by?: string;
  /** The agent's own reading of a check: compared, never the verdict. */
  hint?: string;
  agent_status?: string;
}

export interface ResultCase {
  id: string;
  config: Record<string, unknown>;
  status: CaseStatus;
  ms: number;
  failed_step?: string;
  expected?: string;
  actual?: string;
  evidence: string[];
  skip_reason?: string;
  invariant_ref?: string;
  /**
   * Set when a per-case `except:` override replaced the shared invariant for
   * this case (spec §4: allowed, but visually flagged — exceptions are where
   * circular oracles sneak back in). Carries the authored justification.
   */
  exception?: string;
  /** Every step the case ran, in order, with macro steps under their `macro` step. */
  steps?: ResultStep[];
  /** The `features.yml` expectation this case judges (`mc-test run --features`, spec/50 §4.1). */
  expectation?: string;
  feature?: string;
  section?: string;
  /** How the expectation is tested: `macro`, `mctest` or `hand`. */
  how?: string;
  /** Who gave the verdict: the runner, or a person at the bench for a by-hand expectation. */
  judged_by?: "runner" | "person";
  /** `bench` for a macro run `mc-test watch` saw on a bench server; absent for a run this runner started. */
  origin?: "run" | "bench";
  /** The lines this case ran (per `package/File.java`) and its own `.exec` (spec/50 §4.3). */
  coverage?: { exec: string; lines: Record<string, number[]> };
}

/** A static §5.3 finding about the run's tests (vacuous branch / dead dimension). */
export interface ResultLint {
  rule: string;
  ref: string;
  message: string;
}

export interface ResultsReport {
  declared: number;
  executed: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  coverage_model: string;
  target: string;
  sha?: string;
  cases: ResultCase[];
  /**
   * Static lint findings (spec §5.3). Carried in the report — not just printed —
   * so a vacuous branch renders like a skip in the coverage web instead of
   * silently inflating the completeness bar.
   */
  lints?: ResultLint[];
  /** Code coverage per target that had `coverage:` (spec/50 §4.3): lines with code, lines run, mixins n/a. */
  coverage?: TargetCoverageReport[];
}

/** Run-level facts the reporter cannot derive from the results alone. */
export interface ResultsReportOptions {
  /**
   * The DECLARED universe (spec §4/§7): the full cross-product the run's tests
   * declare. Only the caller knows what was expanded; absent, it falls back to
   * the case count (a flat run declares exactly what it produced).
   */
  declared?: number;
  /** Static §5.3 findings for the tests in this run. */
  lints?: ResultLint[];
  /** Code coverage per target that had `coverage:` (spec/50 §4.3). */
  coverage?: TargetCoverageReport[];
}

/**
 * pass|fail|error|skip per spec §4. A broken `expect:` branch is the canonical
 * `fail` — the steps ran and the EXPECTATION gave way (the runner stamps
 * `INVARIANT_FAILED`). A whole-test exception or a provisioning failure means the
 * run never got a clean read on any expectation → `error`. Any other step-level
 * outcome (an MCTP primitive/assertion result) is a `fail`.
 */
function classifyStatus(outcome: Outcome, failureType: string | undefined): CaseStatus {
  if (outcome === "skipped") return "skip";
  if (outcome === "passed") return "pass";
  if (failureType === "INVARIANT_FAILED") return "fail";
  if (failureType === "ProvisionError" || failureType === "Error") return "error";
  return "fail";
}

function failedStepOf(steps: StepResult[]): StepResult | undefined {
  return steps.find((s) => s.outcome === "failed");
}

const statusOf = (s: StepResult): CaseStatus =>
  s.status ?? (s.outcome === "passed" ? "pass" : s.outcome === "failed" ? "fail" : "skip");

/** The label of the step that failed — the macro step inside a `macro` step when one failed. */
function failedLabelOf(step: StepResult): string {
  const inner = step.macro?.steps.find((m) => m.status === "fail" || m.status === "error");
  return inner ? inner.label : `${step.index}:${step.verb}`;
}

const dropUndefined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** The report's step rows: every step, a `macro` step's own steps right after it. */
export function resultStepsOf(steps: StepResult[]): ResultStep[] {
  const out: ResultStep[] = [];
  for (const s of steps) {
    const label = `${s.index}:${s.verb}`;
    out.push(
      dropUndefined({
        step: label,
        status: statusOf(s),
        ms: s.durationMs,
        started_at: s.startedAt,
        detail: s.detail ?? s.error?.message,
        skip_reason: s.skip ? `${s.skip.reason} — ${s.skip.message}` : undefined,
        kind: s.macro ? "macro" : undefined,
        text: s.macro?.title,
        expected: s.expected,
        actual: s.actual,
      }),
    );
    for (const m of s.macro?.steps ?? []) {
      out.push(
        dropUndefined({
          step: m.label,
          status: m.status,
          ms: m.durationMs,
          started_at: m.startedAt,
          detail: m.detail,
          parent: label,
          depth: m.depth,
          kind: m.kind,
          text: m.text,
          where: m.where,
          expected: m.expected,
          actual: m.actual,
          who: m.who,
          told: m.told,
          window_ms: m.windowMs,
          closed_by: m.closedBy,
          hint: m.hint,
          agent_status: m.agentStatus,
        }),
      );
    }
  }
  return out;
}

/**
 * The stable identity of a case. The `--events` stream emits exactly this id, so
 * a live view and the final report describe the same cases — anything computing
 * its own id would silently split one case into two.
 */
export function caseIdOf(name: string, target: string, matrixCaseId?: string): string {
  return matrixCaseId ? `${name}[${matrixCaseId}]@${target}` : `${name}@${target}`;
}

/** The case's configuration: target identity + any bound matrix dimensions. */
export function caseConfigOf(
  meta: { target: string; loader?: string; mc?: string; driver?: string },
  matrixConfig?: Record<string, unknown>,
): Record<string, unknown> {
  const config: Record<string, unknown> = { target: meta.target, ...(matrixConfig ?? {}) };
  if (meta.loader) config["loader"] = meta.loader;
  if (meta.mc) config["mc"] = meta.mc;
  if (meta.driver) config["driver"] = meta.driver;
  return config;
}

/** Build one report case from a `TestResult`. */
export function toResultCase(r: TestResult): ResultCase {
  const status = classifyStatus(r.outcome, r.failure?.type);
  const failedStep = status === "fail" || status === "error" ? failedStepOf(r.steps) : undefined;
  const config = caseConfigOf(r, { ...(r.matrixCase?.config ?? {}), ...(r.config ?? {}) });

  return {
    id: caseIdOf(r.name, r.target, r.matrixCase?.id),
    config,
    status,
    ms: r.durationMs,
    ...(failedStep ? { failed_step: failedLabelOf(failedStep) } : {}),
    // The oracle's verdict, when the test declared one (spec §5–§6). Written on
    // every status, not just failures: a pass that cannot say WHAT it proved is
    // the circular-oracle failure mode in miniature.
    ...(r.invariant
      ? {
          expected: r.invariant.expected,
          actual: r.invariant.actual,
          invariant_ref: r.invariant.ref,
          ...(r.invariant.exception ? { exception: r.invariant.exception } : {}),
        }
      : r.checks
        ? { expected: r.checks.expected, actual: r.checks.actual }
        : {}),
    evidence: r.artifacts ?? [],
    ...(r.skip ? { skip_reason: `${r.skip.reason} — ${r.skip.message}` } : {}),
    ...(r.steps.length ? { steps: resultStepsOf(r.steps) } : {}),
    ...(r.expectation
      ? {
          expectation: r.expectation.id,
          feature: r.expectation.feature,
          ...(r.expectation.section ? { section: r.expectation.section } : {}),
          how: r.expectation.how,
          // Only a decided case has a judge: a by-hand expectation nobody did is a skip, judged by no one.
          ...(status === "skip"
            ? {}
            : { judged_by: r.expectation.judgedBy ?? (r.expectation.how === "hand" ? "person" : "runner") }),
        }
      : {}),
    ...(r.origin ? { origin: r.origin } : {}),
    ...(r.coverage ? { coverage: r.coverage } : {}),
  };
}

/**
 * Aggregate a set of `TestResult`s into the run-level totals + per-case array.
 *
 * `executed` counts cases that actually ran steps: a skip is
 * declared-but-not-executed and counts AGAINST completeness (spec §4), never
 * toward it.
 */
export function buildResultsReport(
  results: TestResult[],
  targets: string,
  sha?: string,
  options: ResultsReportOptions = {},
): ResultsReport {
  const { declared, lints, coverage } = options;
  const cases = results.map(toResultCase);
  const passed = cases.filter((c) => c.status === "pass").length;
  const failed = cases.filter((c) => c.status === "fail").length;
  const errored = cases.filter((c) => c.status === "error").length;
  const skipped = cases.filter((c) => c.status === "skip").length;
  return {
    declared: Math.max(declared ?? cases.length, cases.length),
    executed: passed + failed + errored,
    passed,
    failed,
    errored,
    skipped,
    coverage_model: results.some((result) => result.matrixCase?.coverage === "pairwise")
      ? "pairwise"
      : results.some((result) => result.matrixCase?.coverage === "full")
        ? "full"
        : "flat",
    target: targets,
    ...(sha ? { sha } : {}),
    cases,
    ...(lints?.length ? { lints } : {}),
    ...(coverage?.length ? { coverage } : {}),
  };
}

/** Render and write `results.json` to disk. */
export function writeResults(
  path: string,
  results: TestResult[],
  targets: string,
  sha?: string,
  options: ResultsReportOptions = {},
): void {
  mkdirSync(dirname(path), { recursive: true });
  const report = buildResultsReport(results, targets, sha, options);
  writeFileSync(path, JSON.stringify(report, null, 2), "utf8");
}
