/**
 * Runs one of a project's saved macros on a server agent and judges it here
 * (PROTOCOL.md §7.5 `bench.runMacro`; commandcenter spec/50 D2, D6).
 *
 * The agent starts the macro, runs its steps one tick at a time and reports
 * every step twice (`event.macroStep`, `phase: "start"` then `"end"`), each
 * `waitfor`/`expect` ending with its evidence window. This module follows the
 * run, judges every window with `judgeCheck` (never the agent's `hint`), and
 * decides the run's verdict. It also keeps an unattended run from hanging: a
 * `pause` step nobody is there for is stopped (`bench.stopMacro`) and the run
 * reads as a skip that needs a person; a run past its budget is stopped and
 * reads as an error.
 */
import type {
  EventMacroEndData,
  EventMacroStartData,
  EventMacroStepData,
  MacroCheck,
  MacroStartedBy,
  MacroStepKind,
  MacroStepStatus,
} from "@mc-test/protocol";
import type { Session } from "./Session.js";
import { describeActual, describeExpected, judgeCheck, type CheckVerdict } from "./MacroJudge.js";

/** What to run: as `/m <name> <args>` would, as the console or as an agent-owned actor. */
export interface MacroRequest {
  name: string;
  args?: string;
  as?: string;
}

/** The runner's verdict for one step (the same four statuses results.json uses). */
export type MacroStepVerdict = "pass" | "fail" | "error" | "skip";

/** One step of a run, with the agent's report and the runner's verdict. */
export interface JudgedMacroStep {
  seq: number;
  depth: number;
  kind: MacroStepKind;
  text: string;
  where: string;
  /** Unset while the step runs. */
  status?: MacroStepVerdict;
  /** How the agent says it ended. */
  agentStatus?: MacroStepStatus;
  detail?: string;
  /** The evidence window of a `waitfor`/`expect`. */
  check?: MacroCheck;
  /** The runner's verdict on `check` (absent without one). */
  verdict?: CheckVerdict;
  expected?: string;
  actual?: string;
  startedAt: number;
  endedAt?: number;
}

export interface JudgedMacroRun {
  runId: string;
  macro: string;
  title: string;
  who: string;
  startedBy?: MacroStartedBy;
  /** `done`/`stopped` as the agent ended it; `lost` when no end arrived (timeout or a dropped connection). */
  end: "done" | "stopped" | "lost";
  endText?: string;
  steps: JudgedMacroStep[];
  verdict: MacroStepVerdict;
  /** Why: the first failing check, the step that stopped the run, or what needs a person. */
  reason: string;
  checks: { passed: number; failed: number };
  /** Checks where the agent's hint said otherwise: a sign of an agent bug, never a verdict. */
  hintDisagreements: number;
  ms: number;
}

export interface MacroRunHooks {
  onStart?(run: { runId: string; macro: string; title: string; who: string; startedBy: MacroStartedBy }): void;
  onStepStart?(step: JudgedMacroStep): void;
  onStepEnd?(step: JudgedMacroStep): void;
  /**
   * A `pause` step began: a step only a person can do. Resolve `true` when the
   * person did it (the run goes on), `false` to stop. Without this hook the run
   * is unattended and the pause stops it at once (spec/50 D6: never hang).
   */
  onPause?(step: JudgedMacroStep): Promise<boolean>;
}

export interface MacroRunOptions {
  /** Budget for the whole run, not counting time spent waiting for a person. Default 120 s. */
  timeoutMs?: number;
  hooks?: MacroRunHooks;
}

/** The request was refused, so no run started (unknown macro, arguments that don't fit, an actor not online…). */
export class MacroStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MacroStartError";
  }
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Parse the `/m` shorthand: `"member.leader-only Bob"` → `{ name: "member.leader-only", args: "Bob" }`. */
export function parseMacroShorthand(text: string): MacroRequest {
  const trimmed = text.trim().replace(/^\/?(?:m|macro run)\s+/, "");
  const space = trimmed.search(/\s/);
  if (space < 0) return { name: trimmed };
  return { name: trimmed.slice(0, space), args: trimmed.slice(space + 1).trim() };
}

/** `member.leader-only Bob` — how a person would type it after `/m`. */
export function describeMacroRequest(req: MacroRequest): string {
  return [req.name, req.args ?? ""].join(" ").trim() + (req.as ? ` (as ${req.as})` : "");
}

/** The runner's verdict for one ended step. */
function judgeStep(step: JudgedMacroStep): void {
  if (step.check) {
    step.verdict = judgeCheck(step.check);
    step.expected = describeExpected(step.check);
    step.actual = describeActual(step.check);
    step.status = step.verdict;
    return;
  }
  switch (step.agentStatus) {
    case "ok":
    case "carriedOn": // a `-/` command failed on purpose-tolerant ground: the run carries on
      step.status = "pass";
      return;
    case "failed":
      step.status = "fail";
      return;
    case "observed":
      // A check that reports no evidence can't be judged: never a pass.
      step.status = "error";
      step.detail = step.detail ?? "the agent reported no evidence window";
      return;
    case "stopped":
    default:
      step.status = "skip";
  }
}

