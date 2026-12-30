/** `mc-test dev …`: the command line of a persistent development session. */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DriverHandle } from "../drivers/DriverRegistry.js";
import type { ProvisionHandle } from "../engine/Runner.js";
import { findTarget, loadMatrix, resolveWorld } from "../config/loadMatrix.js";
import type { MatrixTarget } from "../model/Target.js";
import { saveBaseline } from "./Baseline.js";
import {
  callSession,
  clearDeadSession,
  processAlive,
  readSessionFile,
  removeSessionFile,
  serveSession,
  sessionDir,
  sessionNames,
  writeSessionFile,
  type SessionFile,
} from "./Control.js";
import { DevRefusal, DevSession, type DevStatus, type ResetMode, type ResetOutcome, type RestartOutcome } from "./DevSession.js";
import { sessionRegistry, type DevRun } from "./DevRun.js";

interface Args {
  _: string[];
  flags: Record<string, string>;
}

/** What the session needs from the rest of the CLI: how a target is provisioned, and how checks run. */
export interface DevHost {
  /** The CLI's own entry file, to start the session's process with. */
  cli: string;
  /** Why this target can't run here, or undefined. */
  refusal: (target: MatrixTarget) => string | undefined;
  open: (
    matrixPath: string,
    target: MatrixTarget,
    beforeFirstBoot: (instanceDir: string) => void,
  ) => Promise<{
    provision: () => Promise<ProvisionHandle>;
    startClient?: () => Promise<DriverHandle>;
    clientJars: Array<{ kind: "sut" | "agent"; source: string }>;
  }>;
  run: (args: Args, dev: DevRun) => Promise<number>;
}

const USAGE = "usage: mc-test dev <start|test|apply|restart|reset|reconnect|status|logs|stop> [--session <name>] … (mc-test --help)";
const DEFAULT_IDLE_MINUTES = 30;
/** What `dev test` passes on to `run`. Anything else would ask for a boot of its own. */
const TEST_FLAGS = new Set(["session", "reset", "out", "events", "fail-on-skip", "features", "section", "expectation", "at-bench"]);
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const partsOf = (parts: Record<string, number>): string => Object.entries(parts).map(([k, ms]) => `${k} ${seconds(ms)}`).join(", ");
const flag = (args: Args, name: string): string | undefined => {
  const value = args.flags[name];
  return value === undefined || value === "true" ? undefined : value;
};

function tail(path: string, lines: number): string {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8").trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

/** The session a command means: the named one, or the only one there is. */
function findSession(args: Args): SessionFile {
  const names = sessionNames();
  const name = flag(args, "session") ?? (names.length === 1 ? names[0] : undefined);
  if (!name) throw new DevRefusal(names.length ? `several sessions here; pass --session <${names.join("|")}>` : "no dev session here (mc-test dev start --target <id>)");
  const state = readSessionFile(name);
  if (!state) throw new DevRefusal(`no session named '${name}'`);
  if (!processAlive(state.pid)) {
    const unchecked = clearDeadSession(state);
    throw new DevRefusal(
      `session '${name}' died without stopping; its record is cleared` + (unchecked ? `. Its server may still run as pid ${unchecked}` : ""),
    );
  }
  if (state.phase !== "ready") throw new DevRefusal(`session '${name}' is still starting`);
  return state;
}

function targetOf(matrixPath: string, id: string): MatrixTarget {
  if (!existsSync(matrixPath)) throw new DevRefusal(`matrix file not found: ${matrixPath}`);
  const target = findTarget(loadMatrix(matrixPath), id);
  if (!target) throw new DevRefusal(`target '${id}' not found in ${matrixPath}`);
  return target;
}

async function start(args: Args, host: DevHost): Promise<number> {
  const id = flag(args, "target");
  if (!id) throw new DevRefusal("dev start needs --target <id>");
  const matrix = resolve(flag(args, "matrix") ?? "mc-test.yml");
  const target = targetOf(matrix, id);
  const refused = host.refusal(target);
  if (refused) throw new DevRefusal(refused);
  const name = flag(args, "session") ?? id;
  const idle = Number(flag(args, "idle") ?? target.dev?.idleMinutes ?? DEFAULT_IDLE_MINUTES);
  if (!(idle > 0)) throw new DevRefusal("--idle needs a number of minutes above 0");
  const before = readSessionFile(name);
  if (before) {
    if (processAlive(before.pid)) throw new DevRefusal(`session '${name}' is already running (pid ${before.pid})`);
    const unchecked = clearDeadSession(before);
    if (unchecked) console.warn(`  ⚠ the last '${name}' died; its server may still run as pid ${unchecked}`);
  }
  const dir = sessionDir(name);
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, "session.log");
  const env = { ...process.env };
  if (process.platform === "linux" && target.display !== "desktop") {
    // The session outlives the caller, so it can't borrow the caller's display: it starts its own Xvfb.
    delete env["DISPLAY"];
    delete env["WAYLAND_DISPLAY"];
  }
  const log = openSync(logPath, "w");
  const child = spawn(process.execPath, [host.cli, "dev", "__serve", "--session", name, "--target", id, "--matrix", matrix, "--idle", String(idle)], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
    env,
  });
  closeSync(log);
  let exited: number | null | undefined;
  child.once("exit", (code) => (exited = code));
  console.log(`Starting dev session '${name}' (${target.loader} ${target.mc})…`);
  for (;;) {
    const state = readSessionFile(name);
    if (state?.phase === "ready" && state.pid === child.pid) {
      child.unref();
      return printStatus(await callSession<DevStatus>(state, "status"), name);
    }
    if (exited !== undefined) {
      console.error(`The session did not start:\n${tail(logPath, 20)}`);
      return 1;
    }
    await new Promise((res) => setTimeout(res, 200));
  }
}

