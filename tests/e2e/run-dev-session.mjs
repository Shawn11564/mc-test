#!/usr/bin/env node
/**
 * Phase 1 of docs/PERSISTENT_DEV_PLAN.md on a real Paper server: two checks use one server
 * process, stopping leaves nothing behind, an idle session ends itself, and a session whose
 * process was killed is cleared up. Prereqs: tests/e2e/dev/harness.mjs.
 */
import { existsSync } from "node:fs";
import { alive, lane, portOpen, runLane, until } from "./dev/harness.mjs";

const FIXTURES = "tests/e2e/fixtures.mctest.yml"; // cleans up after itself

await runLane(lane("dev-session"), async (s) => {
  if (!s.expect("start", s.start(), 0, "Session 'dev-session'")) return;
  const first = s.status();
  s.expect("the first check needs no reset", s.test(FIXTURES), 0, "nothing has run since a clean boot");
  s.expect("the second check gets a checked state in place", s.test(FIXTURES), 0, "known state — in-place");
  const second = s.status();
  s.check("both ran on one server process", second.server.pid === first.server.pid && second.server.boots === 1, JSON.stringify(second.server));
  s.expect("a second session with the same name is refused", s.start(), 2, "already running");

  s.expect("stop", s.dev("stop"), 0, "Stopped");
  const ports = [first.server.port, ...first.agents.map((a) => Number(new URL(a.url).port))];
  const open = (await Promise.all(ports.map(portOpen))).some(Boolean);
  s.check("no process, port or directory is left", !alive(first.server.pid) && !alive(first.pid) && !open && !existsSync(first.server.instanceDir));

  s.expect("start with a short idle limit", s.start("--idle", "0.1"), 0);
  const idle = s.status();
  s.check("an idle session stops its server and itself", await until("idle", () => !alive(idle.server.pid) && !alive(idle.pid), 40_000));

  s.expect("start again", s.start(), 0);
  const killed = s.status();
  process.kill(killed.pid, "SIGKILL");
  await until("dead", () => !alive(killed.pid), 5000);
  s.expect("a killed session is reported", s.dev("status"), 2, "died without stopping");
  s.check("its leftover server is ended", await until("server", () => !alive(killed.server.pid), 10_000));
});
