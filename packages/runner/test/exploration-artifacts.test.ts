import { expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freezeExplorationArtifacts } from "../src/explore/Artifacts.js";
import type { TargetMeta } from "../src/engine/Runner.js";
import type { MatrixTarget } from "../src/model/Target.js";

it("pins independent server/client artifact copies across source rebuilds", async () => {
  const root = mkdtempSync(join(tmpdir(), "mc-test-artifact-freeze-"));
  const source = join(root, "mod.jar"), agent = join(root, "agent.jar");
  writeFileSync(source, "build one"); writeFileSync(agent, "agent one");
  const target: MatrixTarget = { id: "test", loader: "neoforge", mc: "1.21.1", mods: [{ path: source, as: "mod.jar" }], agents: ["server-neoforge"] };
  const meta: TargetMeta = { target: "test", launch: { mods: [source], clientAgentJar: agent } };
  const artifacts = await freezeExplorationArtifacts({ target, meta, agents: [{ name: "server-neoforge", jarPath: agent }], cacheDir: root, directory: join(root, "frozen") });
  writeFileSync(source, "build two"); writeFileSync(agent, "agent two");
  expect(readFileSync(target.mods![0]!.path!, "utf8")).toBe("build one");
  expect(meta.launch!.mods![0]).toBe(target.mods![0]!.path);
  expect(readFileSync(meta.launch!.clientAgentJar!, "utf8")).toBe("agent one");
  expect(target.agentSources!["server-neoforge"]!.path).toBe(meta.launch!.clientAgentJar);
  expect(readFileSync(source, "utf8")).toBe("build two");
  expect(artifacts).toHaveLength(2);
  expect(artifacts.map(a => a.source).sort()).toEqual([source, agent].sort());
});
