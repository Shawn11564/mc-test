/**
 * The orchestrator: select a driver by capability, open an MCTP session, run
 * the steps (with per-step honest skips and SelectorWaits), and produce a
 * `TestResult`. Driver selection flows through `DriverRegistry` +
 * `matchCapabilities` — there is no hard-coded "use headless" branch.
 */
import { type Capabilities } from "@mc-test/protocol";
import type { ModLoad } from "../model/result.js";
import { MctpRpcError } from "../drivers/MctpClient.js";
import {
  DriverRegistry,
  type DriverDescriptor,
  type DriverLaunchContext,
} from "../drivers/DriverRegistry.js";
import type { NormalizedTest } from "../model/Step.js";
import type { MacroRunRecord, MacroSubStep, Outcome, StepResult, TestResult, SkipInfo } from "../model/result.js";
import { SessionGroup, type ConnDef } from "./SessionGroup.js";
import { executeStep, macroRequestOf, StepFailure, StepSkip, VERB_CAPABILITY, type ExecContext } from "./StepExecutor.js";
import { describeMacroRequest, type JudgedMacroRun, type JudgedMacroStep, type MacroRunHooks } from "./BenchMacros.js";
import { advertisedKeys, requiredKeys, stepCapMatch } from "./CapabilityMatch.js";
import { tryCaptureOnFailure, type ScreenshotArtifact } from "../report/screenshots.js";
import { artifactDirFor, baselineDirFor } from "../report/Artifacts.js";
import { caseConfigOf, caseIdOf, toResultCase } from "../report/ResultsReporter.js";
import type { EventStream } from "../report/EventStream.js";
import type { InstalledArtifact, ServerControl } from "../provision/serverCommon.js";

/** A live, provisioned target (the server the bot will join). */
export interface ProvisionHandle {
  host: string;
  port: number;
  /** Where the server log lives (for failure artifacts). */
  logPath?: string;
  /**
   * Co-selected server-agent connections this provisioning brought up (M3): the
   * agent jar dropped into `plugins/` listening on a second MCTP port. Forwarded
   * to `runTest` so truth/fixture/player steps fan to the agent.
   */
  agents?: AgentConn[];
  /** Boot-log mod-load detection for a modded-server target (F5), surfaced on the result. */
  modLoad?: ModLoad;
  /**
   * Code coverage on this boot (spec/50 §4.3): the Runner calls `afterCase` at
   * every case boundary, so each case's hits land in their own `.exec`.
   */
  coverage?: { afterCase: (caseId: string) => Promise<void> };
  /** The server process and what was installed in it, for a dev session that outlives one run. */
  server?: { control: ServerControl; installed: InstalledArtifact[]; instanceDir: string };
  stop: () => Promise<void>;
  /**
   * Optional post-run cleanup of the instance working dir (F1 hardening). Called
   * after `stop()` with whether the test failed; the provider decides what to
   * keep (e.g. retain the dir on failure when `keepOnFailure`, delete on success
   * to bound disk growth). Absent → nothing is cleaned (mock-agent back-compat).
   */
  cleanup?: (failed: boolean) => Promise<void>;
}

/** Identity of the matrix cell, for reporting. */
export interface TargetMeta {
  target: string;
  loader?: string;
  mc?: string;
  /** Optional driver pin (target.driver). */
  driverPin?: string;
  /**
   * Launch context for drivers that spawn an external process (M4: the
   * in-process driver launches a rendered client). Threaded into
   * `descriptor.create(meta.launch)`; ignored by drivers that need no launch
   * (e.g. headless). Built by the CLI from the target row (`mc`/`loader`/
   * `mods`/`display`/client-agent jar).
   */
  launch?: DriverLaunchContext;
}

/**
 * A co-selected server-agent connection (M3). The runner opens this alongside
 * the driver and fans truth/fixture/player steps to it. Its `advertised` caps
 * join the union used for per-step skip decisions, so steps requiring
 * `worldTruth`/`pluginState`/`fixtures`/`fakePlayers` RUN when an agent is
 * connected and honestly SKIP when none is.
 */
