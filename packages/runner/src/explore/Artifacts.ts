import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { MatrixTarget } from "../model/Target.js";
import type { TargetMeta } from "../engine/Runner.js";
import { resolveArtifact, type ArtifactSource } from "../provision/sources.js";

export interface FrozenArtifact { path: string; sha256: string; source: string }

/** Snapshot the bytes once, so every fresh branch tests the same build even during local development. */
export async function freezeExplorationArtifacts(options: {
  target: MatrixTarget; meta: TargetMeta; agents: Array<{ name: string; jarPath: string }>;
  cacheDir: string; directory: string;
}): Promise<FrozenArtifact[]> {
  const bySource = new Map<string, FrozenArtifact>();
  const freeze = (file: string): FrozenArtifact => {
    const source = resolve(file);
    const existing = bySource.get(source);
    if (existing) return existing;
    const bytes = readFileSync(source);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const folder = resolve(options.directory, sha256);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, basename(source));
    if (existsSync(path)) {
      if (createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256) throw new Error(`Corrupt exploration artifact snapshot: ${path}`);
    } else writeFileSync(path, bytes, { flag: "wx" });
    const snapshot = { path, sha256, source };
    bySource.set(source, snapshot);
    return snapshot;
  };
  const pinSource = async (source: ArtifactSource) => {
    const snapshot = freeze(await resolveArtifact(source, options.cacheDir));
    if (source.sha256 && source.sha256.toLowerCase() !== snapshot.sha256) throw new Error(`Artifact changed while snapshotting: ${snapshot.source}`);
    source.path = snapshot.path; source.sha256 = snapshot.sha256;
    delete source.url; delete source.modrinth;
  };
  for (const field of ["plugins", "mods", "clientMods"] as const) for (const source of options.target[field] ?? []) await pinSource(source);
  for (const source of [options.target.server, options.target.loaderInstaller]) if (source && (source.path || source.url)) await pinSource(source);
  for (const agent of options.agents) if (existsSync(agent.jarPath)) {
    const snapshot = freeze(agent.jarPath);
    options.target.agentSources ??= {};
    options.target.agentSources[agent.name] = { path: snapshot.path, sha256: snapshot.sha256 };
  }
  if (options.meta.launch?.mods) options.meta.launch.mods = options.meta.launch.mods.map(path => freeze(path).path);
  if (options.meta.launch?.clientAgentJar) options.meta.launch.clientAgentJar = freeze(options.meta.launch.clientAgentJar).path;
  return [...bySource.values()];
}
