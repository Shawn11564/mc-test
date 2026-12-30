/**
 * Shared by the `run-dev-*.mjs` lanes: a private copy of the regions plugin (and client mod)
 * that a lane may edit and rebuild, a matrix that points at it, and the `mc-test dev` CLI.
 *
 * Prereqs (once per checkout):
 *   npm run build
 *   (cd agents && ./gradlew :core:publishToMavenLocal :server-bukkit:jar)
 *   (cd gradle-plugin && ./gradlew publishToMavenLocal)
 *   client lane: (cd agents/client-fabric && ./gradlew build)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";

const CLI = "packages/runner/dist/cli.js";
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

/** One lane: `name` is its session, its scratch dir and its label. */
export function lane(name, { client = false, mc = client ? "1.21.1" : "1.20.4" } = {}) {
  const dir = join(".mc-test", "dev-e2e", name);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(dir, { recursive: true });
  for (const part of ["plugin", "plugin-gradle", ...(client ? ["mod-fabric"] : [])]) {
    cpSync(join("examples/regions", part), join(dir, part), {
      recursive: true,
      filter: (path) => !/[\\/](build|target|\.gradle|run|\.mc-test)$/.test(path),
    });
  }
  const pluginJar = `${dir}/plugin-gradle/build/libs/regions-plugin-gradle.jar`;
  const modJar = `${dir}/mod-fabric/build/libs/openregions-fabric.jar`;
  const gradle = (part, task) => `bash -c "cd ${dir.replaceAll("\\", "/")}/${part} && bash ./gradlew -q ${task}"`;
  const buildPlugin = gradle("plugin-gradle", "jar");
  const buildMod = gradle("mod-fabric", "build");
  const build = client ? `${buildPlugin} && ${buildMod}` : buildPlugin;
  const matrix = join(dir, "matrix.yml");
  // JSON is YAML.
  writeFileSync(
    matrix,
    JSON.stringify({
      version: 1,
      provision: { eulaAccepted: true, bindHost: "127.0.0.1", portRange: [25900, 25999], cacheDir: "~/.mc-test/cache", workDir: ".mc-test/run" },
      targets: [
        {
          id: name,
          loader: client ? "fabric" : "paper",
          mc,
          driver: client ? "inprocess" : "headless",
          server: { paper: { project: "paper", version: mc, build: "latest" } },
          ops: ["Tester"],
          plugins: [{ path: pluginJar, as: "regions.jar" }],
          ...(client ? { mods: [{ path: modJar, as: "regions-client.jar" }], display: "xvfb" } : {}),
          agents: [...(client ? ["client-fabric"] : []), "server-bukkit"],
          dev: { build, probes: [{ query: "regions.count", plugin: "OpenRegions" }, { query: "regions.active", plugin: "OpenRegions" }] },
        },
      ],
    }),
  );

  const failures = [];
  const started = Date.now();
  const dev = (...args) => {
    const t = Date.now();
    const r = spawnSync(process.execPath, [CLI, "dev", ...args, "--session", name], { encoding: "utf8", maxBuffer: 64 << 20 });
    return { exit: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, ms: Date.now() - t };
  };
  const self = {
    name,
    dir,
    pluginJar,
    modJar,
    dev,
    pluginSource: `${dir}/plugin/src/main/java/com/example/openregions/OpenRegionsPlugin.java`,
    modSource: `${dir}/mod-fabric/src/client/java/com/example/openregions/client/RegionsListScreen.java`,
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
      return self.check(`${label} (${(r.ms / 1000).toFixed(1)}s)`, r.exit === exit && !missing.length, `exit ${r.exit}, expected ${exit}; missing ${JSON.stringify(missing)}\n${r.out}`);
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
