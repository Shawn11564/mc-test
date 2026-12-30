/** Checks on a dev session: the ordinary `run` engine, on a server and client that are already up. */
import { DriverRegistry, defaultRegistry } from "../drivers/DriverRegistry.js";
import type { CaseRunOptions, Runner, TargetMeta } from "../engine/Runner.js";
import type { NormalizedTest } from "../model/Step.js";
import type { MatrixTarget } from "../model/Target.js";
import type { TestResult } from "../model/result.js";
import type { DevStatus, ResetOutcome } from "./DevSession.js";

/** What `run` needs to use a live session instead of booting one. */
export interface DevRun {
  target: MatrixTarget;
  registry: DriverRegistry;
  status: DevStatus;
  /** Bring the session to a known state; called before every independent check. */
  prepare: () => Promise<ResetOutcome>;
  /** Every result, as it comes in. */
  results: TestResult[];
}

/** The default drivers, with the in-process one replaced by the client that is already running. */
export function sessionRegistry(client: () => Promise<string | undefined>): DriverRegistry {
  const registry = new DriverRegistry();
  for (const driver of defaultRegistry().list()) {
    registry.register(
      driver.id !== "inprocess"
        ? driver
        : {
            ...driver,
            create: async () => {
              const url = await client();
              if (!url) throw new Error("the session's rendered client is not running");
              return { url, stop: async () => {} };
            },
          },
    );
  }
  return registry;
}

/**
 * Run one group of cases: a single check, or an ordered feature sequence that shares its
 * state on purpose. A case bound to its own environment can't run here and says so.
 */
export async function runOnDevSession(
  runner: Runner,
  dev: DevRun,
  tests: NormalizedTest[],
  outDir: string,
  options: CaseRunOptions,
): Promise<TestResult[]> {
  const { target, status } = dev;
  const meta: TargetMeta = {
    target: target.id,
    loader: target.loader,
    mc: target.mc,
    ...(target.driver && target.driver !== "auto" ? { driverPin: target.driver } : {}),
  };
  if (tests.some((test) => test.matrixCase?.environmentKey)) {
    const message = "this case chooses its own environment, so it needs its own boot; run it with mc-test run";
    const skipped = tests.map((test) => ({
      name: test.name,
      target: meta.target,
      loader: target.loader,
      mc: target.mc,
      outcome: "skipped" as const,
      durationMs: 0,
      steps: [],
      skip: { category: "environment" as const, reason: "NEEDS_OWN_BOOT", unmet: [], message },
      ...(test.matrixCase
        ? { matrixCase: { id: test.matrixCase.id, config: test.matrixCase.config, coverage: test.matrixCase.coverage, environmentKey: test.matrixCase.environmentKey } }
        : {}),
    }));
    dev.results.push(...skipped);
    return skipped;
  }
  let reset: ResetOutcome | undefined;
  const results = await runner.runTargetCases(
    tests,
    meta,
    async () => {
      // Inside `provision`, so a reset that fails is the case's failure and not a crash of the run.
      reset = await dev.prepare();
      return {
        host: status.server.host,
        port: status.server.port,
        agents: status.agents,
        ...(status.server.logPath ? { logPath: status.server.logPath } : {}),
        stop: async () => {},
      };
    },
    target.clientName ?? "Tester",
    outDir,
    options,
  );
  if (reset) {
    const state = `${reset.verified ? "known state" : "⚠ UNVERIFIED state"} — ${reset.action} (${(reset.ms / 1000).toFixed(1)}s): ${reset.reason}`;
    for (const result of results) result.notes = [...(result.notes ?? []), `dev session: ${state}`];
  }
  dev.results.push(...results);
  return results;
}
