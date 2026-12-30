/**
 * One persistent development session (docs/PERSISTENT_DEV_PLAN.md phases 1–3): a server
 * and, for a rendered target, a client, kept running between checks. This class owns
 * the processes and what is known about their state; `Control.ts` exposes it on
 * loopback and `DevCli.ts` is the command line. Everything it asks the game goes over
 * MCTP. The server console is used only for process-level work, like `stop` itself.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { PROTOCOL_VERSION } from "@mc-test/protocol";
import type { DriverHandle } from "../drivers/DriverRegistry.js";
import { MctpClient } from "../drivers/MctpClient.js";
import type { AgentConn, ProvisionHandle } from "../engine/Runner.js";
import { Session } from "../engine/Session.js";
import { canonical } from "../explore/BreadthFirst.js";
import type { DevProbe, DevResetFixture } from "../model/Target.js";
import { reliableRemove } from "../provision/workspace.js";
import { baselineDirFor, clearPlayerData, hashJar, restoreBaseline, storedEntityChunks } from "./Baseline.js";

export type Side = "server" | "client";
export type ResetMode = "auto" | "clean" | "none";

/** A jar one side runs, and the build of it that is loaded. */
export interface LoadedArtifact {
  side: Side;
  kind: "sut" | "agent";
  source: string;
  /** sha256 of the copy the running process was started with. */
  loaded: string;
}

/** What a reset did, and whether the state it leaves is known. */
export interface ResetOutcome {
  action: "none" | "in-place" | "clean-restart";
  /** True when the state is a clean boot's, or was checked against one. */
  verified: boolean;
  reason: string;
  ms: number;
}

/** What an apply or restart did. */
export interface RestartOutcome {
  action: "none" | "server" | "client" | "both";
  reason: string;
  /** Jars whose build changed since they were loaded. */
  changed: string[];
  timings: Record<string, number>;
  /** Plugin/mod load errors the server logged while booting. */
  bootErrors: string[];
  /** The rendered client is back in the world (rendered targets only). */
  rejoined?: boolean;
  /** False when the old server had to be killed, so its last state may not have been saved. */
  cleanStop?: boolean;
}

export interface TimingRecord {
  op: string;
  at: string;
  parts: Record<string, number>;
}

export interface DevStatus {
  target: string;
  server: { running: boolean; pid?: number; host: string; port: number; boots: number; logPath?: string; instanceDir: string; lastExit?: string };
  client?: { running: boolean; pid?: number; url?: string; logPath?: string; starts: number; inWorld: boolean };
  agents: AgentConn[];
  artifacts: Array<LoadedArtifact & { stale: boolean }>;
  /** `clean`: nothing has run since a clean boot. */
  state: "clean" | "used";
  probes: number;
  testing: boolean;
  timings: TimingRecord[];
}

export interface DevSessionOptions {
  target: string;
  mc: string;
  provision: () => Promise<ProvisionHandle>;
  /** Launch the rendered client (absent for a target without one). */
  startClient?: () => Promise<DriverHandle>;
  /** Jars the client is launched with. */
  clientJars?: Array<{ kind: "sut" | "agent"; source: string }>;
  username: string;
  levelName: string;
  probes: DevProbe[];
  /** What an in-place reset asks the SUT to clean; the probes then say whether it did. */
  reset?: DevResetFixture[];
  /** Where logs go before a reset replaces what they describe. */
  evidenceDir: string;
  log?: (line: string) => void;
}

/** A command that can't run now, with the reason to show. */
export class DevRefusal extends Error {}

