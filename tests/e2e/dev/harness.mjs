/**
 * Shared by the `run-dev-*.mjs` lanes: a private copy of the regions plugin (and client mod)
 * that a lane may edit and rebuild, a matrix that points at it, and the `mc-test dev` CLI.
 *
 * Prereqs (once per checkout):
 *   npm run build
 *   (cd agents && ./gradlew :core:publishToMavenLocal :server-bukkit:jar :hotswap:jar)
 *   (cd gradle-plugin && ./gradlew publishToMavenLocal)
 *   client lanes: (cd agents/client-<loader> && ./gradlew build)
 *   modded-server lanes: (cd agents/server-<loader> && ./gradlew build)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, join, resolve } from "node:path";

export const CLI = "packages/runner/dist/cli.js";
export const REGIONS = "examples/regions/regions.mctest.yml";
export const CLIENT_GUI = "examples/regions/regions.clientgui.mctest.yml";

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
export const portOpen = (port) =>
  new Promise((res) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), res(true)));
    socket.once("error", () => res(false));
  });
export async function until(what, condition, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) return false;
    await new Promise((res) => setTimeout(res, 100));
  }
  return true;
}
export const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const LOADERS = {
  paper: { mc: "1.20.4" },
  fabric: { mc: "1.21.1", loaderVersion: "0.19.3" },
  neoforge: { mc: "1.21.1", loaderVersion: "21.1.234" },
  forge: { mc: "1.20.1", loaderVersion: "47.3.39" },
};
const FABRIC_API = { modrinth: { project: "fabric-api", loader: "fabric", gameVersion: "1.21.1" }, as: "fabric-api.jar" };

/**
 * One lane: `name` is its session, its scratch dir and its label. A `client` lane renders that
 * loader's client. `modded` puts the fixture mod (dev/server-mod) on that loader's own server, and
 * on the client if there is one; otherwise the server is Paper with the regions plugin, or the
 * `combat` one. `hotSwap` is the target's `dev.hotSwap`.
 */
