/** `mc-test dev …`: the command line of a persistent development session. */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DriverHandle } from "../drivers/DriverRegistry.js";
import type { ProvisionHandle } from "../engine/Runner.js";
import { findTarget, loadMatrix, resolveWorld } from "../config/loadMatrix.js";
import { serveMcp } from "../mcp/StdioMcp.js";
import type { MatrixTarget } from "../model/Target.js";
import type { TestResult } from "../model/result.js";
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
import { DEV_INSTRUCTIONS, devTools } from "./DevMcp.js";
import { DevRefusal, DevSession, type DevStatus, type InspectRequest, type Inspection, type ResetMode, type ResetOutcome, type RestartOutcome } from "./DevSession.js";
import { sessionRegistry, type DevRun } from "./DevRun.js";
import { SwapAgent } from "./hotswap/SwapAgent.js";
import { changedSince } from "./Sources.js";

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
  /** The -javaagent that replaces classes for `dev.hotSwap` (agents/hotswap). */
  hotSwapJar: string;
  open: (
    matrixPath: string,
    target: MatrixTarget,
    opts: { beforeFirstBoot: (instanceDir: string) => void; serverJvmArgs: string[]; clientJvmArgs: string[] },
  ) => Promise<{
    provision: () => Promise<ProvisionHandle>;
    /** The server loads plugins, not mods. */
    bukkit: boolean;
    startClient?: () => Promise<DriverHandle>;
    clientJars: Array<{ kind: "sut" | "agent"; source: string }>;
  }>;
  run: (args: Args, dev: DevRun) => Promise<number>;
}

/** What a command did: the exit code, what a person reads, and what `--json` prints. */
interface Reply {
  exit: number;
  text: string;
  data: object;
}

const USAGE = "usage: mc-test dev <start|test|apply|restart|reset|reconnect|inspect|screenshot|status|logs|stop|mcp> [--session <name>] [--json] … (mc-test --help)";
const DEFAULT_IDLE_MINUTES = 30;
/** What `dev test` passes on to `run`. Anything else would ask for a boot of its own. */
const TEST_FLAGS = new Set(["session", "reset", "out", "events", "fail-on-skip", "features", "section", "expectation", "at-bench", "json"]);
/** Flags that take no value. The CLI's parser reads the `a.yml` of `--json a.yml` as one. */
const SWITCHES = ["json", "restart", "no-build", "clean", "force", "screen", "since-change"];
export const withSwitches = ({ _, flags }: Args): Args => {
  const taken = SWITCHES.filter((name) => flags[name] !== undefined && flags[name] !== "true");
  return { _: [..._, ...taken.map((name) => flags[name]!)], flags: { ...flags, ...Object.fromEntries(taken.map((name) => [name, "true"])) } };
};
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const partsOf = (parts: Record<string, number>): string => Object.entries(parts).map(([k, ms]) => `${k} ${seconds(ms)}`).join(", ");
const flag = (args: Args, name: string): string | undefined => {
  const value = args.flags[name];
  return value === undefined || value === "true" ? undefined : value;
};

function tail(path: string, lines: number, from = 0): string {
  if (!existsSync(path)) return "";
  return lastLines(readFileSync(path).subarray(from).toString("utf8"), lines);
}
const lastLines = (text: string, lines: number): string => text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");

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