const BOOT_ERROR = /(?:Error occurred while enabling|Could not load '?plugins|Could not load plugin|Failed to load plugin|Mod loading has failed|Failed to start the minecraft server)[^\r\n]*/g;
/** Entities a check may have left. End crystals are judged apart: every new End has ten. */
const LOOSE = "if entity @e[type=!player,type=!end_crystal]";
const CRYSTALS = "if entity @e[type=end_crystal]";
const CRYSTALS_IN_END = "in minecraft:the_end if entity @e[type=end_crystal,distance=0..]";
const END_CRYSTALS = 10;
const KEEP_EVIDENCE = 10;
const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 1.17 and later, including the year-based versions (26.1…), keep entities in their own files. */
function entitiesSavedApart(mc: string): boolean {
  const [major = 0, minor = 0] = mc.split(".").map(Number);
  return major > 1 || minor >= 17;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class DevSession {
  private handle!: ProvisionHandle;
  private client: DriverHandle | undefined;
  private clientStarts = 0;
  private inWorld = false;
  /** A check has run on this client process, so its mods may remember something. */
  private clientUsed = false;
  private boots = 0;
  private lastExit: string | undefined;
  private clean = false;
  /** Every probe's value on the loaded build's first clean boot; undefined when that boot can't be compared with. */
  private baseline: string | undefined;
  private loadedClient: LoadedArtifact[] = [];
  private loadedServer: LoadedArtifact[] = [];
  private lease: { pid: number } | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private serverPidListener: ((pid: number) => void) | undefined;
  private readonly timings: TimingRecord[] = [];

  constructor(private readonly opts: DevSessionOptions) {}

  private get server(): NonNullable<ProvisionHandle["server"]> {
    return this.handle.server!;
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  private record(op: string, parts: Record<string, number>): void {
    this.timings.push({ op, at: new Date().toISOString(), parts });
    if (this.timings.length > 200) this.timings.shift();
  }

  /** One operation at a time: a restart must never overlap a reset. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async start(): Promise<void> {
    const t0 = Date.now();
    this.handle = await this.opts.provision();
    try {
      if (!this.handle.server) throw new Error("this target's provisioner cannot restart its server");
      this.boots = 1;
      this.loadedServer = this.server.installed.map((a) => ({ side: "server", kind: a.kind, source: a.source, loaded: hashJar(a.dest)! }));
      this.server.control.onUnexpectedExit((code) => {
        this.lastExit = `the server exited by itself (code ${code ?? "?"})`;
        this.inWorld = false;
        this.log(this.lastExit);
      });
      const t1 = Date.now();
      await this.captureBaseline();
      if (this.opts.startClient) await this.launchClient();
      this.record("start", { server: t1 - t0, ...(this.client ? { client: Date.now() - t1 } : {}) });
    } catch (err) {
      await this.teardown();
      throw err;
    }
  }

  private async launchClient(): Promise<void> {
    const loaded = (this.opts.clientJars ?? []).map((jar): LoadedArtifact => {
      const hash = hashJar(jar.source);
      if (!hash) throw new Error(`client jar not found: ${jar.source}`);
      return { side: "client", kind: jar.kind, source: jar.source, loaded: hash };
    });
    this.client = await this.opts.startClient!();
    this.loadedClient = loaded;
    this.clientStarts++;
    this.clientUsed = false;
    this.inWorld = false;
  }

  /** Told the server's pid after every boot, so a crashed session's server can still be found. */
  onServerPid(listener: (pid: number) => void): void {
    this.serverPidListener = listener;
  }

  // ── what is known about the state ─────────────────────────────────────────

  /** Run `body` on an MCTP session with the server agent; undefined when there is no agent. */
  private async withAgent<T>(body: (session: Session) => Promise<T>): Promise<T | undefined> {
    const agent = this.handle.agents?.[0];
    if (!agent) return undefined;
    return this.withSession(agent.url, body, agent.token);
  }

  private async withSession<T>(url: string, body: (session: Session) => Promise<T>, token?: string): Promise<T> {
    const client = new MctpClient();
    const session = new Session(client);
    try {
      await client.connect(url);
      await session.create({
        protocolVersion: PROTOCOL_VERSION,
        requiredCapabilities: [],
        optionalCapabilities: ["worldTruth", "pluginState", "fixtures"],
        ...(token ? { auth: { token } } : {}),
      });
      return await body(session);
    } finally {
      await session.close("dev session");
      await client.close().catch(() => {});
    }
  }

  /** Every probe's value now. */
  private async readProbes(): Promise<string> {
    const state = await this.withAgent(async (session) => {
      const values: unknown[] = [];
      for (const probe of this.opts.probes) {
        if (probe.block) {
          const { block } = await session.call<{ block: { type: string } }>("truth.getWorldBlock", { ...probe.block });
          values.push(block.type);
        } else {
          const { value } = await session.call<{ value?: unknown }>("truth.assertPluginState", {
            query: probe.query,
            ...(probe.plugin ? { plugin: probe.plugin } : {}),
            ...(probe.args ? { args: probe.args } : {}),
          });
          values.push(value ?? null);
        }
      }
      return canonical(values);
    });
    if (state === undefined) throw new Error("no server agent to read them through");
    return state;
  }

  private async runResetFixtures(): Promise<void> {
    const fixtures = this.opts.reset ?? [];
    if (!fixtures.length) return;
    const ran = await this.withAgent(async (session) => {
      for (const { fixture, args } of fixtures) {
        await session.call("fixture.set", { fixture, ...(args ? { args } : {}) }).catch((err: unknown) => {
          throw new Error(`the reset fixture ${fixture} failed: ${errorText(err)}`);
        });
      }
      return true;
    });
    if (!ran) throw new Error("no server agent to run the reset fixtures");
  }

  /** How many loaded entities match, in every world. MCTP can only read them around a point. */
  private async countEntities(condition: string): Promise<number> {
    const answer = this.server.control.waitForLog(/Test (?:failed|passed, count: (\d+))/, 5000);
    this.server.control.command(`execute ${condition}`);
    const match = await answer;
    if (!match) throw new Error("the server did not say how many entities it has");
    return Number(match[1] ?? 0);
  }

  /** Write every world to disk, and list the chunks that have entities there: unloaded ones exist nowhere else. */
  private async storedEntities(): Promise<string[]> {
    const saved = this.server.control.waitForLog(/Saved the (?:game|world)/, 15_000);
    this.server.control.command("save-all flush");
    if (!(await saved)) throw new Error("the server did not confirm that it saved its worlds");
    return storedEntityChunks(this.server.instanceDir);
  }

  /**
   * Read the probes on a server that just booted clean. The first boot of a build sets what
   * clean means; a later one must read the same, or the restore missed something. Resolves why
   * the boot can't be called clean, or undefined.
   */
  private async captureBaseline(): Promise<string | undefined> {
    this.clean = true;
    if (!this.opts.probes.length) return undefined;
    try {
      const probes = await this.readProbes();
      if (this.baseline !== undefined) {
        if (probes === this.baseline) return undefined;
        this.clean = false;
        return `after a clean restart the probes read ${probes}, the first clean boot read ${this.baseline}`;
      }
      // An in-place reset removes every entity, so a world that starts with some always restarts.
      let entities = await this.countEntities(LOOSE);
      // With spawn-animals=false the server drops the animals its new chunks came with, over the first ticks.
      for (const until = Date.now() + 3000; entities > 0 && Date.now() < until; entities = await this.countEntities(LOOSE)) await sleep(250);
      if (entities === 0) this.baseline = probes;
      else {
        // Names each one and where it is, in the server's log.
        this.server.control.command(`execute ${LOOSE.replace("if entity", "as")} run data get entity @s Pos`);
        this.log(`the clean world already has ${entities} entities (named in the server log): every reset will restart the server`);
      }
    } catch (err) {
      if (this.baseline !== undefined) {
        this.clean = false;
        return `the probes could not be read after a clean restart: ${errorText(err)}`;
      }
      this.log(`the probes could not be read on a clean boot (${errorText(err)}): every reset will restart the server`);
    }
    return undefined;
  }

  private async playersOnline(): Promise<number | undefined> {
    const answer = this.server.control.waitForLog(/There are (\d+)(?: of a max|\/)/, 5000);
    this.server.control.command("list");
    const match = await answer;
    return match ? Number(match[1]) : undefined;
  }

  private async untilPlayers(wanted: (n: number) => boolean, timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const n = await this.playersOnline();
      if (n !== undefined && wanted(n)) return true;
      if (Date.now() > until) return false;
      await sleep(200);
    }
  }

  // ── resets ────────────────────────────────────────────────────────────────

  /** Remove what a check left, without a restart. Resolves why it can't be trusted, or undefined when it can. */
  private async resetInPlace(): Promise<string | undefined> {
    if (!this.opts.probes.length) return "the target declares no dev.probes, so plugin state can't be checked";
    // Before 1.17 entities are saved inside the terrain files, where leftovers can't be told apart.
    if (!entitiesSavedApart(this.opts.mc)) return `Minecraft ${this.opts.mc} doesn't save entities apart from terrain, so leftovers can't be ruled out`;
    if (this.baseline === undefined) return "the clean boot's probes are not known";
    if (this.client && this.inWorld) {
      await this.withSession(this.client.url, (session) => session.call("world.leave", {}));
      this.inWorld = false;
    }
    if (!(await this.untilPlayers((n) => n === 0, 10_000))) return "a player is still online";
    // Before the entities go: putting blocks back can drop items.
    await this.runResetFixtures();
    // More than once: a dying mob or container drops what it held.
    let entities = await this.countEntities(LOOSE);
    for (let i = 0; i < 4 && entities > 0; i++) {
      this.server.control.command(LOOSE.replace("if entity", "kill"));
      await sleep(100);
      entities = await this.countEntities(LOOSE);
    }
    if (entities > 0) return `${entities} entities are left`;
    // The End loads whenever it likes, so its crystals can be all there, none, or for a moment some.
    const outside = (await this.countEntities(CRYSTALS)) - (await this.countEntities(CRYSTALS_IN_END));
    if (outside > 0) return `${outside} end crystal(s) outside the End`;
    let inEnd = await this.countEntities(CRYSTALS_IN_END);
    for (let i = 0; i < 10 && inEnd !== 0 && inEnd !== END_CRYSTALS; i++) {
      await sleep(200);
      inEnd = await this.countEntities(CRYSTALS_IN_END);
    }
    if (inEnd !== 0 && inEnd !== END_CRYSTALS) return `the End has ${inEnd} crystals, a new one has ${END_CRYSTALS}`;
    const stored = await this.storedEntities();
    if (stored.length > 0) return `${stored.length} unloaded chunk(s) hold entities`;
    if (!clearPlayerData(join(this.server.instanceDir, this.opts.levelName))) return "the world's player data was not found";
    const probes = await this.readProbes();
    if (probes !== this.baseline) return `the probes read ${probes}, a clean boot read ${this.baseline}`;
    return undefined;
  }

  private saveEvidence(): void {
    const logs = join(this.server.instanceDir, "logs");
    if (!existsSync(logs)) return;
    const root = this.opts.evidenceDir;
    mkdirSync(root, { recursive: true });
    cpSync(logs, join(root, new Date().toISOString().replace(/[:.]/g, "-")), { recursive: true });
    for (const old of readdirSync(root).sort().slice(0, -KEEP_EVIDENCE)) reliableRemove(join(root, old));
  }

  /** Copy the jars on disk into the stopped server and its clean copy, and check what landed. */
  private installServerJars(): void {
    const base = baselineDirFor(this.server.instanceDir);
    this.loadedServer = this.server.installed.map((a) => {
      cpSync(a.source, a.dest);
      cpSync(a.source, a.dest.replace(this.server.instanceDir, base));
      const loaded = hashJar(a.dest);
      if (!loaded) throw new Error(`could not install ${a.source}`);
      return { side: "server", kind: a.kind, source: a.source, loaded };
    });
  }

  /** Boot again from the clean copy; with `install`, on the jars that are on disk now. */
  private async bootClean(install: boolean): Promise<{ parts: Record<string, number>; bootErrors: string[]; cleanStop: boolean; drift?: string }> {
    this.saveEvidence();
    this.clean = false;
    this.inWorld = false;
    let logFrom = 0;
    const t = await this.server.control.restart(() => {
      restoreBaseline(this.server.instanceDir);
      if (install) {
        this.installServerJars();
        this.baseline = undefined;
      }
      logFrom = this.logSize();
    });
    this.boots++;
    this.lastExit = undefined;
    if (this.server.control.pid !== undefined) this.serverPidListener?.(this.server.control.pid);
    const bootErrors = this.bootErrorsSince(logFrom);
    const drift = await this.captureBaseline();
    return { parts: { stop: t.stopMs, restore: t.betweenMs, boot: t.bootMs }, bootErrors, cleanStop: t.cleanStop, ...(drift ? { drift } : {}) };
  }

  private logSize(): number {
    const path = this.handle.logPath;
    return path && existsSync(path) ? statSync(path).size : 0;
  }

  private bootErrorsSince(offset: number): string[] {
    const path = this.handle.logPath;
    if (!path || !existsSync(path)) return [];
    return [...new Set(readFileSync(path).subarray(offset).toString("utf8").match(BOOT_ERROR) ?? [])];
  }

  /** Bring the server to a known state before a check, by the cheapest way that can be verified. */
  private async toKnownState(mode: ResetMode): Promise<ResetOutcome> {
    const t0 = Date.now();
    const done = (action: ResetOutcome["action"], verified: boolean, reason: string): ResetOutcome => {
      const ms = Date.now() - t0;
      if (action !== "none") this.record(`reset:${action}`, { total: ms });
      const kept = this.clientUsed ? "; the client kept running, so its mods keep what they remember" : "";
      return { action, verified, reason: reason + kept, ms };
    };
    if (this.server.control.running) {
      if (this.clean) return done("none", true, "nothing has run since a clean boot");
      if (mode === "none") return done("none", false, "resets are off: the server is as the last check left it");
    }
    let why = this.server.control.running ? "asked for" : `the server was down${this.lastExit ? ` (${this.lastExit})` : ""}`;
    if (this.server.control.running && mode === "auto") {
      const problem = await this.resetInPlace().catch((err: unknown) => errorText(err));
      if (problem === undefined) {
        this.clean = true;
        return done("in-place", true, `${this.opts.probes.length} probe(s) match a clean boot, loose entities and player data are gone; other blocks were not compared`);
      }
      why = problem;
    }
    const { bootErrors, drift } = await this.bootClean(false);
    // Nothing can look into a client mod's memory. Asked for a clean state, only a new process will do.
    if (mode === "clean" && this.clientUsed) await this.restartClient();
    const problems = [...bootErrors, ...(drift ? [drift] : [])];
    return done("clean-restart", problems.length === 0, [why, ...problems].join("; "));
  }

  // ── commands ──────────────────────────────────────────────────────────────

  private refuseWhileTesting(): void {
    if (this.lease && !pidAlive(this.lease.pid)) this.lease = undefined;
    if (this.lease) throw new DevRefusal(`checks are running on this session (pid ${this.lease.pid})`);
  }

  /** Take the session for a test run. One at a time; a dead run's hold is dropped. */
  beginTests(pid: number): void {
    this.refuseWhileTesting();
    this.lease = { pid };
  }

  endTests(pid: number): void {
    if (this.lease?.pid === pid) this.lease = undefined;
  }

  get testing(): boolean {
    if (this.lease && !pidAlive(this.lease.pid)) this.lease = undefined;
    return this.lease !== undefined;
  }

  /** Before one check: a known state, which the check then uses up. */
  prepare(mode: ResetMode): Promise<ResetOutcome> {
    return this.exclusive(async () => {
      if (!this.lease) throw new DevRefusal("no test run holds this session");
      if (this.opts.startClient && !this.clientRunning) await this.restartClient();
      const outcome = await this.toKnownState(mode);
      this.clean = false;
      // The check's own join puts a rendered client in the world, and it stays there afterwards.
      if (this.client) {
        this.inWorld = true;
        this.clientUsed = true;
      }
      return outcome;
    });
  }

  reset(clean: boolean): Promise<ResetOutcome> {
    return this.exclusive(async () => {
      this.refuseWhileTesting();
      const outcome = await this.toKnownState(clean ? "clean" : "auto");
      await this.rejoin();
      return outcome;
    });
  }

  private get clientRunning(): boolean {
    const pid = this.client?.pid?.();
    return this.client !== undefined && (pid === undefined || pidAlive(pid));
  }

  private async restartClient(): Promise<void> {
    await this.client?.stop().catch(() => {});
    this.client = undefined;
    await this.launchClient();
  }

  /** Put the rendered client back in the world. True once the server counts it. */
  private async rejoin(): Promise<boolean> {
    if (!this.client || !this.server.control.running) return false;
    await this.withSession(this.client.url, (session) =>
      session.call("world.join", { host: this.handle.host, port: this.handle.port, username: this.opts.username, auth: "offline" }),
    );
    this.inWorld = await this.untilPlayers((n) => n > 0, 15_000);
    // The world has had a player in it: no longer a clean boot's.
    this.clean = false;
    return this.inWorld;
  }

  reconnect(): Promise<boolean> {
    return this.exclusive(async () => {
      this.refuseWhileTesting();
      if (!this.client) throw new DevRefusal("this target has no rendered client; a headless player joins with each check");
      return this.rejoin();
    });
  }

  private staleOn(side: Side): string[] {
    return (side === "server" ? this.loadedServer : this.loadedClient)
      .filter((a) => hashJar(a.source) !== a.loaded)
      .map((a) => a.source);
  }

  /** Load what was built: restart the side(s) whose jars changed, and nothing when none did. */
  apply(built: Record<string, number> = {}): Promise<RestartOutcome> {
    return this.exclusive(async () => {
      this.refuseWhileTesting();
      const server = this.staleOn("server");
      const client = this.staleOn("client");
      const serverDown = !this.server.control.running;
      const clientDown = this.opts.startClient !== undefined && !this.clientRunning;
      const missing = [...server, ...client].filter((source) => hashJar(source) === undefined);
      if (missing.length) throw new DevRefusal(`not built: ${missing.join(", ")}; the session still runs the previous build`);
      return this.restartSides(server.length > 0 || serverDown, client.length > 0 || clientDown, [...new Set([...server, ...client])], built, "apply");
    });
  }

  restart(side: Side | "both"): Promise<RestartOutcome> {
    return this.exclusive(async () => {
      this.refuseWhileTesting();
      if (side !== "server" && !this.opts.startClient) throw new DevRefusal("this target has no rendered client");
      return this.restartSides(side !== "client", side !== "server", [], {}, "restart");
    });
  }

  private async restartSides(server: boolean, client: boolean, changed: string[], built: Record<string, number>, op: string): Promise<RestartOutcome> {
    const timings: Record<string, number> = { ...built };
    if (!server && !client) {
      return { action: "none", reason: "every loaded jar is the one on disk", changed, timings, bootErrors: [] };
    }
    let bootErrors: string[] = [];
    let cleanStop: boolean | undefined;
    if (server) {
      const booted = await this.bootClean(true);
      Object.assign(timings, booted.parts);
      bootErrors = booted.bootErrors;
      cleanStop = booted.cleanStop;
    }
    if (client) {
      const t = Date.now();
      await this.restartClient();
      timings["client"] = Date.now() - t;
    }
    let rejoined: boolean | undefined;
    if (this.client) {
      const t = Date.now();
      rejoined = await this.rejoin();
      timings["rejoin"] = Date.now() - t;
    }
    this.record(op, timings);
    const action = server && client ? "both" : server ? "server" : "client";
    const names = changed.map((c) => basename(c)).join(", ");
    return {
      action,
      reason: changed.length ? `${names} changed on the ${action === "both" ? "server and the client" : action}` : op === "apply" ? `the ${action === "both" ? "server and the client were" : `${action} was`} down` : "asked for",
      changed,
      timings,
      bootErrors,
      ...(rejoined !== undefined ? { rejoined } : {}),
      ...(cleanStop !== undefined ? { cleanStop } : {}),
    };
  }

  status(): DevStatus {
    const { control, instanceDir } = this.server;
    const clientPid = this.client?.pid?.();
    return {
      target: this.opts.target,
      server: {
        running: control.running,
        ...(control.pid !== undefined ? { pid: control.pid } : {}),
        host: this.handle.host,
        port: this.handle.port,
        boots: this.boots,
        ...(this.handle.logPath ? { logPath: this.handle.logPath } : {}),
        instanceDir,
        ...(this.lastExit ? { lastExit: this.lastExit } : {}),
      },
      ...(this.opts.startClient
        ? {
            client: {
              running: this.clientRunning,
              ...(clientPid !== undefined ? { pid: clientPid } : {}),
              ...(this.client ? { url: this.client.url } : {}),
              ...(this.client?.logPath?.() ? { logPath: this.client.logPath()! } : {}),
              starts: this.clientStarts,
              inWorld: this.inWorld,
            },
          }
        : {}),
      agents: this.handle.agents ?? [],
      artifacts: [...this.loadedServer, ...this.loadedClient].map((a) => ({ ...a, stale: hashJar(a.source) !== a.loaded })),
      state: this.clean ? "clean" : "used",
      probes: this.opts.probes.length,
      testing: this.testing,
      timings: this.timings,
    };
  }

  stop(): Promise<void> {
    return this.exclusive(() => this.teardown());
  }

  private async teardown(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.client?.stop().catch((err: unknown) => this.log(`client teardown: ${errorText(err)}`));
    await this.handle.stop();
    await this.handle.cleanup?.(false);
    if (this.handle.server) reliableRemove(baselineDirFor(this.handle.server.instanceDir));
  }
}