export interface AgentConn {
  url: string;
  advertised: Capabilities;
  /** `agent.kind`, e.g. `"serverPlugin"` (informational; routing is by caps). */
  kind?: string;
  /** Handshake token, for an agent configured with one (`mc-test run --features --agent`). */
  token?: string;
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Options that change how a run is attended, not what it judges. */
export interface RunnerOptions {
  /**
   * `--at-bench`: a person is at the bench. A macro's `pause` step (a step only
   * a person can do) waits for them instead of stopping the run: resolve `true`
   * when they did it, `false` to stop. Absent → every run is unattended and a
   * pause ends the case as a skip that needs a person (spec/50 D6: never hang).
   */
  onMacroPause?: (pause: { caseId: string; step: JudgedMacroStep; where: string }) => Promise<boolean>;
  /**
   * `--video [fps]`: film every case a filmable driver runs (a rendered client on a
   * managed Xvfb, commandcenter spec/53). Frames, `frames.json` and
   * `frames.ffconcat` land in the case's artifacts under `video/`, and
   * `video/video.mp4` too when `ffmpeg` (a path, or a name on PATH) encodes it.
   * Recording never changes a verdict: a case that can't be filmed just has no video.
   */
  video?: { fps: number; ffmpeg?: string };
}

/** What `startCaseRecording` hands back: stop it after the case, and it adds the video to the evidence. */
interface CaseRecording {
  finish: (result: TestResult) => Promise<void>;
}

/** A person's verdict on a by-hand case (`--at-bench`). */
export type ByHandVerdict = { status: "pass" | "fail" | "skip"; note?: string };

/** How a sequence of cases on one boot is run (`runTargetCases`). */
export interface CaseRunOptions {
  /**
   * Decide, just before a case runs, that it must not — e.g. its feature's setup
   * failed earlier in this sequence. The case is reported skipped with this reason.
   */
  gate?: (test: NormalizedTest, done: TestResult[]) => SkipInfo | undefined;
  /**
   * A person at the bench (`--at-bench`), asked about each by-hand case in turn.
   * Absent → by-hand cases are skips that list what to do (spec/50 D6).
   */
  onByHand?: (byHand: { caseId: string; test: NormalizedTest; instruction: string }) => Promise<ByHandVerdict>;
}

/** A macro step as the report keeps it. */
function subStepOf(stepIndex: number, step: JudgedMacroStep): MacroSubStep {
  return {
    label: `${stepIndex}.${step.seq}:${step.kind}`,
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
      ? {
          who: step.check.who,
          told: step.check.told,
          windowMs: step.check.windowMs,
          closedBy: step.check.closedBy,
          hint: step.check.hint,
        }
      : {}),
    durationMs: (step.endedAt ?? Date.now()) - step.startedAt,
    startedAt: new Date(step.startedAt).toISOString(),
    ...(step.endedAt ? { finishedAt: new Date(step.endedAt).toISOString() } : {}),
  };
}

function macroRecordOf(stepIndex: number, run: JudgedMacroRun): MacroRunRecord {
  return {
    runId: run.runId,
    macro: run.macro,
    title: run.title,
    who: run.who,
    end: run.end,
    verdict: run.verdict,
    reason: run.reason,
    checks: run.checks,
    hintDisagreements: run.hintDisagreements,
    steps: run.steps.map((step) => subStepOf(stepIndex, step)),
  };
}

function renderSystemOut(steps: StepResult[]): string {
  return steps
    .map((s) => {
      if (s.outcome === "skipped" && s.skip) {
        return `[${s.index}] ${s.verb}: SKIPPED ${s.skip.reason} unmet=[${s.skip.unmet.join(",")}]`;
      }
      if (s.outcome === "failed") {
        return `[${s.index}] ${s.verb}: FAILED ${s.error?.reason ?? ""} ${s.error?.message ?? ""}`.trim();
      }
      return `[${s.index}] ${s.verb}: ok${s.detail ? ` — ${s.detail}` : ""}`;
    })
    .join("\n");
}

export class Runner {
  /**
   * `events` is the optional `--events` NDJSON stream (spec §6). The runner is
   * where case and step boundaries are actually known, so it emits them as they
   * happen; the CLI owns only `run-start`/`run-end`. Absent → no stream, and no
   * behavioral difference of any kind.
   */
  constructor(
    private readonly registry: DriverRegistry,
    private readonly events?: EventStream,
    private readonly options: RunnerOptions = {},
  ) {}

  /**
   * Start filming a case when `--video` asked for it and the driver can be filmed.
   * Undefined when either isn't so (the case runs exactly as without `--video`).
   */
  private async startCaseRecording(
    driver: Awaited<ReturnType<DriverDescriptor["create"]>>,
    artifactsDir: string | undefined,
  ): Promise<CaseRecording | undefined> {
    const video = this.options.video;
    const source = driver.framebuffer?.();
    if (!video || !source || !artifactsDir) return undefined;
    const { FrameRecorder, encodeRecording } = await import("@mc-test/driver-inprocess");
    const { join } = await import("node:path");
    const recorder = new FrameRecorder({ source, dir: join(artifactsDir, "video"), fps: video.fps });
    recorder.start();
    return {
      finish: async (result) => {
        const recording = recorder.stop();
        const encoded = video.ffmpeg ? await encodeRecording(recording, video.ffmpeg) : null;
        const evidence = encoded ?? join(recording.dir, "frames.json");
        result.artifacts = [...(result.artifacts ?? []), evidence];
        result.notes = [
          ...(result.notes ?? []),
          `video: ${recording.frames.length} frame(s) over ${((recording.stoppedAt - recording.startedAt) / 1000).toFixed(1)}s at ${recording.fps} fps` +
            (encoded ? ` → ${encoded}` : " (frames only: no ffmpeg here — encode frames.ffconcat elsewhere)") +
            (recording.misses ? `; ${recording.misses} unreadable sample(s)` : ""),
        ];
      },
    };
  }

  /**
   * The live hooks of one `macro` step: each macro step streams as it starts and
   * ends (`<i>.<seq>:<kind>` under `<i>:macro`), and a pause asks the person at
   * the bench when there is one.
   */
  private macroHooksFor(caseId: string, stepIndex: number, parent: string): MacroRunHooks {
    const label = (step: JudgedMacroStep) => `${stepIndex}.${step.seq}:${step.kind}`;
    const onMacroPause = this.options.onMacroPause;
    return {
      onStepStart: (step) => {
        this.events?.stepStart(caseId, label(step), {
          parent,
          depth: step.depth,
          kind: step.kind,
          text: step.text,
          where: step.where,
        });
      },
      onStepEnd: (step) => {
        const status = step.status ?? "skip";
        this.events?.stepEnd(caseId, label(step), status, (step.endedAt ?? Date.now()) - step.startedAt, {
          parent,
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
          ...(status === "skip" && step.detail ? { skipReason: step.detail } : {}),
        });
      },
      ...(onMacroPause ? { onPause: (step) => onMacroPause({ caseId, step, where: step.where }) } : {}),
    };
  }

