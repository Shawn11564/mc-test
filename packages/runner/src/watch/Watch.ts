/**
 * `mc-test watch` (commandcenter spec/50 D7, §4.2): attach to a running bench
 * server and judge every macro run on it — a `/m` someone typed in game, the
 * macro menu, another runner's `bench.runMacro` — with the same judge a test
 * run uses, streaming each run as a case (`origin: "bench"`) on the `--events`
 * stream and, with an output folder, into results.json as it goes.
 *
 * The agent sends every run's events to every client (PROTOCOL.md §7.5), so
 * the watcher needs no subscription: it negotiates `benchMacros` and listens.
 * A run that began before the watch attached isn't judged (its first steps
 * were never seen). The connection is kept: when the bench server restarts the
 * watcher reconnects, and a run cut off by the drop ends as an error.
 */
import { PROTOCOL_VERSION } from "@mc-test/protocol";
import { MctpClient, MctpRpcError } from "../drivers/MctpClient.js";
import { Session } from "../engine/Session.js";
import { MacroRunFollower, type JudgedMacroRun } from "../engine/BenchMacros.js";
import type { EventStream } from "../report/EventStream.js";
import { buildResultsReport, caseIdOf, toResultCase, writeResults } from "../report/ResultsReporter.js";
import type { MacroRunRecord, TestResult } from "../model/result.js";

export interface WatchOptions {
  /** The bench server's agent, e.g. `ws://127.0.0.1:25571/mctp`. */
  url: string;
  /** Its handshake token, when it has one. */
  token?: string;
  /** The name runs are filed under (`<macro>[<runId>]@<target>`). Default `bench`. */
  target?: string;
  events?: EventStream;
  /** Rewrite `<outDir>/results.json` after every run. */
  resultsPath?: string;
  /** Stop after this many runs ended. */
  runs?: number;
  /** Stop watching. */
  signal?: AbortSignal;
  /** How long to wait before trying the server again. Default 2 s. */
  retryMs?: number;
  log?: (line: string) => void;
}