async function start(args: Args, host: DevHost): Promise<Reply> {
  const id = flag(args, "target");
  if (!id) throw new DevRefusal("dev start needs --target <id>");
  const matrix = resolve(flag(args, "matrix") ?? "mc-test.yml");
  const target = targetOf(matrix, id);
  const refused = host.refusal(target);
  if (refused) throw new DevRefusal(refused);
  if (target.dev?.hotSwap && !existsSync(host.hotSwapJar)) throw new DevRefusal(`dev.hotSwap needs ${host.hotSwapJar}; build it with: (cd agents && ./gradlew :hotswap:jar)`);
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
  say(`Starting dev session '${name}' (${target.loader} ${target.mc})…`);
  for (;;) {
    const state = readSessionFile(name);
    if (state?.phase === "ready" && state.pid === child.pid) {
      child.unref();
      return describeStatus(await callSession<DevStatus>(state, "status"), state);
    }
    if (exited !== undefined) return { exit: 1, text: `The session did not start:\n${tail(logPath, 20)}`, data: { error: `the session did not start`, log: tail(logPath, 20) } };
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
    const wanted = target.dev?.hotSwap;
    const agentFor = (side: string): SwapAgent => new SwapAgent(join(sessionDir(name), "hotswap", side), host.hotSwapJar);
    const hot = wanted ? { server: agentFor("server"), client: agentFor("client") } : undefined;
    const opened = await host.open(matrix, target, {
      beforeFirstBoot: saveBaseline,
      serverJvmArgs: hot ? [hot.server.jvmArg] : [],
      clientJvmArgs: hot ? [hot.client.jvmArg] : [],
    });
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
      ...(hot ? { hotSwap: { ...hot, rules: typeof wanted === "object" ? wanted : {}, bukkit: opened.bukkit } } : {}),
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

function describeStatus(status: DevStatus, { name, pid }: SessionFile): Reply {
  const { server, client } = status;
  const lines = [
    `Session '${name}' [${status.target}]${status.testing ? " — checks running" : ""}`,
    `  server: ${server.running ? `pid ${server.pid}, ${server.host}:${server.port}, boot ${server.boots}` : `DOWN${server.lastExit ? ` — ${server.lastExit}` : ""}`}`,
  ];
  if (client) lines.push(`  client: ${client.running ? `pid ${client.pid ?? "?"}, ${client.inWorld ? "in the world" : "not in the world"}, start ${client.starts}` : "DOWN"}`);
  for (const a of status.artifacts) {
    lines.push(`  ${a.side} ${a.kind}: ${a.source} (${a.loaded.slice(0, 12)}${a.how === "hot swap" ? ", hot-swapped" : ""})${a.stale ? "  ⚠ a different build is on disk — mc-test dev apply" : ""}`);
  }
  lines.push(`  state: ${status.state}; ${status.probes ? `${status.probes} probe(s)` : "no dev.probes, so every reset restarts the server"}${status.hotSwap ? "; hot swap on" : ""}`);
  const last = status.timings.at(-1);
  if (last) lines.push(`  last: ${last.op} (${partsOf(last.parts)})`);
  return { exit: server.running && (!client || client.running) ? 0 : 1, text: lines.join("\n"), data: { session: name, pid, ...status } };
}

function describeRestart(outcome: RestartOutcome, warning?: string): Reply {
  const failed = outcome.bootErrors.length > 0 || outcome.rejoined === false;
  const lines: string[] = warning ? [`  ⚠ ${warning}`] : [];
  if (outcome.action === "none") lines.push(`Nothing restarted: ${outcome.reason}.`);
  else if (outcome.action === "hot-swap") lines.push(`Hot-swapped, nothing restarted: ${outcome.reason} (${partsOf(outcome.timings)}).`);
  else lines.push(`Restarted ${outcome.action}: ${outcome.reason} (${partsOf(outcome.timings)}).`);
  if (outcome.notSwapped) lines.push(`  not hot-swapped: ${outcome.notSwapped}`);
  if (outcome.cleanStop === false) lines.push("  ⚠ the old server did not stop by itself and was killed");
  for (const error of outcome.bootErrors) lines.push(`  ✗ ${error}`);
  if (outcome.rejoined === false) lines.push("  ✗ the client did not get back into the world");
  return { exit: failed ? 1 : 0, text: lines.join("\n"), data: { ...outcome, ...(warning ? { warning } : {}) } };
}

/** `./gradlew …` is how a build is written everywhere, but Windows' cmd only runs `.\gradlew …`. */
export function shellCommand(command: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? command.replace(/(^|&&\s*)\.\//g, "$1.\\") : command;
}

/** Set by `--json`: stdout is then one JSON value, and everything else goes to stderr. */
let json = false;
const say = (line: string): void => (json ? console.error(line) : console.log(line));

async function apply(args: Args): Promise<Reply> {
  const state = findSession(args);
  const command = args.flags["no-build"] === "true" ? undefined : flag(args, "build") ?? targetOf(state.matrix, state.target).dev?.build;
  const built: Record<string, number> = {};
  const builtAt = Date.now();
  if (command) {
    say(`Building: ${command}`);
    const result = spawnSync(shellCommand(command), json ? { shell: true, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] } : { shell: true, stdio: "inherit" });
    built["build"] = Date.now() - builtAt;
    if (result.status !== 0) {
      const text = `The build failed after ${seconds(built["build"])}. Nothing was restarted: the session still runs the previous build, and this edit is NOT verified.`;
      return { exit: 1, text, data: { action: "none", error: text, output: lastLines(`${result.stdout ?? ""}${result.stderr ?? ""}`, 60), timings: built } };
    }
  }
  let outcome: RestartOutcome;
  try {
    outcome = await callSession<RestartOutcome>(state, "apply", { built, builtAt, restart: args.flags["restart"] === "true" });
  } catch (err) {
    if (err instanceof DevRefusal) throw err;
    const text = `The new build did not start: ${(err as Error).message}. This edit is NOT verified; see mc-test dev logs.`;
    return { exit: 1, text, data: { action: "none", error: text } };
  }
  return describeRestart(outcome, outcome.action === "none" && command ? "the build produced the jars that are already loaded: this edit changed nothing that runs" : undefined);
}

/** One case, as short as an agent needs it: the report on disk has the rest. */
function caseOf(result: TestResult): object {
  const step = result.steps.find((s) => s.outcome === "failed");
  return {
    name: result.matrixCase ? `${result.name} [${result.matrixCase.id}]` : result.name,
    outcome: result.outcome,
    ...(result.failure ? { failure: result.failure.message } : {}),
    ...(step ? { failedStep: { index: result.steps.indexOf(step), verb: step.verb } } : {}),
    ...(result.skip ? { skipped: `${result.skip.reason}: ${result.skip.message}` } : {}),
    notes: result.notes ?? [],
  };
}

async function test(args: Args, host: DevHost): Promise<Reply> {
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
    const edited = changedSince(status.builtAt, process.cwd(), target.dev?.sources);
    if (edited) throw new DevRefusal(`${edited} changed after the build this session runs, so a result would be about the old code; run mc-test dev apply first`);
    const results: TestResult[] = [];
    // The run prints as it goes; under --json that belongs on stderr.
    if (json) console.log = console.error;
    const exit = await host.run(
      { _: args._.slice(1), flags: Object.fromEntries(Object.entries({ ...args.flags, target: target.id }).filter(([name]) => name !== "json")) },
      {
        target,
        status,
        registry: sessionRegistry(async () => (await callSession<DevStatus>(state, "status")).client?.url),
        prepare: () => callSession<ResetOutcome>(state, "prepare", { mode }),
        results,
      },
    );
    const count = (outcome: string): number => results.filter((r) => r.outcome === outcome).length;
    return {
      exit,
      text: "",
      data: {
        passed: count("passed"),
        failed: count("failed"),
        skipped: count("skipped"),
        // Which build these results are about.
        build: status.artifacts.filter((a) => a.kind === "sut").map(({ side, source, loaded, how }) => ({ side, source, loaded, how })),
        cases: results.map(caseOf),
        report: resolve(flag(args, "out") ?? "mc-test-report"),
      },
    };
  } finally {
    await callSession(state, "test-end", { pid: process.pid }).catch(() => {});
  }
}

async function logs(args: Args): Promise<Reply> {
  const state = findSession(args);
  const side = flag(args, "side") ?? "server";
  const lines = Number(flag(args, "lines") ?? 60);
  const sinceChange = args.flags["since-change"] === "true";
  let path: string | undefined;
  let mark = 0;
  if (side === "session") path = join(sessionDir(state.name), "session.log");
  else if (side === "server" || side === "client") {
    const about = (await callSession<DevStatus>(state, "status"))[side];
    if (!about?.logPath) throw new DevRefusal(`this session has no ${side} log`);
    path = about.logPath;
    if (sinceChange) mark = about.logMark;
  } else throw new DevRefusal("--side takes server, client or session");
  const text = tail(path, lines, mark);
  return { exit: 0, text, data: { side, path, sinceChange, text } };
}

async function stop(args: Args): Promise<Reply> {
  const state = findSession(args);
  await callSession(state, "stop", { force: args.flags["force"] === "true" });
  while (processAlive(state.pid)) await new Promise((res) => setTimeout(res, 100));
  return { exit: 0, text: `Stopped session '${state.name}'.`, data: { session: state.name, stopped: true } };
}

/** `x,y,z` or `x,y,z,radius`. */
function numbers(args: Args, name: string, count: number): number[] | undefined {
  const text = args.flags[name];
  if (text === undefined) return undefined;
  const list = text.split(",").map(Number);
  if (list.length !== count || list.some((n) => !Number.isFinite(n))) throw new DevRefusal(`--${name} takes ${count} numbers with commas between them`);
  return list;
}

async function inspect(args: Args): Promise<Reply> {
  const query = flag(args, "query");
  const plugin = flag(args, "plugin");
  let queryArgs: Record<string, unknown> | undefined;
  try {
    const text = flag(args, "args");
    if (text) queryArgs = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new DevRefusal("--args takes a JSON object");
  }
  const at = numbers(args, "block", 3);
  const near = numbers(args, "entities", 4);
  const point = ([x, y, z]: number[]): { x: number; y: number; z: number } => ({ x: x!, y: y!, z: z! });
  const request: InspectRequest = {
    ...(query ? { query: { query, ...(plugin ? { plugin } : {}), ...(queryArgs ? { args: queryArgs } : {}) } } : {}),
    ...(at ? { block: point(at) } : {}),
    ...(near ? { entities: { center: point(near), radius: near[3]! } } : {}),
    ...(args.flags["screen"] === "true" ? { screen: true } : {}),
  };
  const found = await callSession<Inspection>(findSession(args), "inspect", { ...request });
  return { exit: 0, text: JSON.stringify(found, null, 2), data: found };
}

async function run(args: Args, host: DevHost): Promise<Reply | undefined> {
  switch (args._[1]) {
    case "start":
      return start(args, host);
    case "test":
      return test(args, host);
    case "apply":
      return apply(args);
    case "restart": {
      const side = flag(args, "side") ?? "server";
      if (!["server", "client", "both"].includes(side)) throw new DevRefusal("--side takes server, client or both");
      return describeRestart(await callSession<RestartOutcome>(findSession(args), "restart", { side }));
    }
    case "reset": {
      const outcome = await callSession<ResetOutcome>(findSession(args), "reset", { clean: args.flags["clean"] === "true" });
      return {
        exit: outcome.verified ? 0 : 1,
        text: `Reset: ${outcome.action} (${seconds(outcome.ms)}), ${outcome.verified ? "verified" : "NOT verified"}: ${outcome.reason}`,
        data: outcome,
      };
    }
    case "reconnect": {
      const inWorld = await callSession<boolean>(findSession(args), "reconnect");
      return { exit: inWorld ? 0 : 1, text: inWorld ? "The client is in the world." : "The client did not get into the world.", data: { inWorld } };
    }
    case "inspect":
      return inspect(args);
    case "screenshot": {
      const path = await callSession<string>(findSession(args), "screenshot");
      return { exit: 0, text: path, data: { path } };
    }
    case "status": {
      const state = findSession(args);
      return describeStatus(await callSession<DevStatus>(state, "status"), state);
    }
    case "logs":
      return logs(args);
    case "stop":
      return stop(args);
    default:
      return undefined;
  }
}

export async function cmdDev(given: Args, host: DevHost): Promise<number> {
  const args = withSwitches(given);
  if (args._[1] === "__serve") return serve(args, host);
  if (args._[1] === "mcp") {
    await serveMcp(devTools(host.cli, flag(args, "matrix")), { name: "mc-test-dev", version: "1", instructions: DEV_INSTRUCTIONS }, process.stdin, process.stdout);
    return 0;
  }
  json = args.flags["json"] === "true";
  let reply: Reply | undefined;
  try {
    reply = await run(args, host);
  } catch (err) {
    if (!(err instanceof DevRefusal) && !json) throw err;
    const refused = err instanceof DevRefusal;
    const message = err instanceof Error ? err.message : String(err);
    reply = { exit: 2, text: `mc-test dev: ${message}`, data: refused ? { refused: message } : { error: message } };
  }
  if (!reply) {
    console.error(USAGE);
    return 2;
  }
  // Awaited: the CLI exits right after, and a pipe may still hold part of a long answer.
  if (json) await new Promise<unknown>((res) => process.stdout.write(`${JSON.stringify({ ok: reply.exit === 0, ...reply.data }, null, 2)}\n`, res));
  else if (reply.text) (reply.exit === 0 ? console.log : console.error)(reply.text);
  return reply.exit;
}