  /**
   * A by-hand case: nothing runs on the server. With a person at the bench it is
   * their verdict (judged by a person, and said so in the report); without one it
   * is a skip that carries the instruction, so the run lists it as a to-do.
   */
  async runManual(test: NormalizedTest, meta: TargetMeta, options: CaseRunOptions = {}): Promise<TestResult> {
    const start = Date.now();
    const caseId = caseIdOf(test.name, meta.target, test.matrixCase?.id);
    const instruction = test.manual?.instruction ?? "";
    this.events?.caseStart(
      caseId,
      caseConfigOf(meta, test.matrixCase?.config),
      test.expectation
        ? {
            expectation: test.expectation.id,
            feature: test.expectation.feature,
            ...(test.expectation.section ? { section: test.expectation.section } : {}),
            how: test.expectation.how,
          }
        : {},
    );
    this.events?.stepStart(caseId, "0:hand", { kind: "hand", text: instruction });
    const verdict: ByHandVerdict = options.onByHand
      ? await options.onByHand({ caseId, test, instruction }).catch((): ByHandVerdict => ({ status: "skip", note: "nobody answered" }))
      : { status: "skip" };
    const ms = Date.now() - start;
    const asked = options.onByHand !== undefined && verdict.status !== "skip";
    const skip: SkipInfo | undefined =
      verdict.status === "skip"
        ? {
            category: "manual",
            reason: "BY_HAND",
            unmet: [],
            message: `by hand: ${instruction}${verdict.note ? ` (${verdict.note})` : ""}`,
          }
        : undefined;
    this.events?.stepEnd(caseId, "0:hand", verdict.status, ms, {
      ...(verdict.note ? { detail: verdict.note } : {}),
      ...(skip ? { skipReason: skip.message } : {}),
    });
    const result: TestResult = {
      name: test.name,
      target: meta.target,
      ...(meta.loader ? { loader: meta.loader } : {}),
      ...(meta.mc ? { mc: meta.mc } : {}),
      outcome: verdict.status === "pass" ? "passed" : verdict.status === "fail" ? "failed" : "skipped",
      durationMs: ms,
      steps: [
        {
          index: 0,
          verb: "hand",
          outcome: verdict.status === "pass" ? "passed" : verdict.status === "fail" ? "failed" : "skipped",
          durationMs: ms,
          detail: instruction,
          ...(skip ? { skip } : {}),
          ...(verdict.status === "fail" ? { error: { message: verdict.note ?? "a person at the bench said it failed" } } : {}),
        },
      ],
      ...(skip ? { skip } : {}),
      ...(verdict.status === "fail"
        ? { failure: { message: `by hand: ${verdict.note ?? "a person at the bench said it failed"}`, type: "BY_HAND_FAILED" } }
        : {}),
      ...(test.expectation ? { expectation: { ...test.expectation, ...(asked ? { judgedBy: "person" as const } : {}) } } : {}),
      ...(test.matrixCase
        ? {
            matrixCase: {
              id: test.matrixCase.id,
              config: test.matrixCase.config,
              coverage: test.matrixCase.coverage,
              environmentKey: test.matrixCase.environmentKey,
            },
          }
        : {}),
    };
    this.events?.caseEnd(toResultCase(result));
    return result;
  }

  /** A case a gate stopped before it ran: announced and closed, never silently dropped. */
  private gatedResult(test: NormalizedTest, meta: TargetMeta, skip: SkipInfo): TestResult {
    const result: TestResult = {
      name: test.name,
      target: meta.target,
      ...(meta.loader ? { loader: meta.loader } : {}),
      ...(meta.mc ? { mc: meta.mc } : {}),
      outcome: "skipped",
      durationMs: 0,
      steps: [],
      skip,
      ...(test.expectation ? { expectation: test.expectation } : {}),
    };
    const row = toResultCase(result);
    this.events?.ensureAnnounced(row);
    return result;
  }

  /** Choose a driver for a test, or explain the skip. */
  selectDriver(
    test: NormalizedTest,
    pin?: string,
  ): { descriptor?: DriverDescriptor; skip?: SkipInfo } {
    const { driver, unmet } = this.registry.select(test.requires, pin);
    if (driver) return { descriptor: driver };
    return {
      skip: {
        category: "capability",
        reason: "NO_COMPATIBLE_DRIVER",
        unmet,
        message: `no driver satisfies required capabilities {${unmet.join(", ")}}`,
      },
    };
  }