/** What a watched run becomes in the report: one case, its macro as step 0, its macro steps under it. */
export function watchedResult(run: JudgedMacroRun, target: string): TestResult {
  const record: MacroRunRecord = {
    runId: run.runId,
    macro: run.macro,
    title: run.title,
    who: run.who,
    end: run.end,
    verdict: run.verdict,
    reason: run.reason,
    checks: run.checks,
    hintDisagreements: run.hintDisagreements,
    steps: run.steps.map((step) => ({
      label: `0.${step.seq}:${step.kind}`,
      seq: step.seq,
      depth: step.depth,
      kind: step.kind,
      text: step.text,
      where: step.where,
      status: step.status ?? "skip",
      ...(step.agentStatus ? { agentStatus: step.agentStatus } : {}),
      ...(step.detail ? { detail: step.detail } : {}),
      ...(step.expected ? { expected: step.expected } : {}),
      ...(step.actual ? { actual: step.actual } : {}),
      ...(step.check
        ? { who: step.check.who, told: step.check.told, windowMs: step.check.windowMs, closedBy: step.check.closedBy, hint: step.check.hint }
        : {}),
      durationMs: (step.endedAt ?? Date.now()) - step.startedAt,
      startedAt: new Date(step.startedAt).toISOString(),
      ...(step.endedAt ? { finishedAt: new Date(step.endedAt).toISOString() } : {}),
    })),
  };
  const outcome = run.verdict === "pass" ? "passed" : run.verdict === "skip" ? "skipped" : "failed";
  const checks = run.steps.filter((s) => s.expected && s.actual);
  const firstRed = run.steps.find((s) => s.verdict === "fail");
  return {
    name: `${run.macro}[${run.runId}]`,
    target,
    outcome,
    durationMs: run.ms,
    origin: "bench",
    config: { macro: run.macro, title: run.title, who: run.who, ...(run.startedBy ? { startedBy: run.startedBy } : {}), runId: run.runId },
    steps: [
      {
        index: 0,
        verb: "macro",
        outcome,
        status: run.verdict,
        durationMs: run.ms,
        macro: record,
        detail: `${run.title} (as ${run.who}): ${run.reason}`,
        ...(firstRed?.expected ? { expected: firstRed.expected, ...(firstRed.actual ? { actual: firstRed.actual } : {}) } : {}),
        ...(outcome === "failed" ? { error: { message: run.reason } } : {}),
        ...(run.verdict === "skip"
          ? { skip: { category: "manual" as const, reason: "NOT_JUDGED", unmet: [], message: run.reason } }
          : {}),
      },
    ],
    ...(checks.length
      ? { checks: { expected: checks.map((s) => s.expected!).join(" AND "), actual: checks.map((s) => s.actual!).join(" ; ") } }
      : {}),
    ...(outcome === "failed"
      ? { failure: { message: run.reason, type: run.verdict === "error" ? "Error" : "MACRO_CHECK_FAILED" } }
      : {}),
    ...(run.verdict === "skip" ? { skip: { category: "manual" as const, reason: "NOT_JUDGED", unmet: [], message: run.reason } } : {}),
  };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** Watch until stopped (or `runs` ended). Resolves with every judged run. */
export async function watchBench(options: WatchOptions): Promise<TestResult[]> {
  const target = options.target ?? "bench";
  const log = options.log ?? (() => {});
  const events = options.events;
  const results: TestResult[] = [];
  const enough = () => options.runs !== undefined && results.length >= options.runs;
  let wake: () => void = () => {};
  events?.runStart([], { declared: 0, coverageModel: "flat", target });

  const record = (run: JudgedMacroRun, caseId: string) => {
    const result = watchedResult(run, target);
    events?.stepEnd(caseId, "0:macro", run.verdict, run.ms, {
      detail: `${run.title} (as ${run.who}): ${run.reason}`,
      ...(result.steps[0]!.expected ? { expected: result.steps[0]!.expected, actual: result.steps[0]!.actual } : {}),
    });
    events?.caseEnd(toResultCase(result));
    results.push(result);
    if (options.resultsPath) writeResults(options.resultsPath, results, target);
    const mark = run.verdict === "pass" ? "✓" : run.verdict === "skip" ? "○" : "✗";
    log(`${mark} ${run.title} (as ${run.who}${run.startedBy === "command" ? ", typed" : ""}): ${run.reason}`);
    if (enough()) wake();
  };

  while (!options.signal?.aborted && !enough()) {
    const client = new MctpClient();
    try {
      await client.connect(options.url, 5000);
    } catch {
      log(`waiting for the bench server at ${options.url}…`);
      await sleep(options.retryMs ?? 2000, options.signal);
      continue;
    }
    const session = new Session(client);
    try {
      await session.create({
        protocolVersion: PROTOCOL_VERSION,
        requiredCapabilities: ["benchMacros"],
        ...(options.token ? { auth: { token: options.token } } : {}),
      });
    } catch (err) {
      await client.close().catch(() => {});
      if (err instanceof MctpRpcError && err.code === -32002) {
        throw new Error(`the agent at ${options.url} doesn't run macros for a runner (no benchMacros): nothing to watch`);
      }
      throw new Error(`the agent at ${options.url} refused the session: ${err instanceof Error ? err.message : String(err)}`);
    }
    log(`watching macro runs on ${options.url}`);

    const live = new Map<string, { follower: MacroRunFollower; caseId: string }>();
    const ended = new Promise<void>((resolve) => {
      wake = resolve;
      session.onClose(() => resolve());
      options.signal?.addEventListener("abort", () => resolve());
    });
    const off = session.onNotification((method, params) => {
      if (!method.startsWith("event.macro")) return;
      const runId = (params["data"] as { runId?: string } | undefined)?.runId;
      if (!runId) return;
      let entry = live.get(runId);
      if (!entry) {
        if (method !== "event.macroStart") return; // began before the watch: its first steps were never seen
        const data = params["data"] as { macro: string };
        const caseId = caseIdOf(`${data.macro}[${runId}]`, target);
        const follower = new MacroRunFollower(runId, {
          onStart: (run) => {
            events?.caseStart(
              caseId,
              { target, macro: run.macro, title: run.title, who: run.who, startedBy: run.startedBy, runId },
              { origin: "bench" },
            );
            events?.stepStart(caseId, "0:macro", { kind: "macro", text: run.title });
          },
          onStepStart: (step) =>
            events?.stepStart(caseId, `0.${step.seq}:${step.kind}`, {
              parent: "0:macro",
              depth: step.depth,
              kind: step.kind,
              text: step.text,
              where: step.where,
            }),
          onStepEnd: (step) =>
            events?.stepEnd(caseId, `0.${step.seq}:${step.kind}`, step.status ?? "skip", (step.endedAt ?? Date.now()) - step.startedAt, {
              parent: "0:macro",
              ...(step.detail ? { detail: step.detail } : {}),
              ...(step.agentStatus ? { agentStatus: step.agentStatus } : {}),
              ...(step.check
                ? {
                    expected: step.expected,
                    actual: step.actual,
                    who: step.check.who,
                    told: step.check.told,
                    windowMs: step.check.windowMs,
                    closedBy: step.check.closedBy,
                    hint: step.check.hint,
                  }
                : {}),
            }),
        });
        entry = { follower, caseId };
        live.set(runId, entry);
      }
      entry.follower.accept(method, params);
      if (method === "event.macroEnd") {
        live.delete(runId);
        record(entry.follower.finish(), entry.caseId);
      }
    });
    await ended;
    off();
    // A run cut off by the drop (or by stopping the watch) never got its end.
    for (const entry of live.values()) {
      entry.follower.lost(options.signal?.aborted ? "the watch stopped before the run ended" : "the bench server's connection closed before the run ended");
      record(entry.follower.finish(), entry.caseId);
    }
    live.clear();
    await client.close().catch(() => {});
    if (!options.signal?.aborted && !enough()) {
      log("the bench server went away; trying again…");
      await sleep(options.retryMs ?? 2000, options.signal);
    }
  }
  const report = buildResultsReport(results, target);
  events?.runEnd(report);
  return results;
}