/** The session's own process: owns the server and client until it is stopped or goes idle. */
async function serve(args: Args, host: DevHost): Promise<number> {
  const name = args.flags["session"]!;
  const matrix = args.flags["matrix"]!;
  const target = targetOf(matrix, args.flags["target"]!);
  const base: SessionFile = { version: 1, name, phase: "starting", pid: process.pid, target: target.id, matrix };
  const log = (line: string): void => console.log(`[${new Date().toISOString()}] ${line}`);
  writeSessionFile(base);
  try {
    const opened = await host.open(matrix, target, saveBaseline);
    const session = new DevSession({
      target: target.id,
      mc: target.mc,
      provision: opened.provision,
      ...(opened.startClient ? { startClient: opened.startClient } : {}),
      clientJars: opened.clientJars,
      username: target.clientName ?? "Tester",
      levelName: resolveWorld(loadMatrix(matrix), target)?.levelName ?? "world",
      probes: target.dev?.probes ?? [],
      reset: target.dev?.reset ?? [],
      evidenceDir: join(sessionDir(name), "evidence"),
      log,
    });
    // A stop that arrives while the server boots waits for the boot, then stops it.
    let early: string | undefined;
    let end = (why: string): void => void (early = why);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => end(`got ${signal}`));
    await session.start();
    const served = await serveSession(session, Number(args.flags["idle"]) * 60_000);
    end = served.end;
    if (early) served.end(early);
    const status = session.status();
    writeSessionFile({
      ...base,
      phase: "ready",
      url: served.url,
      token: served.token,
      ...(status.server.pid !== undefined ? { serverPid: status.server.pid } : {}),
      instanceDir: status.server.instanceDir,
    });
    session.onServerPid((serverPid) => writeSessionFile({ ...readSessionFile(name)!, serverPid }));
    log("ready");
    log(`stopping: ${await served.ended}`);
    await session.stop();
    await served.close();
    log("stopped");
    return 0;
  } finally {
    removeSessionFile(name);
  }
}

function printStatus(status: DevStatus, name: string): number {
  const { server, client } = status;
  const lines = [
    `Session '${name}' [${status.target}]${status.testing ? " — checks running" : ""}`,
    `  server: ${server.running ? `pid ${server.pid}, ${server.host}:${server.port}, boot ${server.boots}` : `DOWN${server.lastExit ? ` — ${server.lastExit}` : ""}`}`,
  ];
  if (client) lines.push(`  client: ${client.running ? `pid ${client.pid ?? "?"}, ${client.inWorld ? "in the world" : "not in the world"}, start ${client.starts}` : "DOWN"}`);
  for (const a of status.artifacts) lines.push(`  ${a.side} ${a.kind}: ${a.source} (${a.loaded.slice(0, 12)})${a.stale ? "  ⚠ a different build is on disk — mc-test dev apply" : ""}`);
  lines.push(`  state: ${status.state}; ${status.probes ? `${status.probes} probe(s)` : "no dev.probes, so every reset restarts the server"}`);
  const last = status.timings.at(-1);
  if (last) lines.push(`  last: ${last.op} (${partsOf(last.parts)})`);
  console.log(lines.join("\n"));
  return server.running && (!client || client.running) ? 0 : 1;
}

function printRestart(outcome: RestartOutcome): number {
  if (outcome.action === "none") {
    console.log(`Nothing restarted: ${outcome.reason}.`);
    return 0;
  }
  console.log(`Restarted ${outcome.action}: ${outcome.reason} (${partsOf(outcome.timings)}).`);
  if (outcome.cleanStop === false) console.warn("  ⚠ the old server did not stop by itself and was killed");
  for (const error of outcome.bootErrors) console.error(`  ✗ ${error}`);
  if (outcome.rejoined === false) console.error("  ✗ the client did not get back into the world");
  return outcome.bootErrors.length || outcome.rejoined === false ? 1 : 0;
}

