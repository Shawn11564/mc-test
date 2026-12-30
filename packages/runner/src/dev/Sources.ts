/**
 * Has the source changed since the build a session runs? Without this, an edit that was never
 * built would be "verified" by the previous build's result.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Never source: outputs, caches and dependencies. */
const SKIPPED = new Set(["node_modules", "build", "out", "dist", "target", "run", "bin"]);
/** Source sets that end up in a plugin's or mod's jar, unlike `src/test` or `src/gametest`. */
const SHIPPED = new Set(["main", "client", "server", "common"]);
const DEPTH = 6;

const folders = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED.has(entry.name))
    .map((entry) => entry.name);

/** `src/main` and the like under `root`, a few folders deep (a multi-module build has several). */
function defaultSources(root: string, depth = 0): string[] {
  return folders(root).flatMap((name) => {
    const path = join(root, name);
    if (name === "src") return folders(path).filter((set) => SHIPPED.has(set)).map((set) => join(path, set));
    return depth < DEPTH ? defaultSources(path, depth + 1) : [];
  });
}

/** The newest file the build reads that changed after `builtAt`, as a path from `root`. */
export function changedSince(builtAt: number, root: string, sources?: string[]): string | undefined {
  let newest: { path: string; at: number } | undefined;
  const look = (path: string): void => {
    const stat = statSync(path);
    if (stat.isDirectory()) for (const entry of readdirSync(path)) look(join(path, entry));
    else if (stat.mtimeMs > (newest?.at ?? builtAt)) newest = { path, at: stat.mtimeMs };
  };
  for (const path of sources ? sources.map((s) => resolve(root, s)) : defaultSources(root)) if (existsSync(path)) look(path);
  return newest && relative(root, newest.path);
}