export function lane(name, { client = false, loader = client ? "fabric" : "paper", modded = false, combat = false, hotSwap, driver, mc = LOADERS[loader].mc } = {}) {
  const dir = join(".mc-test", "dev-e2e", name);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(dir, { recursive: true });
  const modPart = `mod-${loader}`;
  const parts = modded ? ["tests/e2e/dev/server-mod"] : ["plugin", "plugin-gradle", ...(client ? [modPart] : [])].map((p) => `examples/regions/${p}`);
  for (const part of parts) {
    cpSync(part, join(dir, basename(part)), {
      recursive: true,
      filter: (path) => !/[\\/](build|target|\.gradle|run|\.mc-test)$/.test(path),
    });
  }
  if (combat) {
    rmSync(join(dir, "plugin"), { recursive: true });
    cpSync("tests/e2e/dev/combat", join(dir, "plugin"), { recursive: true });
  }
  const pluginJar = `${dir}/plugin-gradle/build/libs/regions-plugin-gradle.jar`;
  const modJar = modded ? `${dir}/server-mod/out/devfixture.jar` : `${dir}/${modPart}/build/libs/openregions-${loader}.jar`;
  const gradle = (part, task) => `bash -c "cd ${dir.replaceAll("\\", "/")}/${part} && bash ./gradlew -q ${task}"`;
  const buildPlugin = gradle("plugin-gradle", "jar");
  const buildMod = gradle(modPart, "build");
  const build = modded ? `node tests/e2e/dev/server-mod/build.mjs ${dir}/server-mod ${modJar}`.replaceAll("\\", "/") : client ? `${buildPlugin} && ${buildMod}` : buildPlugin;
  const matrix = join(dir, "matrix.yml");
  const mods = [{ path: modJar, as: "sut.jar" }, ...(loader === "fabric" && modded ? [FABRIC_API] : [])];
  const probes = modded
    ? [{ query: "dev.notes" }]
    : combat
    ? ["handled", "eventDamage", "healthLost", "targetName"].map((name) => ({ query: `combat.${name}`, plugin: "DevCombat" }))
    : [{ query: "regions.count", plugin: "OpenRegions" }, { query: "regions.active", plugin: "OpenRegions" }];
  // JSON is YAML.
  writeFileSync(
    matrix,
    JSON.stringify({
      version: 1,
      provision: { eulaAccepted: true, bindHost: "127.0.0.1", portRange: [25900, 25999], cacheDir: "~/.mc-test/cache", workDir: ".mc-test/run" },
      targets: [
        {
          id: name,
          loader,
          mc,
          ...(LOADERS[loader].loaderVersion ? { loaderVersion: LOADERS[loader].loaderVersion } : {}),
          driver: driver ?? (client ? "inprocess" : modded ? "server" : "headless"),
          ops: ["Tester"],
          ...(modded ? {} : { server: { paper: { project: "paper", version: mc, build: "latest" } }, plugins: [{ path: pluginJar, as: "regions.jar" }] }),
          ...(modded || client ? { mods } : {}),
          ...(client ? { display: "xvfb", ...(modded ? { clientMods: mods } : {}) } : {}),
          agents: [...(client ? [`client-${loader}`] : []), modded ? `server-${loader}` : "server-bukkit"],
          dev: {
            build,
            probes,
            ...(modded || combat ? { reset: [{ fixture: modded ? "dev.clearNotes" : "combat.clear" }] } : {}),
            sources: modded ? [`${dir}/server-mod/src`] : [`${dir}/plugin/src`, `${dir}/${modPart}/src`],
            ...(hotSwap ? { hotSwap } : {}),
          },
        },
      ],
    }),
  );

  const failures = [];
  const started = Date.now();
  const dev = (...args) => {
    const t = Date.now();
    const r = spawnSync(process.execPath, [CLI, "dev", ...args, "--session", name], {
      encoding: "utf8",
      maxBuffer: 64 << 20,
      env: { ...process.env, MC_TEST_RENDERED_LOADERS: "forge,neoforge" },
    });
    return { exit: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, ms: Date.now() - t };
  };
  const self = {
    name,
    dir,
    pluginJar,
    modJar,
    dev,
    matrix,
    buildCommand: build,
    combatSource: (file) => `${dir}/plugin/src/main/${file.endsWith(".java") ? "java/com/example/combat" : "resources"}/${file}`,
    /** An ordinary run of the same check: its own boot, from nothing. */
    fresh: (file) => {
      const t = Date.now();
      const r = spawnSync(process.execPath, [CLI, "run", file, "--target", name, "--matrix", matrix, "--out", `${dir}/fresh-report`], { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, MC_TEST_RENDERED_LOADERS: "forge,neoforge" } });
      return { exit: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, ms: Date.now() - t };
    },
    pluginSource: `${dir}/plugin/src/main/java/com/example/openregions/OpenRegionsPlugin.java`,
    modSource: modded
      ? `${dir}/server-mod/src/devfixture/DevFixture.java`
      : `${dir}/${modPart}/src/${loader === "fabric" ? "client" : "main"}/java/com/example/openregions/client/RegionsListScreen.java`,
    build: () => {
      const r = spawnSync(build, { shell: true, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`fixture build failed:\n${r.stdout}${r.stderr}`);
    },
    start: (...args) => dev("start", "--target", name, "--matrix", matrix, ...args),
    test: (file, ...args) => dev("test", file, "--out", `${dir}/report`, ...args),
    status: () => JSON.parse(dev("status", "--json").out),
    /** Replace `from` with `to` in a source file; the edit must take. */
    edit: (file, from, to) => {
      const text = readFileSync(file, "utf8");
      if (!text.includes(from)) throw new Error(`${file} has no ${JSON.stringify(from)}`);
      writeFileSync(file, text.replaceAll(from, to));
    },
    /** A copy of a step file with some text replaced. */
    variant: (file, from, to) => {
      const out = resolve(dir, `edited-${file.split("/").pop()}`);
      writeFileSync(out, readFileSync(file, "utf8").replaceAll(from, to));
      return out;
    },
    check: (label, ok, detail = "") => {
      console.log(`${ok ? "✓ PASS" : "✗ FAIL"}  [${name}] ${label}`);
      if (!ok) {
        failures.push(label);
        console.log(String(detail).split("\n").slice(-40).map((l) => `        ${l}`).join("\n"));
      }
      return ok;
    },
    /** Expect an exit code and texts from one `dev` call. */
    expect: (label, r, exit, ...includes) => {
      const missing = includes.filter((text) => !r.out.includes(text));
      const skipped = /SKIPPED(?!.*\[fakePlayers\])/.test(r.out); // a skip exits 0 without checking; 1.20.4 has no fake players
      return self.check(`${label} (${(r.ms / 1000).toFixed(1)}s)`, r.exit === exit && !missing.length && !skipped, `${skipped ? "a check was SKIPPED; " : ""}exit ${r.exit}, expected ${exit}; missing ${JSON.stringify(missing)}\n${r.out}`);
    },
    finish: () => {
      if (existsSync(join(".mc-test", "dev", name, "session.json"))) dev("stop", "--force");
      console.log(`${failures.length ? "✗" : "✓"} [${name}] ${failures.length} failure(s) in ${((Date.now() - started) / 1000).toFixed(0)}s`);
      return failures.length;
    },
  };
  return self;
}

/** Run a lane's body; whatever happens, its session is stopped and a crash is a failure. */
export async function runLane(self, body) {
  try {
    self.build();
    await body(self);
  } catch (err) {
    self.check("the lane ran to its end", false, err.stack ?? err);
  }
  process.exitCode = self.finish() ? 1 : 0;
}
