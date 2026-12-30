#!/usr/bin/env node
/**
 * Phase 3 of docs/PERSISTENT_DEV_PLAN.md on a real Paper server: a stale item, entity or region
 * from one check never reaches the next, and with resets off each one does (so the check that
 * looks for them can fail). `--mc=<version>`, default 1.20.4; 1.21.1 loads the End at another
 * moment and saves later, so run both. Prereqs: tests/e2e/dev/harness.mjs.
 */
import { REGIONS, lane, runLane } from "./dev/harness.mjs";

const CLEAN = "tests/e2e/dev/clean-world.mctest.yml";
const LEFTOVERS = [
  { what: "item", file: "tests/e2e/dev/leaves-item.mctest.yml", by: "in-place" },
  { what: "entity", file: "tests/e2e/dev/leaves-entity.mctest.yml", by: "in-place" },
  // Its chunk unloads some time after the player leaves; from then on only the saved world has it.
  // Reset at once (it may still be loaded) and once it is surely unloaded: gone either way.
  ...[0, 15_000].map((waitMs) => ({
    what: `far entity (after ${waitMs / 1000}s)`,
    file: "tests/e2e/dev/leaves-far-entity.mctest.yml",
    by: waitMs ? "clean-restart" : "",
    clean: "tests/e2e/dev/no-far-entity.mctest.yml",
    waitMs,
  })),
  { what: "region", file: REGIONS, by: "clean-restart" },
];

const mc = process.argv.find((a) => a.startsWith("--mc="))?.slice(5) ?? "1.20.4";

await runLane(lane(`dev-reset-${mc}`, { mc }), async (s) => {
  if (!s.expect("start", s.start(), 0)) return;
  for (const { what, file, by, clean = CLEAN, waitMs = 0 } of LEFTOVERS) {
    s.expect(`a check leaves a stale ${what}`, s.test(file), 0);
    s.expect(`control: without a reset the stale ${what} is seen`, s.test(clean, "--reset", "none"), 1, "UNVERIFIED");
    await new Promise((res) => setTimeout(res, waitMs));
    s.expect(`the next check starts without the ${what}`, s.test(clean), 0, `known state — ${by}`);
  }
  s.expect("a clean reset can be asked for", s.dev("reset", "--clean"), 0, "clean-restart", "verified");
  s.expect("and leaves a clean world", s.test(CLEAN), 0);
});