/**
 * Follows ONE macro run through its events and judges it: every step as it
 * ends, and the run once it's over. `runJudgedMacro` uses it for a run it
 * started; `mc-test watch` for every run it sees on a bench server, a `/m`
 * typed in game included — so both have exactly the same judge.
 */
export class MacroRunFollower {
  info?: EventMacroStartData;
  private readonly steps = new Map<number, JudgedMacroStep>();
  private endData?: EventMacroEndData;
  private lostReason?: string;
  private needsPerson?: JudgedMacroStep;
  private stoppedByUs?: "pause" | "timeout";
  private readonly started = Date.now();
  private settle: () => void = () => {};
  /** Resolves when the run ends (or is lost). */
  readonly ended: Promise<void>;

  constructor(
    readonly runId: string,
    private readonly hooks: MacroRunHooks = {},
    /** Called when a `pause` step starts (the controller decides what to do about it). */
    private readonly onPauseStart?: (step: JudgedMacroStep) => void,
  ) {
    this.ended = new Promise<void>((resolve) => {
      this.settle = resolve;
    });
  }

  get done(): boolean {
    return this.endData !== undefined || this.lostReason !== undefined;
  }

  /** Feed one notification; anything that isn't this run's macro event is ignored. */
  accept(method: string, params: Record<string, unknown>): void {
    const data = params["data"] as { runId?: string } | undefined;
    if (!data || data.runId !== this.runId) return;
    if (method === "event.macroStart") {
      this.info = data as EventMacroStartData;
      this.hooks.onStart?.({
        runId: this.info.runId,
        macro: this.info.macro,
        title: this.info.title,
        who: this.info.who,
        startedBy: this.info.startedBy,
      });
      return;
    }
    if (method === "event.macroEnd") {
      this.endData = data as EventMacroEndData;
      this.settle();
      return;
    }
    if (method !== "event.macroStep") return;
    const event = data as EventMacroStepData;
    if (event.phase === "start") {
      const step: JudgedMacroStep = {
        seq: event.seq,
        depth: event.depth,
        kind: event.kind,
        text: event.text,
        where: event.where,
        startedAt: Date.now(),
      };
      this.steps.set(event.seq, step);
      this.hooks.onStepStart?.(step);
      if (step.kind === "pause") this.onPauseStart?.(step);
      return;
    }
    const step = this.steps.get(event.seq);
    if (!step) return; // an end for a step we never saw start: nothing honest to attach it to
    step.agentStatus = event.status;
    if (event.detail !== undefined) step.detail = event.detail;
    if (event.check) step.check = event.check;
    step.endedAt = Date.now();
    judgeStep(step);
    if (step.kind === "pause" && event.status === "stopped" && this.needsPerson === step) {
      step.detail = `needs a person: ${step.text.replace(/^pause\s*/, "") || "a step only a person can do"}`;
    }
    this.hooks.onStepEnd?.(step);
  }

  /** The controller stopped the run because a pause had nobody to do it. */
  stoppedForPerson(step: JudgedMacroStep): void {
    this.needsPerson = step;
    this.stoppedByUs = "pause";
  }

  /** The controller stopped the run because it ran past its budget. */
  stoppedForTime(): void {
    this.stoppedByUs = "timeout";
  }

  /** No end will come (the connection closed, or the agent never reported one). */
  lost(reason: string): void {
    if (this.done) return;
    this.lostReason = reason;
    this.settle();
  }