  /**
   * Run a test against an already-live MCTP endpoint + provisioned server.
   * This is the protocol-pure core (mock-agent E2E exercises exactly this).
   *
   * When `agents` are supplied, the runner opens a multi-connection
   * `SessionGroup` (driver + each agent) and fans truth/fixture/player steps to
   * the agent. Per-step skip decisions use the **union** of advertised caps, so
   * an `assertPluginState` step runs when an agent is co-connected and honestly
   * skips `unmet:["pluginState"]` when none is (M2 back-compat).
   */
  async runTest(
    test: NormalizedTest,
    descriptor: DriverDescriptor,
    endpointUrl: string,
    exec: ExecContext,
    meta: TargetMeta,
    agents: AgentConn[] = [],
  ): Promise<TestResult> {
    const start = Date.now();
    const caseId = caseIdOf(test.name, meta.target, test.matrixCase?.id);
    this.events?.caseStart(
      caseId,
      caseConfigOf({ ...meta, driver: descriptor.id }, test.matrixCase?.config),
      test.expectation
        ? {
            expectation: test.expectation.id,
            feature: test.expectation.feature,
            ...(test.expectation.section ? { section: test.expectation.section } : {}),
            how: test.expectation.how,
          }
        : {},
    );
    const steps: StepResult[] = [];
    const group = new SessionGroup();
    let outcome: Outcome = "passed";
    let failure: TestResult["failure"];
    let testSkip: SkipInfo | undefined;
    // The `expect:` oracle's readings (spec §4–§6): one entry per compiled
    // invariant step, carrying what it demanded and what the world answered.
    const invariantReads: Array<{ ref: string; expected: string; actual: string; exception?: string }> = [];
    const unevaluated: string[] = [];
    // Every judged macro check, for the case's expected/actual (like an invariant's branches).
    const macroChecks: Array<{ expected: string; actual: string }> = [];
    // Artifact paths produced during the run (step screenshots + on-failure
    // captures), surfaced on the result so the reporter/bundle pick them up.
    const testArtifacts: string[] = [];

    // A driver advertising the advisory `brittle` flag (the pixel/OCR last
    // resort) gets a loud report note so its result is never mistaken for a
    // reliable one. `brittle` is NOT a matchable capability — it affects only the
    // report (ROADMAP §6.3; PROTOCOL.md §6.1).
    const brittle = descriptor.advertised.brittle === true;
    const notes = brittle
      ? [
          `⚠ BRITTLE DRIVER: '${descriptor.id}' (${descriptor.kind}) was selected as the LAST-RESORT visual driver — ` +
            `selectors are resolved by OCR/template over raw pixels, so results may be unreliable. ` +
            `Prefer a structural driver (server/headless/inprocess) where one fits.`,
        ]
      : [];

    const required = requiredKeys(test.requires);
    const constraints = {
      ...(meta.mc ? { mcVersionRange: meta.mc } : {}),
      ...(meta.loader ? { loader: meta.loader } : {}),
    };
    const withConstraints = Object.keys(constraints).length ? { constraints } : {};

    // A co-selected agent is a COMPANION (role "agent"): it must never refuse the
    // session over capabilities. We require nothing and OFFER the assumed caps as
    // optional, then let the union reflect what the agent ACTUALLY grants (capability
    // discovery, not a runner-side assumption). So an agent that honestly advertises a
    // subset — e.g. the bukkit agent dropping `fakePlayers` when no Carpet backend is
    // present — still connects, its real caps (pluginState/fixtures/…) join the union,
    // and only the genuinely-absent caps' steps honestly skip. A transport failure
    // still drops the agent out entirely (its steps then skip), never a test fail.
    // When PROMOTED to the primary (the `server` driver, role "driver") it instead
    // carries the test's `required` so negotiation validates the agent grants them.
    const agentConn = (agent: AgentConn, role: "driver" | "agent"): ConnDef => ({
      url: agent.url,
      required: role === "driver" ? required : [],
      optional: advertisedKeys(agent.advertised).filter((k) => !(role === "driver" && required.includes(k))),
      advertised: agent.advertised,
      role,
      ...(role === "driver" ? withConstraints : {}),
      ...(agent.token ? { token: agent.token } : {}),
    });

    // The cost-1 `server` driver has no endpoint of its own: the FIRST co-selected
    // server agent becomes the PRIMARY (driver) connection so a server-truth-only test
    // (e.g. `mod.loaded`, no player join — the only way to assert on a Forge/NeoForge
    // server) runs; the rest stay companions. With no agent there is nothing to drive
    // → honest skip (never a crash, never a false green).
    const serverTruthOnly = descriptor.id === "server";
    let connDefs: ConnDef[] = [];
    if (serverTruthOnly) {
      if (agents.length === 0) {
        testSkip = {
          category: "environment",
          reason: "NO_SERVER_AGENT",
          unmet: required.length ? required : ["pluginState"],
          message:
            "driver 'server' requires a co-selected server agent " +
            "(agents: [server-bukkit|server-fabric|server-forge|server-neoforge]); none was provisioned",
        };
        outcome = "skipped";
      } else {
        const [head, ...rest] = agents;
        connDefs = [agentConn(head!, "driver"), ...rest.map((a) => agentConn(a, "agent"))];
      }
    } else {
      const driverConn: ConnDef = {
        url: endpointUrl,
        required,
        optional: advertisedKeys(descriptor.advertised).filter((k) => !required.includes(k)),
        advertised: descriptor.advertised,
        role: "driver",
        ...withConstraints,
      };
      connDefs = [driverConn, ...agents.map((a) => agentConn(a, "agent"))];
    }

    try {
      try {
        if (connDefs.length) await group.connect(connDefs);
      } catch (err) {
        if (err instanceof MctpRpcError && err.code === -32002) {
          testSkip = {
            category: "capability",
            reason: "NO_COMPATIBLE_DRIVER",
            unmet: err.unmet,
            message: `session.create refused: unmet {${err.unmet.join(", ")}}`,
          };
          outcome = "skipped";
        } else {
          throw err;
        }
      }

      if (!testSkip) {
        // The union of EVERY connected surface — driver + co-selected agents —
        // is what each step's capability is matched against (not just the driver).
        const union = group.unionAdvertised();
        for (const step of test.steps) {
          const sStart = Date.now();
          // `<index>:<verb>` — the same spelling `results.json` uses for
          // `failed_step`, and unique within a case (the stream's step key).
          const stepLabel = `${step.index}:${step.verb}`;
          const startedAt = new Date(sStart).toISOString();
          // A macro step names its macro as it starts, so a live view can say what's running before it ends.
          this.events?.stepStart(
            caseId,
            stepLabel,
            step.verb === "macro" ? { kind: "macro", text: describeMacroRequest(macroRequestOf(step.args)) } : {},
          );
          const match = stepCapMatch(step.requires ?? {}, VERB_CAPABILITY[step.verb], union);
          if (!match.ok) {
            const message = `step '${step.verb}' requires {${match.unmet.join(", ")}} not advertised by driver '${descriptor.id}' or any co-selected agent`;
            this.events?.stepEnd(caseId, stepLabel, "skip", Date.now() - sStart, { skipReason: message });
            steps.push({
              index: step.index,
              verb: step.verb,
              outcome: "skipped",
              durationMs: Date.now() - sStart,
              skip: { category: "capability", reason: "NO_COMPATIBLE_DRIVER", unmet: match.unmet, message },
            });
            // An UNEVALUATED invariant must never read as a pass: record the miss
            // so the case is reported skipped below (spec §4 honest skips).
            if (step.invariant) {
              invariantReads.push({ ...step.invariant, actual: `not evaluated — ${message}` });
              unevaluated.push(...match.unmet);
            }
            continue;
          }
          const stepArtifacts: ScreenshotArtifact[] = [];
          let macroRun: JudgedMacroRun | undefined;
          const stepExec: ExecContext = {
            ...exec,
            serverTruthOnly,
            onArtifact: (a) => stepArtifacts.push(a),
            ...(step.verb === "macro"
              ? {
                  macroHooks: this.macroHooksFor(caseId, step.index, stepLabel),
                  onMacroRun: (run: JudgedMacroRun) => {
                    macroRun = run;
                    // A setup macro (index < 0) is case mechanics: its checks aren't what the case proves.
                    if (step.index < 0) return;
                    for (const s of run.steps) {
                      if (s.expected && s.actual) macroChecks.push({ expected: s.expected, actual: s.actual });
                    }
                  },
                }
              : {}),
          };
          const macro = () => (macroRun ? { macro: macroRecordOf(step.index, macroRun) } : {});
          try {
            const detail = await executeStep((cap) => group.route(cap), step, stepExec);
            steps.push({
              index: step.index,
              verb: step.verb,
              outcome: "passed",
              durationMs: Date.now() - sStart,
              startedAt,
              ...macro(),
              detail,
              ...(stepArtifacts.length ? { artifacts: stepArtifacts.map((a) => a.path) } : {}),
              ...(stepArtifacts.find((a) => a.baseline)?.baseline
                ? { baselineDiff: stepArtifacts.find((a) => a.baseline)!.baseline }
                : {}),
            });
            this.events?.stepEnd(caseId, stepLabel, "pass", Date.now() - sStart, { detail });
            if (step.invariant) invariantReads.push({ ...step.invariant, actual: detail });
            for (const a of stepArtifacts) testArtifacts.push(a.path);
          } catch (err) {
            if (err instanceof StepSkip) {
              // Nothing honest can be said about this step here (a macro paused for a
              // person nobody is there for): the case is a skip, never a pass, and the
              // steps after it would run on a state nobody checked.
              steps.push({
                index: step.index,
                verb: step.verb,
                outcome: "skipped",
                durationMs: Date.now() - sStart,
                startedAt,
                ...macro(),
                skip: err.skip,
              });
              this.events?.stepEnd(caseId, stepLabel, "skip", Date.now() - sStart, { skipReason: err.message });
              outcome = "skipped";
              testSkip = err.skip;
              break;
            }
            const reason = err instanceof MctpRpcError ? err.reason : undefined;
            // AUTO-CAPTURE ON FAILURE (ROADMAP §5.4): if a `screenshot`-capable
            // surface is connected, best-effort grab the screen and attach it to the
            // failure bundle. Gated on the advertised `screenshot` cap so a
            // headless/no-render driver does NO wasted round-trip; still fully
            // defensive — `tryCaptureOnFailure` never throws — so a screenshot can
            // never turn a failing step into a crash. Skipped silently otherwise.
            const failArtifacts: string[] = stepArtifacts.map((a) => a.path);
            if (exec.artifactsDir && group.unionAdvertised().screenshot === true) {
              const onFail = await tryCaptureOnFailure(group.route("screenshot"), {
                artifactsDir: exec.artifactsDir,
                slot: `failure-step${step.index}-${step.verb}`,
              });
              if (onFail) failArtifacts.push(onFail.path);
            }
            // A classified failure says whether the step got a clean read (`fail`) or not
            // (`error`); otherwise a matrix-mechanics step (index < 0) is the error.
            const stepStatus =
              step.index < 0
                ? "error"
                : err instanceof StepFailure
                  ? err.failureType === "Error"
                    ? "error"
                    : "fail"
                  : "fail";
            steps.push({
              index: step.index,
              verb: step.verb,
              outcome: "failed",
              durationMs: Date.now() - sStart,
              startedAt,
              status: stepStatus,
              ...macro(),
              ...(err instanceof StepFailure && err.expected
                ? { expected: err.expected, ...(err.actual ? { actual: err.actual } : {}) }
                : {}),
              error: { message: errMessage(err), ...(reason ? { reason } : {}) },
              ...(failArtifacts.length ? { artifacts: failArtifacts } : {}),
            });
            // A broken invariant reports the ORACLE's expected/actual on the wire,
            // so a live view shows what was demanded, not just that something threw.
            this.events?.stepEnd(caseId, stepLabel, stepStatus, Date.now() - sStart, {
              detail: errMessage(err),
              ...(step.invariant ? { expected: step.invariant.expected, actual: errMessage(err) } : {}),
              ...(err instanceof StepFailure && err.expected
                ? { expected: err.expected, ...(err.actual ? { actual: err.actual } : {}) }
                : {}),
              ...(failArtifacts.length ? { evidence: failArtifacts } : {}),
            });
            if (step.invariant) invariantReads.push({ ...step.invariant, actual: errMessage(err) });
            for (const p of failArtifacts) testArtifacts.push(p);
            outcome = "failed";
            failure = {
              message: `step ${step.index} (${step.verb}) failed: ${errMessage(err)}`,
              // Matrix fixture reset/setup is runner mechanics rather than an
              // invariant assertion. Its failure is therefore a case `error`,
              // while authored assertion failures retain their MCTP reason and
              // report as `fail`. A broken `expect:` branch is the canonical
              // fail — the steps ran, the EXPECTATION is what gave way (spec §4).
              type: step.invariant
                ? "INVARIANT_FAILED"
                : step.index < 0
                  ? "Error"
                  : err instanceof StepFailure
                    ? err.failureType
                    : reason ?? "Error",
            };
            break;
          }
        }
      }
    } catch (err) {
      outcome = "failed";
      failure = { message: errMessage(err), type: "Error" };
    } finally {
      await group.closeAll("testTeardown");
    }

    // The invariant's verdict for this case: what the oracle demanded, what the
    // world answered, and which authored branch judged it (spec §6's per-case
    // `expected`/`actual`/`invariant_ref`).
    const invariant = invariantReads.length
      ? {
          ref: [...new Set(invariantReads.map((r) => r.ref))].join(" "),
          expected: invariantReads.map((r) => r.expected).join(" AND "),
          actual: invariantReads.map((r) => r.actual).join(" ; "),
          ...(invariantReads.find((r) => r.exception)
            ? { exception: invariantReads.find((r) => r.exception)!.exception! }
            : {}),
        }
      : undefined;
    // An invariant nothing could evaluate is a SKIP, not a pass: the actions ran,
    // but no oracle read the world, so there is nothing to call green (spec §4).
    if (unevaluated.length && outcome === "passed") {
      outcome = "skipped";
      testSkip = {
        category: "capability",
        reason: "INVARIANT_NOT_EVALUATED",
        unmet: [...new Set(unevaluated)],
        message:
          `the expect: invariant could not be evaluated here — {${[...new Set(unevaluated)].join(", ")}} ` +
          `is not advertised by driver '${descriptor.id}' or any co-selected agent`,
      };
    }

    // An exception-judged case is FLAGGED wherever a human reads the run, not
    // only in results.json: a per-case override that nobody notices is how a
    // circular oracle survives (spec §4–§5).
    if (invariant?.exception) {
      notes.push(`⚠ PER-CASE EXCEPTION: this case was judged by an except: override, not the shared invariant — ${invariant.exception}`);
    }

    const stepsOut = renderSystemOut(steps);
    const result: TestResult = {
      name: test.name,
      target: meta.target,
      ...(meta.loader ? { loader: meta.loader } : {}),
      ...(meta.mc ? { mc: meta.mc } : {}),
      driver: descriptor.id,
      outcome,
      durationMs: Date.now() - start,
      steps,
      ...(failure ? { failure } : {}),
      ...(testSkip ? { skip: testSkip } : {}),
      ...(invariant ? { invariant } : {}),
      ...(!invariant && macroChecks.length
        ? {
            checks: {
              expected: macroChecks.map((c) => c.expected).join(" AND "),
              actual: macroChecks.map((c) => c.actual).join(" ; "),
            },
          }
        : {}),
      ...(test.expectation ? { expectation: test.expectation } : {}),
      ...(brittle ? { brittle: true } : {}),
      ...(notes.length ? { notes } : {}),
      ...(testArtifacts.length ? { artifacts: testArtifacts } : {}),
      // Stamp the case identity HERE, where the concrete test is in hand, so the
      // event stream's `caseId` and the report's row can never disagree (callers
      // re-stamp the same values for the paths that never reach this method).
      ...(test.matrixCase
        ? {
            matrixCase: {
              id: test.matrixCase.id,
              config: test.matrixCase.config,
              coverage: test.matrixCase.coverage,
              environmentKey: test.matrixCase.environmentKey,
            },
          }
        : {}),
      systemOut: notes.length ? `${notes.join("\n")}\n${stepsOut}` : stepsOut,
    };
    this.events?.caseEnd(toResultCase(result));
    return result;
  }

