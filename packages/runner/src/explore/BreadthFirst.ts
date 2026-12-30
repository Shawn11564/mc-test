import { createHash } from "node:crypto";
import { expandActions, type ExplorationAction, type ExplorationProfile } from "./Profile.js";
import type { CaseCoverage, TargetCoverageReport } from "../coverage/Coverage.js";

export interface ExplorationSnapshot {
  /** Only stable, relevant state goes here. Chat and window ids are evidence, not identity. */
  state: Record<string, unknown>;
  evidence: unknown;
  actions: ExplorationAction[];
  limitations: string[];
}
export interface ActionOutcome {
  status: "exercised" | "verified" | "failed" | "blocked" | "error";
  detail?: string;
  steps: Array<{ player: string; verb: string; args: unknown; detail?: string; evidence?: unknown; phase: "action" | "check" }>;
}
export interface ExplorationRuntime {
  observe(): Promise<ExplorationSnapshot>;
  perform(action: ExplorationAction): Promise<ActionOutcome>;
  /** Flush setup/replay separately before measuring the final action. */
  boundary(id: string): Promise<void>;
  close(): Promise<void>;
}
export interface ExplorationEdge {
  id: string; from: string; to?: string; depth: number;
  action: ExplorationAction; path: ExplorationAction[];
  status: ActionOutcome["status"] | "unexplored";
  detail?: string; steps: ActionOutcome["steps"];
  before?: unknown; after?: unknown;
  replayDivergence?: { expectedState: string; actualState: string; evidence: unknown; expectedEvidence?: unknown };
  coverage?: CaseCoverage; newLines?: number;
}
export interface ExplorationReport {
  version: 1; name: string; target: string; seed: string;
  profile: ExplorationProfile; startedAt: string; finishedAt?: string;
  environment?: { loader: string; mc: string; driver?: string; artifacts: Array<{ path: string; sha256: string; source?: string }>; serverProps?: Record<string, unknown> };
  stopReason: string; states: number; attempts: number; replayedActions: number;
  edges: ExplorationEdge[]; limitations: string[]; errors: string[];
  knownFeatures: Array<{ id: string; actions: number; exercised: number; verified: number; failed: number }>;
  codeCoverage?: { target: TargetCoverageReport; explorationLines: number; totalLines: number; percent: number | null; scope: "server" };
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex").slice(0, 24);
export const stateId = (s: ExplorationSnapshot) => hash(s.state);

export function applicable(action: ExplorationAction, state: Record<string, unknown>): boolean {
  return Object.entries(action.when ?? {}).every(([path, expected]) => {
    let value: unknown = state;
    for (const key of path.split(".")) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return false;
      value = (value as Record<string, unknown>)[key];
    }
    return canonical(value) === canonical(expected);
  });
}

export function updateFeatureSummary(report: ExplorationReport): void {
  const known = expandActions(report.profile);
  report.knownFeatures = [...new Set(known.map((a) => a.feature))].map((id) => {
    const actions = known.filter((a) => a.feature === id);
    const results = report.edges.filter((e) => e.action.feature === id && e.status !== "unexplored");
    const count = (predicate: (e: ExplorationEdge) => boolean) => actions.filter((a) => results.some((e) => e.action.id === a.id && predicate(e))).length;
    return { id, actions: actions.length,
      exercised: count((e) => ["exercised", "verified", "failed"].includes(e.status)),
      verified: count((e) => e.status === "verified"), failed: count((e) => e.status === "failed") };
  });
}

