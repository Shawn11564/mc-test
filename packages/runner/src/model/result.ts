/**
 * The result model the engine produces and the JUnit reporter consumes.
 */

export type Outcome = "passed" | "failed" | "skipped";

/** A reasoned skip (capability miss, target guard, …). */
export interface SkipInfo {
  category: "capability" | "target" | "environment" | "configuration" | "manual";
  reason: string; // e.g. NO_COMPATIBLE_DRIVER
  unmet: string[];
  message: string;
}

/**
 * Boot-log mod-load detection for a modded server (F5). A SECONDARY, informational
 * signal surfaced in the report; the authoritative proof a mod loaded is the MCTP
 * `mod.loaded` assertion in the test. Defined here (the model layer) so both the
 * provisioner and the reporters reference one type.
 */
export interface ModLoad {
  loader: string;
  /** Mod ids the target declared it expects (`target.expectMods`). */
  expected: string[];
  /** Of `expected`, the ids detected in the boot log. */
  seen: string[];
  /** Of `expected`, the ids NOT detected. */
  missing: string[];
  /** All mod ids parsed from the log (best-effort; richest on Fabric). */
  all: string[];
}

/** An informational, NON-GATING baseline screenshot diff (ROADMAP §5.4 / M4). */
export interface BaselineDiffInfo {
  baselinePath: string;
  /** False when this run only seeded the baseline candidate (no prior baseline). */
  compared: boolean;
  ratio?: number;
  diffPixels?: number;
  totalPixels?: number;
  sameSize?: boolean;
  /** Set when a PNG could not be decoded for comparison. */
  unsupported?: string;
}

/**
 * One step of a macro run (a `macro` step's sub-step), with the runner's verdict
 * (PROTOCOL.md §7.5). `label` is how the stream and results.json name it:
 * `<stepIndex>.<seq>:<kind>`, unique within the case even when it runs several
 * macros.
 */
export interface MacroSubStep {
  label: string;
  seq: number;
  /** `run` nesting: 0 = the macro the step started. */
  depth: number;
  kind: string;
  text: string;
  where: string;
  status: "pass" | "fail" | "error" | "skip";
  /** How the agent says it ended: ok, carriedOn, failed, observed, stopped. */
  agentStatus?: string;
  detail?: string;
  /** For a `waitfor`/`expect`: the check as a person reads it, and what the window held. */
  expected?: string;
  actual?: string;
  who?: string;
  told?: Array<{ seq: number; text: string }>;
  windowMs?: number;
  closedBy?: string;
  /** The agent's own reading: compared, never a verdict. */
  hint?: string;
  durationMs: number;
  startedAt: string;
  finishedAt?: string;
}

/** A `macro` step's whole run, as the runner judged it. */
export interface MacroRunRecord {
  runId: string;
  macro: string;
  /** The macro with its bound values, e.g. `member.leader-only who=Bob`. */
  title: string;
  who: string;
  /** How the agent ended it; `lost` when no end arrived. */
  end: "done" | "stopped" | "lost";
  verdict: "pass" | "fail" | "error" | "skip";
  reason: string;
  checks: { passed: number; failed: number };
  /** Checks where the agent's hint disagreed with the runner: an agent bug to look at, never a verdict. */
  hintDisagreements: number;
  steps: MacroSubStep[];
}

/** Per-step outcome within a test. */
export interface StepResult {
  index: number;
  verb: string;
  outcome: Outcome;
  durationMs: number;
  detail?: string;
  skip?: SkipInfo;
  error?: { message: string; reason?: string };
  /**
   * Artifact paths this step produced (absolute) — e.g. a `screenshot` step's
   * persisted PNG. The reporters link these; `collectArtifacts` copies them into
   * the bundle dir even on a passing test.
   */
  artifacts?: string[];
  /** Informational baseline screenshot diff recorded for a `screenshot` step. */
  baselineDiff?: BaselineDiffInfo;
  /** A `macro` step's judged run: every macro step with its verdict and evidence. */
  macro?: MacroRunRecord;
  /** When the step started (ISO), for the report's step timeline. */
  startedAt?: string;
  /**
   * The status the stream reported for this step, when it is finer than
   * `outcome` (a failed step that never got a clean read is `error`).
   */
  status?: "pass" | "fail" | "error" | "skip";
  /** For a failed step that knows: what was demanded and what happened (a macro's first red check). */
  expected?: string;
  actual?: string;
}

/** The `features.yml` expectation a case judges (`mc-test run --features`; spec/50 §4.1). */
export interface ExpectationRef {
  id: string;
  feature: string;
  section?: string;
  how: "macro" | "mctest" | "hand";
  /** `person` when someone at the bench gave the verdict of a by-hand expectation (`--at-bench`). */
  judgedBy?: "runner" | "person";
}

/** One authored test resolved against one target. */
export interface TestResult {
  name: string;
  target: string;
  loader?: string;
  mc?: string;
  driver?: string;
  outcome: Outcome;
  durationMs: number;
  steps: StepResult[];
  skip?: SkipInfo;
  failure?: { message: string; type: string };
  systemOut?: string;
  artifacts?: string[];
  /**
   * The selected driver advertised the advisory `brittle` flag (e.g. the
   * pixel/OCR last-resort driver). The runner sets this and emits a loud report
   * note (`notes`) so a brittle result is never mistaken for a reliable one
   * (ROADMAP §6.3). Advisory only — it does not affect outcome.
   */
  brittle?: boolean;
  /** Loud, human-facing report notes (e.g. the brittle-driver warning). */
  notes?: string[];
  /** Boot-log mod-load detection for a modded-server target (F5). */
  modLoad?: ModLoad;
  /** The §4–§5 invariant verdict, when the test declared an `expect:` oracle. */
  invariant?: InvariantVerdict;
  /**
   * What the test's macro checks demanded and what the told log held, when it
   * ran `macro` steps (and has no invariant): every judged check, `AND`/`;`
   * joined like an invariant's branches, so a pass can say what it proved.
   */
  checks?: { expected: string; actual: string };
  /** The `features.yml` expectation this case judges, when run with `--features`. */
  expectation?: ExpectationRef;
  /** `bench` for a macro run `mc-test watch` saw on a bench server (spec/50 D7); absent for a run this runner started. */
  origin?: "run" | "bench";
  /** The lines this case ran, per source file, and its `.exec` (spec/50 §4.3; targets with `coverage:`). */
  coverage?: { exec: string; lines: Record<string, number[]> };
  /** More of the case's configuration, beside the target identity (a watched run: its macro, who ran it, its run id). */
  config?: Record<string, unknown>;
  /** The §4 matrix case that produced this result, when applicable. */
  matrixCase?: {
    id: string;
    config: Record<string, unknown>;
    coverage: "full" | "pairwise";
    environmentKey: string;
  };
}

/**
 * The verdict of the `expect:` invariant for one case (spec §4–§6): what the
 * oracle demanded, what the world actually reported, and which authored branch
 * judged it. Absent on tests that declare no invariant.
 */
export interface InvariantVerdict {
  /** `<test>#expect[1]` (space-joined when several branches applied). */
  ref: string;
  /** The branch(es) rendered against THIS case's config. */
  expected: string;
  /** What the truth reads actually said (or why they were never evaluated). */
  actual: string;
  /** Set when an `except:` override judged this case — flagged, never hidden. */
  exception?: string;
}

/** All test results for one (suite × target). */
export interface SuiteResult {
  name: string;
  target: string;
  results: TestResult[];
}