  /**
   * The run's verdict and why. Steps still open are closed as cut short. A check
   * that failed decides the run whatever happened after it; a run its controller
   * stopped for time is an error, for a pause nobody could do a skip; a refused
   * command (a failed step) makes it red; one stopped by someone else before its
   * end (`/macro stop`) proved nothing either way: a skip.
   */
  finish(budgetMs?: number, fallback?: { macro: string; title: string; who: string }): JudgedMacroRun {
    const ordered = [...this.steps.values()].sort((a, b) => a.seq - b.seq);
    for (const step of ordered) {
      if (step.status) continue;
      step.status = "skip";
      step.detail = step.detail ?? "cut short: the run ended while this step was open";
      step.endedAt = Date.now();
      this.hooks.onStepEnd?.(step);
    }
    const judged = ordered.filter((s) => s.verdict);
    const failedChecks = judged.filter((s) => s.verdict === "fail");
    const hintDisagreements = judged.filter((s) => s.check && s.check.hint !== s.verdict).length;
    const failedStep = ordered.find((s) => s.status === "fail" && !s.check) ?? ordered.find((s) => s.status === "error");
    let verdict: MacroStepVerdict;
    let reason: string;
    if (failedChecks.length) {
      verdict = "fail";
      const first = failedChecks[0]!;
      reason = `${failedChecks.length} of ${judged.length} checks failed — first at ${first.where}: expected ${first.expected}; ${first.actual}`;
    } else if (this.stoppedByUs === "timeout") {
      verdict = "error";
      reason = `ran past its ${(budgetMs ?? DEFAULT_TIMEOUT_MS) / 1000} s budget and was stopped`;
    } else if (this.needsPerson) {
      verdict = "skip";
      reason = `needs a person at ${this.needsPerson.where}: ${this.needsPerson.text.replace(/^pause\s*/, "") || "a pause step"}`;
    } else if (this.lostReason) {
      verdict = "error";
      reason = this.lostReason;
    } else if (failedStep) {
      verdict = failedStep.status === "error" ? "error" : "fail";
      reason = `${this.endData?.status === "stopped" ? "stopped at" : "at"} ${failedStep.where} (${failedStep.text}): ${failedStep.detail ?? "it failed"}`;
    } else if (this.endData?.status === "stopped") {
      verdict = "skip";
      reason = `stopped before its end, nothing failing: ${this.endData.text}`;
    } else {
      verdict = "pass";
      reason = judged.length ? `${judged.length}/${judged.length} checks passed` : "no checks: every step ran without failing";
    }
    return {
      runId: this.runId,
      macro: this.info?.macro ?? fallback?.macro ?? "?",
      title: this.info?.title ?? fallback?.title ?? "?",
      who: this.info?.who ?? fallback?.who ?? "console",
      ...(this.info?.startedBy ? { startedBy: this.info.startedBy } : {}),
      end: this.endData ? this.endData.status : "lost",
      ...(this.endData ? { endText: this.endData.text } : {}),
      steps: ordered,
      verdict,
      reason,
      checks: { passed: judged.length - failedChecks.length, failed: failedChecks.length },
      hintDisagreements,
      ms: Date.now() - this.started,
    };
  }
}

/**
 * Start a macro and follow it to its end, judging every check. Rejects with
 * `MacroStartError` when the agent refuses the request; otherwise always
 * resolves, with the verdict and why.
 */
export async function runJudgedMacro(
  session: Session,
  req: MacroRequest,
  options: MacroRunOptions = {},
): Promise<JudgedMacroRun> {
  const hooks = options.hooks ?? {};
  const budget = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = Date.now();
  let follower: MacroRunFollower | undefined;
  /** Time spent waiting for a person, which doesn't count against the budget. */
  let personMs = 0;
  let waitingSince: number | undefined;
  const personTime = (): number => personMs + (waitingSince === undefined ? 0 : Date.now() - waitingSince);
  const early: Array<[string, Record<string, unknown>]> = [];

  const onPause = async (step: JudgedMacroStep): Promise<void> => {
    const f = follower!;
    if (!hooks.onPause) {
      f.stoppedForPerson(step);
      await session.call("bench.stopMacro", { runId: f.runId }).catch(() => {});
      return;
    }
    waitingSince = Date.now();
    let go = false;
    try {
      go = await hooks.onPause(step);
    } finally {
      personMs += Date.now() - waitingSince;
      waitingSince = undefined;
    }
    if (go) {
      await session.call("bench.continueMacro", { runId: f.runId }).catch(() => {});
    } else {
      f.stoppedForPerson(step);
      await session.call("bench.stopMacro", { runId: f.runId }).catch(() => {});
    }
  };

  // Subscribe before asking: the first step can arrive before the reply that names the run.
  const off = session.onNotification((method, params) => {
    if (!follower) {
      early.push([method, params]);
      return;
    }
    follower.accept(method, params);
  });
  try {
    let reply: { runId?: string };
    try {
      reply = await session.call<{ runId?: string }>("bench.runMacro", {
        name: req.name,
        ...(req.args ? { args: req.args } : {}),
        ...(req.as ? { as: req.as } : {}),
      });
    } catch (err) {
      throw new MacroStartError(err instanceof Error ? err.message : String(err));
    }
    if (!reply.runId) throw new MacroStartError("bench.runMacro answered without a runId");
    follower = new MacroRunFollower(reply.runId, hooks, (step) => void onPause(step));
    for (const [method, params] of early.splice(0)) follower.accept(method, params);

    // Wait for the end, the budget (person time excluded), or the connection to go.
    const offClose = session.onClose(() => follower!.lost("the agent's connection closed before the run ended"));
    try {
      while (!follower.done) {
        const left = started + budget + personTime() - Date.now();
        if (left <= 0) {
          follower.stoppedForTime();
          await session.call("bench.stopMacro", { runId: follower.runId }).catch(() => {});
          // Give the stop a moment to report the run's end; a dead agent won't.
          await Promise.race([follower.ended, new Promise((r) => setTimeout(r, 2000))]);
          follower.lost(`no end within ${budget / 1000} s`);
          break;
        }
        await Promise.race([follower.ended, new Promise((r) => setTimeout(r, Math.min(left, 250)))]);
      }
    } finally {
      offClose();
    }
  } finally {
    off();
  }
  return follower.finish(budget, { macro: req.name, title: describeMacroRequest(req), who: req.as ?? "console" });
}
