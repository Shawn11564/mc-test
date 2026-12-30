/**
 * How `mc-test run --features` turns a project's approved expectations into
 * cases (commandcenter spec/50 §4.2):
 *
 *   - macro and by-hand expectations run in the file's order on ONE boot of
 *     each target, so state flows forward the way the test guide's does — a
 *     check macro sees the world the expectations before it left;
 *   - a feature's `setup:` macros run once, as setup steps (negative indices,
 *     case mechanics) of its first macro case, and the file's `run.setup:` on
 *     the first case of the run; a setup that fails is an `error` there, and
 *     every later case it guards is skipped `SETUP_FAILED` instead of running
 *     on a world nobody prepared;
 *   - a by-hand expectation is a skip that lists what to do, or, with a person
 *     at the bench (`--at-bench`), their verdict;
 *   - an `.mctest` expectation is its own test file and runs in its own
 *     environment, after the sequence.
 *
 * One results.json case per expectation (per matrix case for a matrix test),
 * named by the expectation's id.
 */
import { isAbsolute, resolve } from "node:path";
import type { SetupStep } from "@mc-test/protocol";
import { loadSteps } from "../config/loadSteps.js";
import type { NormalizedStep, NormalizedTest } from "../model/Step.js";
import type { ExpectationRef, SkipInfo, TestResult } from "../model/result.js";
import type { LoadedFeatures, SelectedExpectation } from "./Features.js";

export interface FeatureRunPlan {
  /** Macro and by-hand expectations, in file order: one boot per target. */
  sequence: NormalizedTest[];
  /** `.mctest` expectations: each in its own environment, after the sequence. */
  mctest: Array<{ selected: SelectedExpectation; file: string; test: NormalizedTest }>;
  /** Per case name: how many of its setup steps are the run's (`-1…-run`), the rest being its feature's. */
  setup: Map<string, { run: number; feature: number }>;
}

function refOf(s: SelectedExpectation): ExpectationRef {
  return {
    id: s.expectation.id,
    feature: s.feature.id,
    ...(s.feature.section ? { section: s.feature.section } : {}),
    how: s.kind,
  };
}

function macroArgs(step: { macro: string; args?: string; as?: string; timeoutMs?: number }, as?: string) {
  const who = step.as ?? as;
  return {
    name: step.macro,
    ...(step.args ? { args: step.args } : {}),
    ...(who ? { as: who } : {}),
    ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}),
  };
}

export function planFeatureRun(loaded: LoadedFeatures, selected: SelectedExpectation[]): FeatureRunPlan {
  const as = loaded.file.run?.as;
  const sequence: NormalizedTest[] = [];
  const mctest: FeatureRunPlan["mctest"] = [];
  const setup = new Map<string, { run: number; feature: number }>();
  let runSetupPending = true;
  const featureSetupDone = new Set<string>();
  for (const s of selected) {
    const expectation = refOf(s);
    const how = s.expectation.how;
    if ("hand" in how) {
      sequence.push({
        name: s.expectation.id,
        requires: { benchMacros: true },
        steps: [],
        expectation,
        manual: { instruction: how.hand },
      });
      continue;
    }
    if ("mctest" in how) {
      const file = isAbsolute(how.mctest) ? how.mctest : resolve(loaded.root, how.mctest);
      mctest.push({ selected: s, file, test: { ...loadSteps(file), name: s.expectation.id, expectation } });
      continue;
    }
    const runSteps: SetupStep[] = runSetupPending ? (loaded.file.run?.setup ?? []) : [];
    runSetupPending = false;
    const featureSteps: SetupStep[] = featureSetupDone.has(s.feature.id) ? [] : (s.feature.setup ?? []);
    featureSetupDone.add(s.feature.id);
    // Setup runs as the console unless a step names an actor: it's usually what brings the actors in.
    const setupSteps: NormalizedStep[] = [...runSteps, ...featureSteps].map((step, i) => ({
      index: -(i + 1),
      verb: "macro",
      args: macroArgs(step),
      requires: { benchMacros: true },
    }));
    if (setupSteps.length) setup.set(s.expectation.id, { run: runSteps.length, feature: featureSteps.length });
    sequence.push({
      name: s.expectation.id,
      requires: { benchMacros: true },
      steps: [...setupSteps, { index: 0, verb: "macro", args: macroArgs(how, as), requires: { benchMacros: true } }],
      expectation,
    });
  }
  return { sequence, mctest, setup };
}

/**
 * The gate that keeps a failed setup from turning into a string of red checks:
 * after the run's setup failed, every later case is skipped; after a feature's
 * setup failed, that feature's later cases are.
 */
export function setupGate(plan: FeatureRunPlan): (test: NormalizedTest, done: TestResult[]) => SkipInfo | undefined {
  return (test, done) => {
    for (const r of done) {
      const failed = r.steps.find((step) => step.index < 0 && step.outcome === "failed");
      const info = plan.setup.get(r.name);
      if (!failed || !info) continue;
      const why = failed.error?.message ?? "it failed";
      if (-failed.index <= info.run) {
        return {
          category: "environment",
          reason: "SETUP_FAILED",
          unmet: [],
          message: `the run's setup failed in ${r.name} (step ${failed.index}): ${why}`,
        };
      }
      if (r.expectation?.feature && r.expectation.feature === test.expectation?.feature) {
        return {
          category: "environment",
          reason: "SETUP_FAILED",
          unmet: [],
          message: `${r.expectation.feature}'s setup failed in ${r.name} (step ${failed.index}): ${why}`,
        };
      }
    }
    return undefined;
  };
}
