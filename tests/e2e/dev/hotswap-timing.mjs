#!/usr/bin/env node
/**
 * Edit-to-result time of the same edit loaded three ways: fresh run, server restart, hot swap.
 *   node tests/e2e/dev/hotswap-timing.mjs [--rounds 5]
 * The fixture plugin's entity name is the edit. For a real project use ../measure-dev-session.mjs itself.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { lane } from "./harness.mjs";

const at = process.argv.indexOf("--rounds");
const s = lane("dev-hotswap-timing", { combat: true, hotSwap: true });
s.build();
if (!existsSync(".mc-test")) mkdirSync(".mc-test");
const r = spawnSync(
  process.execPath,
  [
    "tests/e2e/measure-dev-session.mjs", "--hot-swap",
    "--target", s.name, "--matrix", s.matrix, "--build", s.buildCommand,
    "--file", s.combatSource("Dummy.java"), "--text", "Dummy one", "--check", "tests/e2e/dev/combat.mctest.yml",
    "--rounds", at > 0 ? process.argv[at + 1] : "5",
  ],
  { stdio: "inherit" },
);
process.exitCode = r.status ?? 1;
