/**
 * The NDJSON run-event stream (`--events`; spec commandcenter/40-testing-loop.md §6).
 *
 * One JSON object per line, emitted as the run happens, so a live consumer can
 * animate a matrix run instead of waiting for `results.json` at the end. The
 * vocabulary is fixed by the consumer that already exists (Command Center's
 * `src/lib/mcTestEvents.ts` + `src/modules/testing/liveReplay.ts`): seven event
 * types, `lowerCamelCase` fields, ISO timestamps.
 *
 * Invariants that consumer depends on — do not break them casually:
 *  - `caseId` is the SAME id `results.json` uses (`caseIdOf`), so a live view and
 *    the final report describe the same cases.
 *  - `step` labels are `<index>:<verb>`, unique within a case: the consumer keys
 *    open steps by `(caseId, step)` and would otherwise merge two steps into one.
 *  - `run-start` carries the DECLARED universe (`cases[]`), which is what lets a
 *    trellis draw the whole matrix before a single case has run.
 *  - there is no `step-skip` type: a skipped step is a `step-pass` carrying
 *    `status: "skip"`. The `status` field is authoritative, never the type name.
 *  - a `macro` step (`<i>:macro`) streams the macro's own steps between its
 *    start and end, labelled `<i>.<seq>:<kind>` with `parent: "<i>:macro"` and
 *    the macro's `depth`/`kind`/`text`/`where`; a judged check's end carries
 *    `expected`/`actual` and its evidence window (`who`, `told`, `windowMs`,
 *    `closedBy`, the agent's `hint`). A `-/` command that failed and carried on
 *    is a `step-pass` (`agentStatus: "carriedOn"`): a consumer turns a case red
 *    on any `step-fail`.
 */
import { appendFileSync, mkdirSync, openSync, closeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CaseStatus, ResultCase, ResultsReport } from "./ResultsReporter.js";

export type McTestEventType =
  | "run-start"
  | "case-start"
  | "step-start"
  | "step-pass"
  | "step-fail"
  | "case-end"
  | "run-end";

/** Run-level counters carried by `run-start` (partial) and `run-end` (complete). */
export interface EventSummary {
  declared?: number;
  executed?: number;
  passed?: number;
  failed?: number;
  errored?: number;
  skipped?: number;
  coverageModel?: string;
  target?: string;
  sha?: string;
}

/** One declared case, as announced up front by `run-start`. */
export interface EventDeclaredCase {
  id: string;
  config: Record<string, unknown>;
}

/** What a step event can say about the step itself (macro steps fill most of it). */
export interface EventStepFields {
  /** The step this one belongs to, e.g. `0:macro` for the macro's own steps. */
  parent?: string;
  /** `run` nesting inside a macro: 0 = the macro the step started. */
  depth?: number;
  /** A macro step's kind (command, wait, waitfor, expect, run, say, pause), or `macro` for the step that runs one. */
  kind?: string;
  /** The step as it ran, placeholders filled. */
  text?: string;
  /** `file:line` of a macro step. */
  where?: string;
}

/** A judged check's evidence on its step's end (macro `waitfor`/`expect`). */
export interface EventCheckFields {
  who?: string;
  told?: Array<{ seq: number; text: string }>;
  windowMs?: number;
  closedBy?: string;
  /** The agent's own reading: never the verdict (`status` is). */
  hint?: string;
  /** How the agent says the step ended: ok, carriedOn, failed, observed, stopped. */
  agentStatus?: string;
}

/** Feature-map fields a case announces itself with (`mc-test run --features`, `mc-test watch`). */
export interface EventCaseFields {
  /** The `features.yml` expectation this case judges. */
  expectation?: string;
  feature?: string;
  section?: string;
  /** How the expectation is tested: macro, mctest or hand. */
  how?: string;
  /** `run` (this runner started it) or `bench` (a macro someone ran on the bench server, seen by `mc-test watch`). */
  origin?: string;
}

/** The on-the-wire event object (fields present only when meaningful). */
export interface McTestEvent extends EventStepFields, EventCheckFields, EventCaseFields {
  type: McTestEventType;
  timestamp: string;
  caseId?: string;
  config?: Record<string, unknown>;
  step?: string;
  status?: CaseStatus;
  ms?: number;
  detail?: string;
  failedStep?: string;
  expected?: string;
  actual?: string;
  evidence?: string[];
  skipReason?: string;
  invariantRef?: string;
  exception?: string;
  cases?: EventDeclaredCase[];
  summary?: EventSummary;
}