/** `./gradlew …` is how a build is written everywhere, but Windows' cmd only runs `.\gradlew …`. */
export function shellCommand(command: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? command.replace(/(^|&&\s*)\.\//g, "$1.\\") : command;
}

async function apply(args: Args): Promise<number> {
  const state = findSession(args);
  const command = args.flags["no-build"] === "true" ? undefined : flag(args, "build") ?? targetOf(state.matrix, state.target).dev?.build;
  const built: Record<string, number> = {};
  if (command) {
    console.log(`Building: ${command}`);
    const t = Date.now();
    const result = spawnSync(shellCommand(command), { shell: true, stdio: "inherit" });
    built["build"] = Date.now() - t;
    if (result.status !== 0) {
      console.error(`The build failed after ${seconds(built["build"])}. Nothing was restarted: the session still runs the previous build, and this edit is NOT verified.`);
      return 1;
    }
  }
  let outcome: RestartOutcome;
  try {
    outcome = await callSession<RestartOutcome>(state, "apply", { built });
  } catch (err) {
    if (err instanceof DevRefusal) throw err;
    console.error(`The new build did not start: ${(err as Error).message}. This edit is NOT verified; see mc-test dev logs.`);
    return 1;
  }
  if (outcome.action === "none" && command) console.warn("  ⚠ the build produced the jars that are already loaded: this edit changed nothing that runs");
  return printRestart(outcome);
}

async function test(args: Args, host: DevHost): Promise<number> {
  const unknown = Object.keys(args.flags).filter((f) => !TEST_FLAGS.has(f));
  if (unknown.length) throw new DevRefusal(`dev test does not take --${unknown.join(", --")} (mc-test run does)`);
  const mode = (flag(args, "reset") ?? "auto") as ResetMode;
  if (!["auto", "clean", "none"].includes(mode)) throw new DevRefusal("--reset takes auto, clean or none");
  const state = findSession(args);
  await callSession(state, "test-begin", { pid: process.pid });
  try {
    const status = await callSession<DevStatus>(state, "status");
    const stale = status.artifacts.filter((a) => a.stale);
    if (stale.length) {
      throw new DevRefusal(`the session runs another build of ${[...new Set(stale.map((a) => a.source))].join(", ")} than the one on disk; run mc-test dev apply first`);
    }
    const target = targetOf(state.matrix, state.target);
    return await host.run(
      { _: args._.slice(1), flags: { ...args.flags, target: target.id } },
      {
        target,
        status,
        registry: sessionRegistry(async () => (await callSession<DevStatus>(state, "status")).client?.url),
        prepare: () => callSession<ResetOutcome>(state, "prepare", { mode }),
      },
    );
  } finally {
    await callSession(state, "test-end", { pid: process.pid }).catch(() => {});
  }
}

async function logs(args: Args): Promise<number> {
  const state = findSession(args);
  const side = flag(args, "side") ?? "server";
  const lines = Number(flag(args, "lines") ?? 60);
  if (side === "session") console.log(tail(join(sessionDir(state.name), "session.log"), lines));
  else if (side === "server") console.log(tail((await callSession<DevStatus>(state, "status")).server.logPath ?? "", lines));
  else if (side === "client") {
    const path = (await callSession<DevStatus>(state, "status")).client?.logPath;
    if (!path) throw new DevRefusal("this session has no client log");
    console.log(tail(path, lines));
  } else throw new DevRefusal("--side takes server, client or session");
  return 0;
}

async function stop(args: Args): Promise<number> {
  const state = findSession(args);
  await callSession(state, "stop", { force: args.flags["force"] === "true" });
  while (processAlive(state.pid)) await new Promise((res) => setTimeout(res, 100));
  console.log(`Stopped session '${state.name}'.`);
  return 0;
}

export async function cmdDev(args: Args, host: DevHost): Promise<number> {
  try {
    switch (args._[1]) {
      case "start":
        return await start(args, host);
      case "__serve":
        return await serve(args, host);
      case "test":
        return await test(args, host);
      case "apply":
        return await apply(args);
      case "restart": {
        const side = flag(args, "side") ?? "server";
        if (!["server", "client", "both"].includes(side)) throw new DevRefusal("--side takes server, client or both");
        return printRestart(await callSession<RestartOutcome>(findSession(args), "restart", { side }));
      }
      case "reset": {
        const outcome = await callSession<ResetOutcome>(findSession(args), "reset", { clean: args.flags["clean"] === "true" });
        console.log(`Reset: ${outcome.action} (${seconds(outcome.ms)}), ${outcome.verified ? "verified" : "NOT verified"}: ${outcome.reason}`);
        return outcome.verified ? 0 : 1;
      }
      case "reconnect": {
        const back = await callSession<boolean>(findSession(args), "reconnect");
        console.log(back ? "The client is in the world." : "The client did not get into the world.");
        return back ? 0 : 1;
      }
      case "status": {
        const state = findSession(args);
        const status = await callSession<DevStatus>(state, "status");
        if (args.flags["json"] !== "true") return printStatus(status, state.name);
        console.log(JSON.stringify({ session: state.name, pid: state.pid, ...status }, null, 2));
        return 0;
      }
      case "logs":
        return await logs(args);
      case "stop":
        return await stop(args);
      default:
        console.error(USAGE);
        return 2;
    }
  } catch (err) {
    if (!(err instanceof DevRefusal)) throw err;
    console.error(`mc-test dev: ${err.message}`);
    return 2;
  }
}
