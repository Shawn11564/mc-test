/**
 * The persistent dev session, on a real child process and a real MCTP socket
 * (`fakeServer.mjs`). The real-server proof is `tests/e2e/run-dev-session.mjs`.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baselineDirFor, saveBaseline, storedEntityChunks } from "../src/dev/Baseline.js";
import { callSession, clearDeadSession, processAlive, serveSession, type SessionFile } from "../src/dev/Control.js";
import { shellCommand } from "../src/dev/DevCli.js";
import { DevRefusal, DevSession, type DevSessionOptions } from "../src/dev/DevSession.js";
import { runOnDevSession, type DevRun } from "../src/dev/DevRun.js";
import { defaultRegistry, type DriverHandle } from "../src/drivers/DriverRegistry.js";
import { Runner, type ProvisionHandle } from "../src/engine/Runner.js";
import type { NormalizedTest } from "../src/model/Step.js";
import { bootServer, findFreePort } from "../src/provision/serverCommon.js";
import { MockAgent } from "./mockAgent.js";

const FAKE = fileURLToPath(new URL("./fakeServer.mjs", import.meta.url));
const PROBES = [{ query: "regions.count" }];

let root: string;
let handle: ProvisionHandle;
let sessions: DevSession[];
let logs: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mct-dev-"));
  sessions = [];
  logs = [];
  writeFileSync(join(root, "sut.jar"), "build 1");
  writeFileSync(join(root, "client.jar"), "client 1");
});
afterEach(async () => {
  for (const session of sessions) await session.stop().catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** What a provisioner does: install, keep the clean copy, boot. */
async function provision(): Promise<ProvisionHandle> {
  const port = await findFreePort("127.0.0.1", 26900, 26999);
  const instanceDir = join(root, "run", `t-${port}-${process.pid}`);
  const source = join(root, "sut.jar");
  const dest = join(instanceDir, "plugins", "sut.jar");
  mkdirSync(join(instanceDir, "plugins"), { recursive: true });
  mkdirSync(join(instanceDir, "logs"));
  cpSync(source, dest);
  saveBaseline(instanceDir);
  const logPath = join(instanceDir, "logs", "server.log");
  const booted = await bootServer({
    launch: { kind: "argsFile", java: process.execPath, jvmArgs: [FAKE], programArgs: [String(port)], cwd: instanceDir },
    logPath,
    bootTimeoutMs: 10_000,
    agentPorts: [port],
  });
  handle = {
    host: "127.0.0.1",
    port,
    logPath,
    agents: [{ url: `ws://127.0.0.1:${port}/mctp`, advertised: { pluginState: true, worldTruth: true } }],
    server: { control: booted.control, installed: [{ kind: "sut", source, dest }], instanceDir },
    stop: booted.stop,
    cleanup: async () => rmSync(instanceDir, { recursive: true, force: true, maxRetries: 5 }),
  };
  return handle;
}

async function open(over: Partial<DevSessionOptions> = {}): Promise<DevSession> {
  const session = new DevSession({
    target: "t",
    mc: "1.20.4",
    provision,
    username: "Tester",
    levelName: "world",
    probes: PROBES,
    evidenceDir: join(root, "evidence"),
    log: (line) => logs.push(line),
    ...over,
  });
  sessions.push(session);
  await session.start();
  return session;
}

/** One check's worth of use: take a known state, then change the world as a check would. */
async function check(session: DevSession, ...console: string[]) {
  session.beginTests(process.pid);
  try {
    const outcome = await session.prepare("auto");
    for (const line of console) handle.server!.control.command(line);
    return outcome;
  } finally {
    session.endTests(process.pid);
  }
}

const portOpen = (port: number): Promise<boolean> =>
  new Promise((res) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), res(true)));
    socket.once("error", () => res(false));
  });

async function until(condition: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition not met in 5 s");
    await new Promise((res) => setTimeout(res, 20));
  }
}