/** FIFO over (state, action) transitions. Every branch owns a new disposable runtime. */
export async function exploreBreadthFirst(profile: ExplorationProfile, options: {
  target: string;
  open: () => Promise<ExplorationRuntime>;
  progress?: (report: ExplorationReport) => void;
  signal?: AbortSignal;
}): Promise<ExplorationReport> {
  const started = Date.now();
  const budget = { depth: 4, actions: 100, states: 100, durationMs: 600_000, ...profile.budget };
  const report: ExplorationReport = {
    version: 1, name: profile.name, target: options.target, seed: profile.seed ?? "0", profile,
    startedAt: new Date(started).toISOString(), stopReason: "running", states: 0, attempts: 0, replayedActions: 0,
    edges: [], limitations: [...profile.assistance ?? []], errors: [], knownFeatures: [],
  };
  type Hop = { action: ExplorationAction; state: string };
  type Job = { edge: ExplorationEdge; ancestors: Hop[] };
  const queue: Job[] = [];
  const visited = new Set<string>();
  const transitions = new Set<string>();
  const known = expandActions(profile);
  const notify = () => { updateFeatureSummary(report); options.progress?.(report); };
  const limit = () => options.signal?.aborted ? "cancelled" : Date.now() - started >= budget.durationMs ? "time budget" : report.attempts >= budget.actions ? "action budget" : undefined;

  const discover = (snapshot: ExplorationSnapshot, ancestors: Hop[]) => {
    for (const l of snapshot.limitations) if (!report.limitations.includes(l)) report.limitations.push(l);
    const from = stateId(snapshot);
    if (visited.has(from)) return;
    visited.add(from);
    report.states = visited.size;
    const candidates = [...known, ...snapshot.actions].filter((a) => applicable(a, snapshot.state));
    const unique = [...new Map(candidates.map((a) => [a.id, a])).values()];
    unique.sort((a, b) => hash([report.seed, a.id]).localeCompare(hash([report.seed, b.id])));
    for (const action of unique) {
      const id = `edge-${hash([from, action.id])}`;
      if (transitions.has(id)) continue;
      if (transitions.size >= 100000) {
        if (!report.limitations.includes("Transition frontier capped at 100000 entries")) report.limitations.push("Transition frontier capped at 100000 entries");
        break;
      }
      transitions.add(id);
      const edge: ExplorationEdge = {
        id, from, depth: ancestors.length + 1, action,
        path: [...ancestors.map((h) => h.action), action], status: "unexplored", steps: [], before: snapshot.evidence,
      };
      report.edges.push(edge);
      if (edge.depth > budget.depth) edge.detail = "depth budget";
      else if (visited.size > budget.states) edge.detail = "state budget";
      else queue.push({ edge, ancestors });
    }
  };

  try {
    const runtime = await options.open();
    try { discover(await runtime.observe(), []); }
    finally { await runtime.close(); }
    notify();
    let cursor = 0;
    while (cursor < queue.length) {
      const reason = limit();
      if (reason) { report.stopReason = reason; break; }
      const { edge, ancestors } = queue[cursor++]!;
      report.attempts++;
      let runtime: ExplorationRuntime | undefined;
      try {
        runtime = await options.open();
        // A failed/reordered replay is not permission to test the wrong world.
        for (const hop of ancestors) {
          const replay = await runtime.perform(hop.action);
          report.replayedActions++;
          if (!["verified", "exercised"].includes(replay.status)) throw new Error(`Replay ${hop.action.id}: ${replay.status} ${replay.detail ?? ""}`);
          const replayed = await runtime.observe();
          if (stateId(replayed) !== hop.state) {
            edge.replayDivergence = { expectedState: hop.state, actualState: stateId(replayed), evidence: replayed.evidence };
            throw new Error(`Replay diverged after ${hop.action.id}`);
          }
        }
        const before = await runtime.observe();
        if (stateId(before) !== edge.from) {
          edge.replayDivergence = { expectedState: edge.from, actualState: stateId(before), evidence: before.evidence, expectedEvidence: edge.before };
          throw new Error("Replay diverged from the recorded parent state");
        }
        edge.before = before.evidence;
        await runtime.boundary(`${edge.id}.setup`);
        const outcome = await runtime.perform(edge.action);
        Object.assign(edge, outcome);
        await runtime.boundary(edge.id);
        const after = await runtime.observe();
        edge.after = after.evidence;
        edge.to = stateId(after);
        if (["verified", "exercised"].includes(edge.status)) discover(after, [...ancestors, { action: edge.action, state: edge.to }]);
      } catch (error) {
        edge.status = "blocked";
        edge.detail = error instanceof Error ? error.message : String(error);
      } finally {
        if (runtime) {
          try { await runtime.close(); }
          catch (e) { report.errors.push(`Teardown: ${String(e)}`); }
        }
      }
      notify();
    }
    if (report.stopReason === "running") report.stopReason = report.edges.some((e) => e.status === "unexplored") ? "depth/state budget" : "frontier exhausted";
    for (const e of report.edges) if (e.status === "unexplored" && !e.detail) e.detail = report.stopReason;
    // Profiles define the known denominator, even when their prerequisites were never reached.
    const seen = new Set(report.edges.map((e) => e.action.id));
    for (const action of known) if (!seen.has(action.id)) report.edges.push({
      id: `unreached-${hash(action.id)}`, from: "unreached", depth: 0, action, path: [],
      status: "unexplored", detail: "prerequisites were not reached", steps: [],
    });
  } catch (error) {
    report.stopReason = "environment error";
    report.errors.push(error instanceof Error ? error.message : String(error));
  }
  report.finishedAt = new Date().toISOString();
  notify();
  return report;
}

/** Code hits from player transitions only; startup, setup and replay stay separate. */
export function attachExplorationCoverage(report: ExplorationReport, coverage: { target: TargetCoverageReport; cases: Map<string, CaseCoverage> }): void {
  const seen = new Set<string>();
  for (const edge of report.edges) {
    edge.coverage = coverage.cases.get(edge.id);
    if (!edge.coverage) continue;
    let fresh = 0;
    for (const [file, lines] of Object.entries(edge.coverage.lines)) for (const line of lines) {
      const key = `${file}:${line}`;
      if (!seen.has(key)) { seen.add(key); fresh++; }
    }
    edge.newLines = fresh;
  }
  const total = coverage.target.lines.total;
  const valid = coverage.target.mismatches.length === 0;
  report.codeCoverage = { target: coverage.target, explorationLines: seen.size, totalLines: total, percent: valid && total ? seen.size * 100 / total : null, scope: "server" };
  if (!valid) report.limitations.push("Code coverage is invalid: execution data does not match the reported bytecode.");
}