const drop = <T extends Record<string, unknown>>(event: T): T =>
  Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)) as T;

/** The feature-map identity a report row carries, in the stream's spelling. */
export function caseFieldsOf(result: ResultCase): EventCaseFields {
  return drop({
    expectation: result.expectation,
    feature: result.feature,
    section: result.section,
    how: result.how,
    origin: result.origin,
  });
}

/**
 * Emits the stream. Every method is fire-and-forget and MUST never throw into a
 * run: a broken pipe or a full disk is a reporting problem, and turning a green
 * run red because nobody was listening would be its own kind of lie.
 */
export class EventStream {
  /** Case ids that have already announced themselves (see `ensureAnnounced`). */
  private readonly started = new Set<string>();
  private broken = false;

  constructor(
    private readonly write: (line: string) => void,
    private readonly closeSink?: () => void,
    /** Injectable clock — the replay tests need deterministic timestamps. */
    private readonly now: () => Date = () => new Date(),
  ) {}

  private emit(event: McTestEvent): void {
    if (this.broken) return;
    try {
      this.write(`${JSON.stringify(drop({ ...event, timestamp: this.now().toISOString() }))}\n`);
    } catch {
      // One failure is enough: stop trying rather than spamming the console.
      this.broken = true;
    }
  }

  runStart(cases: EventDeclaredCase[], summary: EventSummary): void {
    this.emit({ type: "run-start", timestamp: "", cases, summary });
  }

  caseStart(caseId: string, config: Record<string, unknown>, extra: EventCaseFields = {}): void {
    this.started.add(caseId);
    this.emit({ type: "case-start", timestamp: "", caseId, config, ...extra });
  }

  stepStart(caseId: string, step: string, extra: EventStepFields = {}): void {
    this.emit({ type: "step-start", timestamp: "", caseId, step, ...extra });
  }

  stepEnd(
    caseId: string,
    step: string,
    status: CaseStatus,
    ms: number,
    extra: Pick<McTestEvent, "detail" | "expected" | "actual" | "evidence" | "skipReason"> &
      EventStepFields &
      EventCheckFields = {},
  ): void {
    this.emit({
      type: status === "fail" || status === "error" ? "step-fail" : "step-pass",
      timestamp: "",
      caseId,
      step,
      status,
      ms,
      ...extra,
    });
  }

  /** Close a case from its final report row, so live and final agree exactly. */
  caseEnd(result: ResultCase): void {
    this.started.add(result.id);
    this.emit({
      type: "case-end",
      timestamp: "",
      caseId: result.id,
      config: result.config,
      status: result.status,
      ms: result.ms,
      failedStep: result.failed_step,
      expected: result.expected,
      actual: result.actual,
      evidence: result.evidence.length ? result.evidence : undefined,
      skipReason: result.skip_reason,
      invariantRef: result.invariant_ref,
      exception: result.exception,
      ...caseFieldsOf(result),
    });
  }

  /**
   * Announce a case that never reached the runner — a preflight/driver skip or a
   * provisioning error — as a start/end pair, so every declared case the report
   * contains also appears in the stream. Without this a live view would sit
   * forever on cases that were decided before any session opened.
   */
  ensureAnnounced(result: ResultCase): void {
    if (this.started.has(result.id)) return;
    this.caseStart(result.id, result.config, caseFieldsOf(result));
    this.caseEnd(result);
  }

  runEnd(report: ResultsReport): void {
    this.emit({
      type: "run-end",
      timestamp: "",
      summary: {
        declared: report.declared,
        executed: report.executed,
        passed: report.passed,
        failed: report.failed,
        errored: report.errored,
        skipped: report.skipped,
        coverageModel: report.coverage_model,
        target: report.target,
        sha: report.sha,
      },
    });
  }

  close(): void {
    try {
      this.closeSink?.();
    } catch {
      /* closing a report sink must never fail a run */
    }
  }
}

/**
 * Open the stream named by `--events`: bare (`true`) or `stdout` writes NDJSON to
 * stdout beside the human output (a consumer ignores non-JSON lines); `stderr`
 * keeps stdout clean; anything else is a file path, truncated at open. Several
 * sinks, comma-separated (`stdout,build/report/events.ndjson`), each get every
 * line: a live view reads stdout while the file keeps the run for a replay. A
 * sink that fails stops on its own; the others carry on.
 */
