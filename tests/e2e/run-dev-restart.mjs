#!/usr/bin/env node
/**
 * Phase 2 of docs/PERSISTENT_DEV_PLAN.md on a real server: an edit restarts only the side whose
 * jar changed, the result is checked on the new build, and a failed build is never reported as
 * verified. `--lane=server` (Paper, headless) or `--lane=client` (Fabric client on Paper).
 * Prereqs: tests/e2e/dev/harness.mjs.
 */
import { CLIENT_GUI, REGIONS, lane, runLane, sha256 } from "./dev/harness.mjs";

const OLD = "Region loaded: ";
const EDITED = "Region loaded (edited): ";
const client = process.argv.includes("--lane=client");
const loaded = (status, side) => status.artifacts.find((a) => a.side === side && a.kind === "sut").loaded;

await runLane(lane(client ? "dev-restart-client" : "dev-restart-server", { client }), async (s) => {
  const file = client ? CLIENT_GUI : REGIONS;
  const [source, jar, side] = client ? [s.modSource, s.modJar, "client"] : [s.pluginSource, s.pluginJar, "server"];
  if (!s.expect("start", s.start(), 0)) return;
  const before = s.status();
  s.expect("the check passes on the first build", s.test(file), 0);

  s.edit(source, OLD, EDITED);
  s.expect(`an edit restarts the ${side} only`, s.dev("apply"), 0, `Restarted ${side}:`);
  const after = s.status();
  s.check("the loaded jar is the built one", loaded(after, side) === sha256(jar) && loaded(after, side) !== loaded(before, side));
  s.check("the server keeps its port", after.server.port === before.server.port);
  s.check(`the server process is ${client ? "the same" : "a new one"}`, (after.server.pid === before.server.pid) === client);
  s.expect("the check for the new text passes", s.test(s.variant(file, OLD, EDITED)), 0);
  s.expect("the check for the old text fails", s.test(file), 1);

  if (client) {
    s.check("the client was a new process, back in the world", after.client.pid !== before.client.pid && after.client.inWorld, JSON.stringify(after.client));
    s.edit(s.pluginSource, OLD, EDITED);
    s.expect("a plugin edit restarts the server only", s.dev("apply"), 0, "Restarted server:");
    const third = s.status();
    s.check("the client process survived and rejoined", third.client.pid === after.client.pid && third.client.inWorld, JSON.stringify(third.client));
    s.expect("the check passes on the surviving client, without another restart", s.test(s.variant(file, OLD, EDITED)), 0, "known state — in-place");
    return;
  }
  s.expect("nothing changed, nothing restarts", s.dev("apply"), 0, "Nothing restarted");
  const kept = s.status();
  s.edit(source, "package com.example.openregions;", "package com.example.openregions; broken");
  s.expect("a failed build is not verified", s.dev("apply"), 1, "NOT verified");
  s.check("the old server is still up", s.status().server.pid === kept.server.pid);
  s.edit(source, "package com.example.openregions; broken", "package com.example.openregions;");
  s.edit(source, EDITED, "Region loaded (again): ");
  s.build();
  s.expect("a check refuses to run on a build that isn't loaded", s.test(file), 2, "another build");
});