describe("a dev session's lifecycle", () => {
  it("runs two checks on one server process, and leaves nothing behind when stopped", async () => {
    const session = await open();
    const { pid, port, instanceDir } = session.status().server;
    expect(await check(session)).toMatchObject({ action: "none", verified: true });
    expect(await check(session)).toMatchObject({ action: "in-place", verified: true });
    expect(session.status().server).toMatchObject({ pid, boots: 1, running: true });
    await session.stop();
    expect(processAlive(pid!)).toBe(false);
    expect(await portOpen(port)).toBe(false);
    expect(existsSync(instanceDir)).toBe(false);
    expect(existsSync(baselineDirFor(instanceDir))).toBe(false);
  });

  it("notices a server that died and boots a clean one for the next check", async () => {
    const session = await open();
    await check(session, "region Stale", "crash");
    await until(() => !session.status().server.running);
    expect(session.status().server.lastExit).toContain("code 7");
    expect(await check(session)).toMatchObject({ action: "clean-restart", verified: true, reason: expect.stringContaining("exited by itself") });
    expect(session.status().server).toMatchObject({ running: true, boots: 2 });
  });

  it("refuses a second test run and a restart while checks run, and drops a dead run's hold", async () => {
    const session = await open();
    session.beginTests(process.pid);
    expect(() => session.beginTests(process.pid)).toThrow(DevRefusal);
    await expect(session.restart("server")).rejects.toThrow(/checks are running/);
    session.endTests(process.pid);
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((res) => gone.once("exit", res));
    session.beginTests(gone.pid!);
    expect(session.testing).toBe(false);
  });
});

describe("resetting a dev session", () => {
  it("removes loose entities without a restart", async () => {
    const session = await open();
    await check(session, "entity");
    expect(await check(session)).toMatchObject({ action: "in-place", verified: true });
    expect(session.status().server.boots).toBe(1);
  });

  it.each([
    ["plugin state that differs from a clean boot", ["region Stale"], /probes read/],
    ["an entity that can't be removed", ["entity sticky"], /1 entities are left/],
    ["an entity saved in an unloaded chunk", ["far-entity"], /1 unloaded chunk/],
  ])("restarts clean on %s", async (_name, used, reason) => {
    const session = await open();
    await check(session, ...used);
    expect(await check(session)).toMatchObject({ action: "clean-restart", verified: true, reason: expect.stringMatching(reason) });
    // The stale region was on disk, so only a restored dir reads clean again.
    expect(await check(session)).toMatchObject({ action: "in-place", verified: true });
    expect(readdirSync(join(root, "evidence"))).toHaveLength(1);
  });

  it("resets in place although the End has crystals, which load late, but not with one elsewhere", async () => {
    writeFileSync(join(root, "sut.jar"), "crystals");
    const session = await open();
    await check(session, "entity");
    await new Promise((res) => setTimeout(res, 400));
    expect(await check(session, "entity end_crystal")).toMatchObject({ action: "in-place", verified: true });
    expect(await check(session)).toMatchObject({ action: "clean-restart", reason: expect.stringContaining("1 end crystal(s) outside the End") });
  });

  it("finds saved entities by chunk, and passes over the End's own crystals only", () => {
    /** A region file with one chunk at `index`, holding entities of these types. */
    const region = (dir: string, index: number, ...types: string[]): void => {
      const id = (type: string): Buffer => Buffer.concat([Buffer.from([8, 0, 2]), Buffer.from("id"), Buffer.from([0, type.length]), Buffer.from(type)]);
      const data = deflateSync(Buffer.concat([Buffer.from([10, 0, 0]), ...types.map(id)]));
      const file = Buffer.alloc(3 * 4096);
      file.writeUInt32BE((2 << 8) | 1, index * 4);
      file.writeUInt32BE(data.length + 1, 8192);
      file[8196] = 2;
      data.copy(file, 8197);
      mkdirSync(join(root, "srv", dir, "entities"), { recursive: true });
      writeFileSync(join(root, "srv", dir, "entities", "r.0.0.mca"), file);
    };
    const crystal = "minecraft:end_crystal";
    region("world_the_end/DIM1", 1, crystal, crystal);
    region("world/dimensions/minecraft/the_end", 2, crystal);
    expect(storedEntityChunks(join(root, "srv"))).toEqual([]);
    region("world_the_end/DIM1", 1, crystal, "minecraft:armor_stand");
    region("world_nether/DIM-1", 3, crystal);
    region("world", 4, "minecraft:item");
    expect(storedEntityChunks(join(root, "srv")).map((c) => c.replaceAll("\\", "/")).sort()).toEqual([
      "world/entities/r.0.0.mca#4",
      "world_nether/DIM-1/entities/r.0.0.mca#3",
      "world_the_end/DIM1/entities/r.0.0.mca#1",
    ]);
  });

  it("cleans plugin state with the target's reset fixtures, and restarts when one fails or isn't enough", async () => {
    const cleans = await open({ reset: [{ fixture: "regions.clean" }] });
    await check(cleans, "region Stale");
    expect(await check(cleans)).toMatchObject({ action: "in-place", verified: true });
    expect(cleans.status().server.boots).toBe(1);

    const unknown = await open({ reset: [{ fixture: "regions.nope" }] });
    await check(unknown);
    expect(await check(unknown)).toMatchObject({ action: "clean-restart", verified: true, reason: expect.stringContaining("regions.nope") });

    // A fixture is an attempt; only the probes decide.
    const idle = await open({ reset: [{ fixture: "regions.clean" }], probes: [{ query: "regions.count" }, { query: "always.new" }] });
    await check(idle, "region Stale");
    expect(await check(idle)).toMatchObject({ action: "clean-restart", reason: expect.stringContaining("probes read") });
  });

  it("always restarts when the target declares no probes", async () => {
    const session = await open({ probes: [] });
    await check(session);
    expect(await check(session)).toMatchObject({ action: "clean-restart", reason: expect.stringContaining("no dev.probes") });
  });

  it("says the state is unverified when resets are off", async () => {
    const session = await open();
    await check(session, "region Stale");
    session.beginTests(process.pid);
    expect(await session.prepare("none")).toMatchObject({ action: "none", verified: false });
    session.endTests(process.pid);
  });
});