  /**
   * Full path: select driver, provision the server, start the driver, run the
   * test, tear everything down. Provisioning is injected so the engine stays
   * decoupled from the Paper specifics (and testable without a boot).
   */
  async runTarget(
    test: NormalizedTest,
    meta: TargetMeta,
    provision: () => Promise<ProvisionHandle>,
    defaultUsername = "Tester",
    /**
     * Where reports/artifacts are written. When supplied, the `screenshot` verb
     * persists PNGs into `<outputDir>/artifacts/<target>/<name>/` and the
     * informational baseline diff reads/seeds `<outputDir>/baselines/<target>/`.
     * Absent (e.g. the M5 no-boot harness) → screenshots round-trip but aren't
     * persisted, and no baseline diff runs.
     */
    outputDir?: string,
  ): Promise<TestResult> {
    const selection = this.selectDriver(test, meta.driverPin);
    if (!selection.descriptor) {
      return {
        name: test.name,
        target: meta.target,
        ...(meta.loader ? { loader: meta.loader } : {}),
        ...(meta.mc ? { mc: meta.mc } : {}),
        outcome: "skipped",
        durationMs: 0,
        steps: [],
        skip: selection.skip,
        systemOut: selection.skip?.message,
      };
    }

    const descriptor = selection.descriptor;
    let provisioned: ProvisionHandle | undefined;
    let driver: Awaited<ReturnType<DriverDescriptor["create"]>> | undefined;
    // Assume failure until a result proves otherwise, so the cleanup hook retains
    // the instance dir on the error path too (keepOnFailure semantics).
    let failed = true;
    try {
      provisioned = await provision();
      driver = await descriptor.create(meta.launch);
      const exec: ExecContext = {
        host: provisioned.host,
        port: provisioned.port,
        defaultUsername,
        ...(outputDir ? { artifactsDir: artifactDirFor(outputDir, meta.target, test.name) } : {}),
        ...(outputDir ? { baselineDir: baselineDirFor(outputDir, meta.target) } : {}),
      };
      const recording = await this.startCaseRecording(driver, exec.artifactsDir);
      const result = await this.runTest(test, descriptor, driver.url, exec, meta, provisioned.agents ?? []);
      await recording?.finish(result);
      await provisioned.coverage?.afterCase(caseIdOf(test.name, meta.target, test.matrixCase?.id));
      failed = result.outcome === "failed";
      // Surface the boot-log mod-load detection (F5) on the result + as a human note.
      // Informational here (any hard `MOD_NOT_LOADED` gate fires in the provisioner);
      // the MCTP `mod.loaded` assertion in the test remains authoritative.
      if (provisioned.modLoad) {
        const ml = provisioned.modLoad;
        result.modLoad = ml;
        const note = ml.missing.length
          ? `⚠ boot-log: mod(s) NOT detected loaded: ${ml.missing.join(", ")} (loader ${ml.loader}; MCTP mod.loaded is authoritative)`
          : ml.seen.length
            ? `boot-log: mod(s) detected loaded: ${ml.seen.join(", ")} (loader ${ml.loader})`
            : ml.expected.length
              ? // FML (forge/neoforge) often logs mod discovery only to debug.log, not the captured
                // console — an honest "console didn't list it" rather than a misleading empty "detected".
                `boot-log: ${ml.loader} console did not list ${ml.expected.join(", ")} (FML logs to debug.log; MCTP mod.loaded is authoritative)`
              : `boot-log: ${ml.all.length} mod(s) parsed from ${ml.loader} startup`;
        result.notes = [...(result.notes ?? []), note];
      }
      // Add the server log to the failure bundle WITHOUT clobbering any screenshot
      // artifacts the run already recorded (explicit steps + on-failure capture).
      if (provisioned.logPath && result.outcome === "failed") {
        result.artifacts = [...(result.artifacts ?? []), provisioned.logPath];
      }
      return result;
    } catch (err) {
      const msg = errMessage(err);
      // A provisioner that cannot faithfully stand up this target (e.g. no plugin-capable
      // server for an old version) signals an honest SKIP, not a failure (F2).
      if (msg.startsWith("UNSUPPORTED_TARGET:")) {
        failed = false;
        return {
          name: test.name,
          target: meta.target,
          ...(meta.loader ? { loader: meta.loader } : {}),
          ...(meta.mc ? { mc: meta.mc } : {}),
          driver: descriptor.id,
          outcome: "skipped",
          durationMs: 0,
          steps: [],
          skip: { category: "environment", reason: "UNSUPPORTED_TARGET", unmet: [], message: msg },
          systemOut: msg,
        };
      }
      return {
        name: test.name,
        target: meta.target,
        ...(meta.loader ? { loader: meta.loader } : {}),
        ...(meta.mc ? { mc: meta.mc } : {}),
        driver: descriptor.id,
        outcome: "failed",
        durationMs: 0,
        steps: [],
        failure: { message: msg, type: "ProvisionError" },
        ...(provisioned?.logPath ? { artifacts: [provisioned.logPath] } : {}),
      };
    } finally {
      if (driver) await driver.stop().catch(() => {});
      if (provisioned) {
        await provisioned.stop().catch(() => {});
        // Free the per-instance work dir on success; the provider retains it on
        // failure (keepOnFailure) so logs/artifacts survive for triage.
        await provisioned.cleanup?.(failed).catch(() => {});
      }
    }
  }

