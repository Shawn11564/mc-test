/**
 * A dev session's clean state on disk: a copy of the server dir taken after the
 * install and before the first boot. Restoring it gives the next boot no world, no
 * player data and no plugin data from anything that ran before.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { HEAVY_DIRS, reliableRemove } from "../provision/workspace.js";

/** Never copied or removed: the shared/downloaded runtime, and the logs (evidence of what just ran). */
const KEPT = new Set<string>([...HEAVY_DIRS, "logs"]);

/**
 * Where a server dir's clean copy lives: beside it, with the same `-<port>-<pid>` ending, so
 * the startup sweep reclaims it with the server dir once the session's process is dead.
 */
export function baselineDirFor(instanceDir: string): string {
  return join(dirname(instanceDir), `baseline-${basename(instanceDir)}`);
}

function copyEntries(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    if (!KEPT.has(entry)) cpSync(join(from, entry), join(to, entry), { recursive: true });
  }
}

export function saveBaseline(instanceDir: string): void {
  copyEntries(instanceDir, baselineDirFor(instanceDir));
}

/** Put a stopped server's dir back to its clean copy. Throws when something could not be removed. */
export function restoreBaseline(instanceDir: string): void {
  const base = baselineDirFor(instanceDir);
  if (!existsSync(base)) throw new Error(`the session's clean copy is missing: ${base}`);
  for (const entry of readdirSync(instanceDir)) {
    if (KEPT.has(entry)) continue;
    if (!reliableRemove(join(instanceDir, entry))) throw new Error(`could not remove ${join(instanceDir, entry)} for a clean reset`);
  }
  copyEntries(base, instanceDir);
}

/** Per-player folders of a world: the classic layout, and the one that nests them under `players/`. */
const PLAYER_DIRS = ["playerdata", "stats", "advancements", "players/data", "players/stats", "players/advancements"];

/** Forget every offline player, so the next join is a first join. False when the world has no known player folder. */
export function clearPlayerData(worldDir: string): boolean {
  let known = false;
  for (const dir of PLAYER_DIRS) {
    const path = join(worldDir, dir);
    if (!existsSync(path)) continue;
    known = true;
    for (const entry of readdirSync(path)) {
      if (!reliableRemove(join(path, entry))) throw new Error(`could not remove ${join(path, entry)}`);
    }
  }
  return known;
}

/** sha256 of a jar, or undefined when it isn't there. */
export function hashJar(path: string): string | undefined {
  if (!existsSync(path) || !statSync(path).isFile()) return undefined;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Folders of a server dir that never hold a world. */
const NOT_WORLDS = new Set<string>([...KEPT, "plugins", "mods", "config"]);

/** Does the saved chunk at this offset hold end crystals and nothing else? False when it can't be read. */
function onlyCrystals(region: Buffer, offset: number): boolean {
  try {
    const packed = region.subarray(offset + 5, offset + 4 + region.readUInt32BE(offset));
    const kind = region[offset + 4];
    if (kind !== 1 && kind !== 2 && kind !== 3) return false;
    const nbt = kind === 1 ? gunzipSync(packed) : kind === 2 ? inflateSync(packed) : packed;
    // Every entity (and every item in one) has a string tag named "id": 08, a name length of 2, "id".
    const ids = [...nbt.toString("latin1").matchAll(/\x08\x00\x02id\x00[\s\S]([a-z0-9_.-]+:[a-z0-9_./-]+)/g)];
    return ids.length > 0 && ids.every((match) => match[1] === "minecraft:end_crystal");
  } catch {
    return false;
  }
}

/**
 * The chunks that have entities saved on disk, in every world. The server only knows the
 * entities of loaded chunks; one left where no player is any more exists only here. Reads the
 * 1.17+ layout (`entities/r.*.mca`, a table of 1024 chunk locations first), where a chunk
 * without entities has no location. The End's own crystals are part of every new world, so a
 * chunk of the End that holds nothing else is left out.
 */
export function storedEntityChunks(instanceDir: string): string[] {
  const chunks: string[] = [];
  for (const top of readdirSync(instanceDir, { withFileTypes: true })) {
    if (!top.isDirectory() || NOT_WORLDS.has(top.name)) continue;
    for (const file of readdirSync(join(instanceDir, top.name), { recursive: true, encoding: "utf8" })) {
      if (!/(?:^|[\\/])entities[\\/]r\.-?\d+\.-?\d+\.mca$/.test(file)) continue;
      const path = `${top.name}/${file}`;
      const inTheEnd = /[\\/](?:DIM1|the_end)[\\/]entities[\\/]/.test(path);
      const region = readFileSync(join(instanceDir, path));
      for (let at = 0; at + 4 <= Math.min(region.length, 4096); at += 4) {
        const location = region.readUInt32BE(at);
        if (location === 0 || (inTheEnd && onlyCrystals(region, (location >>> 8) * 4096))) continue;
        chunks.push(`${path}#${at / 4}`);
      }
    }
  }
  return chunks;
}