describe("applying a build", () => {
  it("runs a ./gradlew build on Windows too", () => {
    expect(shellCommand("./gradlew shadowJar && ./gradlew -p x jar", "win32")).toBe(".\\gradlew shadowJar && .\\gradlew -p x jar");
    expect(shellCommand("node ./build.mjs", "win32")).toBe("node ./build.mjs");
    expect(shellCommand("./gradlew shadowJar", "linux")).toBe("./gradlew shadowJar");
  });

  /** A client that is a real MCTP endpoint; `world.join` puts one player on the fake server. */
  async function withClient(): Promise<{ session: DevSession; starts: () => number }> {
    const agent = new MockAgent();
    const { url } = await agent.start();
    let starts = 0;
    const startClient = async (): Promise<DriverHandle> => {
      starts++;
      handle.server!.control.command("players 1");
      return { url, stop: async () => {} };
    };
    const session = await open({ startClient, clientJars: [{ kind: "sut", source: join(root, "client.jar") }] });
    return { session, starts: () => starts };
  }

  it("does nothing when the jars on disk are the loaded ones", async () => {
    const session = await open();
    expect(await session.apply()).toMatchObject({ action: "none", changed: [] });
    expect(session.status().server.boots).toBe(1);
  });

  it("restarts the server on a changed jar, and runs that jar", async () => {
    const session = await open();
    const before = session.status();
    writeFileSync(join(root, "sut.jar"), "build 2");
    expect(session.status().artifacts[0]!.stale).toBe(true);
    const outcome = await session.apply({ build: 5 });
    expect(outcome).toMatchObject({ action: "server", bootErrors: [], cleanStop: true, timings: { build: 5 } });
    const after = session.status();
    expect(after.server.pid).not.toBe(before.server.pid);
    expect(after.server.port).toBe(before.server.port);
    expect(after.artifacts[0]).toMatchObject({ stale: false });
    expect(after.artifacts[0]!.loaded).not.toBe(before.artifacts[0]!.loaded);
  });

  it("restarts only the client on a changed client jar, and puts it back in the world", async () => {
    const { session, starts } = await withClient();
    const { pid } = session.status().server;
    writeFileSync(join(root, "client.jar"), "client 2");
    expect(await session.apply()).toMatchObject({ action: "client", rejoined: true });
    expect(session.status().server).toMatchObject({ pid, boots: 1 });
    expect(starts()).toBe(2);
  });

  it("restarts a used client on a clean reset, and says so when it kept running", async () => {
    const { session, starts } = await withClient();
    // The fake server's player doesn't leave when the client is told to.
    expect((await check(session, "players 0")).reason).not.toContain("client");
    expect((await check(session)).reason).toContain("the client kept running");
    expect(starts()).toBe(1);
    expect(await session.reset(true)).toMatchObject({ action: "clean-restart", verified: true });
    expect(starts()).toBe(2);
  });

  it("leaves the old build running when the jar is missing", async () => {
    const session = await open();
    const { pid } = session.status().server;
    rmSync(join(root, "sut.jar"));
    await expect(session.apply()).rejects.toThrow(/not built/);
    expect(session.status().server).toMatchObject({ pid, running: true });
  });

  it("reports a plugin that fails to load", async () => {
    const session = await open();
    writeFileSync(join(root, "sut.jar"), "broken");
    expect((await session.apply()).bootErrors).toEqual([expect.stringContaining("Error occurred while enabling Sut")]);
  });

  it("fails when the new build can't boot, and recovers with the next one", async () => {
    const session = await open();
    writeFileSync(join(root, "sut.jar"), "fatal");
    await expect(session.apply()).rejects.toThrow(/exited before ready/);
    expect(session.status().server.running).toBe(false);
    // Same broken jar again: the server is down, so this is not "nothing to do".
    await expect(session.apply()).rejects.toThrow(/exited before ready/);
    writeFileSync(join(root, "sut.jar"), "build 3");
    expect(await session.apply()).toMatchObject({ action: "server", bootErrors: [] });
    expect(session.status().server.running).toBe(true);
  });
});