export function openEventStream(spec: string | undefined): EventStream | undefined {
  if (spec === undefined || spec === "false" || spec === "") return undefined;
  const sinks = (spec === "true" ? "stdout" : spec)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => ({ write: openSink(s), broken: false }));
  if (!sinks.length) return undefined;
  return new EventStream((line) => {
    for (const sink of sinks) {
      if (sink.broken) continue;
      try {
        sink.write(line);
      } catch {
        sink.broken = true;
      }
    }
  });
}

function openSink(spec: string): (line: string) => void {
  if (spec === "stdout") return (line) => process.stdout.write(line);
  if (spec === "stderr") return (line) => process.stderr.write(line);
  const path = resolve(spec);
  mkdirSync(dirname(path), { recursive: true });
  closeSync(openSync(path, "w")); // truncate: one file per run, never appended across runs
  return (line) => appendFileSync(path, line, "utf8");
}

/** Parse one NDJSON line; non-JSON console output returns `null`. */
export function parseEventLine(line: string): McTestEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as McTestEvent;
    return typeof parsed?.type === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** A run reconstructed from its event log (the shape `results.json` also describes). */
export interface ReplayedRun {
  summary: EventSummary;
  declared: EventDeclaredCase[];
  cases: Array<{
    id: string;
    config: Record<string, unknown>;
    status: CaseStatus;
    expectation?: string;
    origin?: string;
    ms: number;
    steps: Array<
      { step: string; status: CaseStatus; ms: number; detail?: string; expected?: string; actual?: string } & EventStepFields
    >;
    failedStep?: string;
    expected?: string;
    actual?: string;
    evidence?: string[];
    skipReason?: string;
    invariantRef?: string;
    exception?: string;
  }>;
}

/**
 * Replay an event log back into a run. This is the stream's own conformance
 * check: a log that cannot rebuild the run it described is not a faithful
 * stream, however well-formed each line looks. (Command Center's `liveReplay.ts`
 * is the same reduction with a UI attached; this one exists so mc-test tests its
 * OWN contract rather than trusting the consumer to notice.)
 */
export function replayEvents(lines: Iterable<string>): ReplayedRun {
  const run: ReplayedRun = { summary: {}, declared: [], cases: [] };
  const byId = new Map<string, ReplayedRun["cases"][number]>();
  const ensure = (id: string, config?: Record<string, unknown>) => {
    let entry = byId.get(id);
    if (!entry) {
      entry = { id, config: config ?? {}, status: "skip", ms: 0, steps: [] };
      byId.set(id, entry);
      run.cases.push(entry);
    }
    if (config && Object.keys(config).length) entry.config = config;
    return entry;
  };

  for (const line of lines) {
    const event = parseEventLine(line);
    if (!event) continue;
    if (event.type === "run-start") {
      run.declared = event.cases ?? [];
      run.summary = { ...run.summary, ...(event.summary ?? {}) };
      continue;
    }
    if (event.type === "run-end") {
      run.summary = { ...run.summary, ...(event.summary ?? {}) };
      continue;
    }
    if (!event.caseId) continue;
    const entry = ensure(event.caseId, event.config);
    if (event.expectation) entry.expectation = event.expectation;
    if (event.origin) entry.origin = event.origin;
    if (event.type === "step-start") {
      entry.steps.push({
        step: event.step ?? `step ${entry.steps.length}`,
        status: "skip",
        ms: 0,
        ...drop({ parent: event.parent, depth: event.depth, kind: event.kind, text: event.text, where: event.where }),
      });
      continue;
    }
    if (event.type === "step-pass" || event.type === "step-fail") {
      const label = event.step ?? "";
      const open = [...entry.steps].reverse().find((s) => s.step === label);
      const step = open ?? { step: label, status: "skip" as CaseStatus, ms: 0 };
      if (!open) entry.steps.push(step);
      step.status = event.status ?? (event.type === "step-fail" ? "fail" : "pass");
      step.ms = event.ms ?? 0;
      if (event.detail) step.detail = event.detail;
      if (event.expected) step.expected = event.expected;
      if (event.actual) step.actual = event.actual;
      continue;
    }
    if (event.type === "case-end") {
      entry.status = event.status ?? "skip";
      entry.ms = event.ms ?? 0;
      if (event.failedStep) entry.failedStep = event.failedStep;
      if (event.expected) entry.expected = event.expected;
      if (event.actual) entry.actual = event.actual;
      if (event.evidence) entry.evidence = event.evidence;
      if (event.skipReason) entry.skipReason = event.skipReason;
      if (event.invariantRef) entry.invariantRef = event.invariantRef;
      if (event.exception) entry.exception = event.exception;
    }
  }
  return run;
}