  /**
   * Run concrete cases that share one provisioned environment. Matrix expansion
   * calls this for each environment-variant group: the server and driver boot
   * once, while every case still receives its own MCTP session and fixture-reset
   * preamble. This keeps case verdicts isolated without paying a boot per cell.
   */
  async runTargetCases(
    tests: NormalizedTest[],
    meta: TargetMeta,
    provision: () => Promise<ProvisionHandle>,
    defaultUsername = "Tester",
    outputDir?: string,
    options: CaseRunOptions = {},
  ): Promise<TestResult[]> {
    if (tests.length === 0) return [];
    // Nothing to boot for when every case is by hand.
    if (tests.every((test) => test.manual)) {
      const results: TestResult[] = [];
      for (const test of tests) results.push(await this.runManual(test, meta, options));
      return results;
    }
    const selections = tests.map((test) => this.selectDriver(test, meta.driverPin));
    const descriptor = selections[0]!.descriptor;
    if (!descriptor || selections.some((selection) => selection.descriptor?.id !== descriptor.id)) {
      return tests.map((test, i) => ({
        name: test.name,
        target: meta.target,
        ...(meta.loader ? { loader: meta.loader } : {}),
        ...(meta.mc ? { mc: meta.mc } : {}),
        outcome: "skipped" as const,
        durationMs: 0,
        steps: [],
        skip: selections[i]!.skip ?? {
          category: "configuration" as const,
          reason: "MATRIX_DRIVER_MISMATCH",
          unmet: [],
          message: "matrix cases in one environment group selected different drivers",
        },
        ...(test.matrixCase ? { matrixCase: {
          id: test.matrixCase.id,
          config: test.matrixCase.config,
          coverage: test.matrixCase.coverage,
          environmentKey: test.matrixCase.environmentKey,
        } } : {}),
      }));
    }

    let provisioned: ProvisionHandle | undefined;
    let driver: Awaited<ReturnType<DriverDescriptor["create"]>> | undefined;
    let failed = true;
    const results: TestResult[] = [];
    try {
      provisioned = await provision();
      driver = await descriptor.create(meta.launch);
      for (const test of tests) {
        const gated = options.gate?.(test, results);
        if (gated) {
          results.push(this.gatedResult(test, meta, gated));
          continue;
        }
        if (test.manual) {
          results.push(await this.runManual(test, meta, options));
          continue;
        }
        const caseName = test.matrixCase ? `${test.name}-${test.matrixCase.id}` : test.name;
        const exec: ExecContext = {
          host: provisioned.host,
          port: provisioned.port,
          defaultUsername,
          ...(outputDir ? { artifactsDir: artifactDirFor(outputDir, meta.target, caseName) } : {}),
          ...(outputDir ? { baselineDir: baselineDirFor(outputDir, meta.target) } : {}),
        };
        const recording = await this.startCaseRecording(driver, exec.artifactsDir);
        const result = await this.runTest(test, descriptor, driver.url, exec, meta, provisioned.agents ?? []);
        await recording?.finish(result);
        await provisioned.coverage?.afterCase(caseIdOf(test.name, meta.target, test.matrixCase?.id));
        if (test.matrixCase) {
          result.matrixCase = {
            id: test.matrixCase.id,
            config: test.matrixCase.config,
            coverage: test.matrixCase.coverage,
            environmentKey: test.matrixCase.environmentKey,
          };
        }
        if (provisioned.modLoad) result.modLoad = provisioned.modLoad;
        if (provisioned.logPath && result.outcome === "failed") {
          result.artifacts = [...(result.artifacts ?? []), provisioned.logPath];
        }
        results.push(result);
      }
      failed = results.some((result) => result.outcome === "failed");
      return results;
    } catch (err) {
      const msg = errMessage(err);
      const skipped = msg.startsWith("UNSUPPORTED_TARGET:");
      failed = !skipped;
      return tests.map((test) => ({
        name: test.name,
        target: meta.target,
        ...(meta.loader ? { loader: meta.loader } : {}),
        ...(meta.mc ? { mc: meta.mc } : {}),
        driver: descriptor.id,
        outcome: skipped ? "skipped" as const : "failed" as const,
        durationMs: 0,
        steps: [],
        ...(skipped
          ? { skip: { category: "environment" as const, reason: "UNSUPPORTED_TARGET", unmet: [], message: msg } }
          : { failure: { message: msg, type: "ProvisionError" } }),
        ...(provisioned?.logPath ? { artifacts: [provisioned.logPath] } : {}),
        ...(test.matrixCase ? { matrixCase: {
          id: test.matrixCase.id,
          config: test.matrixCase.config,
          coverage: test.matrixCase.coverage,
          environmentKey: test.matrixCase.environmentKey,
        } } : {}),
      }));
    } finally {
      if (driver) await driver.stop().catch(() => {});
      if (provisioned) {
        await provisioned.stop().catch(() => {});
        await provisioned.cleanup?.(failed).catch(() => {});
      }
    }
  }
}