describe("the control endpoint", () => {
  const stateFor = (url: string, token: string): SessionFile => ({ version: 1, name: "t", phase: "ready", pid: process.pid, target: "t", matrix: "m", url, token });

  it("answers only callers with the token, and passes a refusal on as one", async () => {
    const served = await serveSession(await open(), 60_000);
    try {
      await expect(callSession(stateFor(served.url, "wrong"), "status")).rejects.toThrow("not authorized");
      const state = stateFor(served.url, served.token);
      expect(await callSession(state, "status")).toMatchObject({ target: "t" });
      await expect(callSession(state, "reconnect")).rejects.toThrow(DevRefusal);
    } finally {
      await served.close();
    }
  });

  it("ends when idle, but not while checks run, and `status` doesn't keep it alive", async () => {
    const session = await open();
    const served = await serveSession(session, 400);
    try {
      let ended: string | undefined;
      void served.ended.then((why) => (ended = why));
      session.beginTests(process.pid);
      await new Promise((res) => setTimeout(res, 900));
      expect(ended).toBeUndefined();
      session.endTests(process.pid);
      const polling = setInterval(() => void callSession(stateFor(served.url, served.token), "status").catch(() => {}), 50);
      await until(() => ended !== undefined).finally(() => clearInterval(polling));
      expect(ended).toContain("idle");
    } finally {
      await served.close();
    }
  });
});

describe.runIf(process.platform === "linux")("a session whose process died", () => {
  it.each([true, false])("ends a leftover process only when it is the session's own (own: %s)", async (own) => {
    const child = spawn("sleep", ["30"], { cwd: root });
    const exited = new Promise((res) => child.once("exit", res));
    try {
      clearDeadSession({ version: 1, name: "gone", phase: "ready", pid: 0, target: "t", matrix: "m", serverPid: child.pid!, instanceDir: own ? resolve(root) : "/elsewhere" });
      if (own) await exited;
      expect(processAlive(child.pid!)).toBe(!own);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

it("skips a case that needs its own boot, with the reason", async () => {
  const session = await open();
  const dev = { target: { id: "t", loader: "paper", mc: "1.20.4" }, status: session.status() } as unknown as DevRun;
  const test = { name: "x", steps: [], matrixCase: { id: "c", config: {}, coverage: "grid", environmentKey: "mc=1.21", setup: [] } } as unknown as NormalizedTest;
  expect(await runOnDevSession(new Runner(defaultRegistry()), dev, [test], root, {})).toMatchObject([{ outcome: "skipped", skip: { reason: "NEEDS_OWN_BOOT" } }]);
});
