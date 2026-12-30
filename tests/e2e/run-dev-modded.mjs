#!/usr/bin/env node
/**
 * Dev sessions on a modded server: an edited mod is what runs after `apply`, a note one check leaves
 * never reaches the next, and a clean restart is clean. `--loader=fabric|neoforge|forge`.
 * With `--client` that loader's rendered client plays on it, with the same mod on both sides;
 * with `--bot` (Fabric only) the headless bot does.
 * Prereqs: tests/e2e/dev/harness.mjs.
 */
import { lane, runLane, sha256 } from "./dev/harness.mjs";

const CLEAN = "tests/e2e/dev/modded-clean.mctest.yml";
const LEAVES_NOTE = "tests/e2e/dev/modded-notes-left.mctest.yml";
const CLEAN_WORLD = "tests/e2e/dev/modded-clean-world.mctest.yml";

const loader = process.argv.find((a) => a.startsWith("--loader="))?.slice(9) ?? "fabric";
const client = process.argv.includes("--client");
const bot = process.argv.includes("--bot");

await runLane(lane(`dev-modded-${loader}${client ? "-client" : bot ? "-bot" : ""}`, { loader, client, modded: true, ...(bot ? { driver: "headless" } : {}) }), async (s) => {
  if (!s.expect("start", s.start(), 0)) return;
  const before = s.status();
  s.expect("a check passes on a clean boot", s.test(CLEAN), 0, "nothing has run since a clean boot");
  s.expect("a check leaves a note", s.test(LEAVES_NOTE), 0, "known state — in-place");
  s.expect("control: without a reset the note is seen", s.test(CLEAN, "--reset", "none"), 1, "UNVERIFIED");
  s.expect("the next check starts without it", s.test(CLEAN), 0, "known state — in-place");
  if (client || bot) {
    for (const what of ["item", "entity"]) {
      s.expect(`a check leaves a stale ${what}`, s.test(`tests/e2e/dev/leaves-${what}.mctest.yml`), 0);
      s.expect(`control: without a reset the stale ${what} is seen`, s.test(CLEAN_WORLD, "--reset", "none"), 1, "UNVERIFIED");
      s.expect(`the next check starts without the ${what}`, s.test(CLEAN_WORLD), 0, "known state — in-place");
    }
  }
  s.check("all on one server process", s.status().server.pid === before.server.pid);
  s.expect("a clean restart is verified", s.dev("reset", "--clean"), 0, "clean-restart", "verified");

  s.edit(s.modSource, 'BUILD = "one"', 'BUILD = "two"');
  s.expect(`an edit restarts the ${client ? "server and the client" : "server"}`, s.dev("apply"), 0, client ? "Restarted both:" : "Restarted server:");
  const after = s.status();
  s.check("every loaded copy is the built jar", after.artifacts.filter((a) => a.source.includes("devfixture")).every((a) => a.loaded === sha256(s.modJar)));
  s.expect("the check for the new build passes", s.test(s.variant(CLEAN, '"one"', '"two"')), 0);
  s.expect("the check for the old build fails", s.test(CLEAN), 1);
  if (client) {
    s.expect("the server can restart by itself", s.dev("restart", "--side", "server"), 0, "Restarted server:");
    const alone = s.status();
    s.check("the client process survived and rejoined", alone.client.pid === after.client.pid && alone.client.inWorld, JSON.stringify(alone.client));
    s.expect("a check passes on it", s.test(CLEAN_WORLD), 0);
  }
  s.edit(s.modSource, "package devfixture;", "package devfixture; broken");
  s.expect("a failed build is not verified", s.dev("apply"), 1, "NOT verified");
});
