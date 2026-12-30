#!/usr/bin/env node
/** Run the real sibling mod without editing its configuration or source. */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, copyFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { parse, stringify } from "yaml";
const root = resolve(process.env.MAPFACTIONS_ROOT ?? "../MapFactions");
const connected = process.argv.includes("--connected");
if (connected && process.platform === "linux") process.env.ALSOFT_DRIVERS = "null";
const dir = resolve(connected ? ".mc-test/mapfactions-connected-exploration" : ".mc-test/mapfactions-exploration");
mkdirSync(dir, { recursive: true });
const matrix = parse(readFileSync(join(root, "mc-test/mc-test.yml"), "utf8"));
matrix.provision.workDir = process.platform === "linux" ? join(tmpdir(), "mc-test-mapfactions-exploration", connected ? "connected" : "actors") : join(dir, "run");
// The Paper regression harness owns 25700..25899; do not race its deferred JVM bind.
matrix.provision.portRange = [26200, 26399];
matrix.provision.keepOnFailure = false;
for (const t of matrix.targets) {
  if (connected) { t.driver = "inprocess"; t.display = "xvfb"; t.agents = [...new Set([...(t.agents ?? []), "client-neoforge"])]; }
  for (const key of ["mods", "plugins", "clientMods"]) for (const s of t[key] ?? []) if (s.path) s.path = resolve(root, s.path);
  for (const s of Object.values(t.agentSources ?? {})) if (s.path) s.path = resolve(root, s.path);
  t.macros = [...(Array.isArray(t.macros) ? t.macros : [t.macros]).filter(Boolean).map((s) => resolve(root, s)), resolve("examples/factions/macros")];
}
const profile = parse(readFileSync(connected ? "examples/factions/mapfactions.connected.explore.yml" : "examples/factions/mapfactions.explore.yml", "utf8"));
if (process.argv.includes("--smoke")) {
  if (connected) profile.setup = [{ verb: "macro", args: { name: "exploration.connected.smoke" } }];
  profile.actions = profile.actions.filter((a) => (connected ? ["found", "uninvited", "invite", "joined"] : ["found", "joined", "land"]).includes(a.id));
  profile.discovery = { commands: false, menus: false };
  profile.budget = { depth: 3, actions: connected ? 4 : 5, states: 6, durationMs: 1800000, settleMs: 700 };
}
const matrixFile = join(dir, "matrix.yml"), profileFile = join(dir, "pilot.explore.yml");
writeFileSync(matrixFile, stringify(matrix)); writeFileSync(profileFile, stringify(profile));
const child = spawn(process.execPath, ["packages/runner/dist/cli.js", "crawl", profileFile, "--matrix", matrixFile, "--target", "playtest-1.21.1", "--out", join(dir, "report"), "--no-preflight"], { stdio: "inherit" });
child.on("error", (e) => { console.error(e); process.exitCode = 2; });
child.on("exit", (code) => {
  process.exitCode = code ?? 2;
  // Preserve installer diagnostics before WSL's temporary filesystem is discarded.
  if (existsSync(matrix.provision.workDir)) for (const entry of readdirSync(matrix.provision.workDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const env = join(matrix.provision.workDir, entry.name);
    if (existsSync(join(env, "logs", "installer.log"))) {
      mkdirSync(join(dir, "diagnostics"), { recursive: true });
      copyFileSync(join(env, "logs", "installer.log"), join(dir, "diagnostics", `${entry.name}-installer.log`));
    }
    for (const file of readdirSync(env).filter(name => /installer.*\.log$/.test(name))) {
      mkdirSync(join(dir, "diagnostics"), { recursive: true });
      copyFileSync(join(env, file), join(dir, "diagnostics", `${entry.name}-${file}`));
      if (code !== 0) console.error(readFileSync(join(env, file), "utf8").split("\n").slice(-25).join("\n"));
    }
  }
  if (code === 0 && process.argv.includes("--smoke")) {
    const report = JSON.parse(readFileSync(join(dir, "report/exploration.json"), "utf8"));
    const missing = (connected ? ["found", "uninvited", "invite", "joined"] : ["found", "joined", "land"]).filter((id) => !report.edges.some((e) => e.action.id === id && e.status === "verified"));
    if (missing.length) { console.error(`Pilot did not verify: ${missing.join(", ")}`); process.exitCode = 1; }
    else console.log(`PASS: MapFactions exploration verified with ${connected ? "two connected rendered clients" : "native actors"}.`);
  }
});
