/**
 * Per-case code coverage (commandcenter spec/50 §3.2, §4.3): the JaCoCo agent on
 * the server JVM, dumped and reset after boot, after every case and at teardown,
 * so each case has its own `.exec`; reported against the classes JaCoCo
 * instrumented (`classdumpdir`).
 *
 * Why `classdumpdir` and not the jar: a loader can rewrite a class before JaCoCo
 * sees it (Fabric strips `@Environment(CLIENT)` members on a server; mixins edit
 * their targets), and then the jar's bytes no longer match the execution data —
 * JaCoCo silently reads that class as not run, a false red. The dump holds the
 * bytes that actually ran, so every loaded class matches. Classes that never
 * loaded come from the deployed jars (they have no data to mismatch), so gaps
 * show as gaps instead of vanishing; a class annotated `@Mixin` is reported n/a,
 * never as uncovered (its body runs inside the class it targets).
 *
 * The agent rides on the provisioner's `jvmArgs`; each boot gets its own
 * loopback port and dump folder, so `--concurrency > 1` boots never collide.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveArtifact } from "../provision/sources.js";
import { leasePort, type PortLease } from "@mc-test/port-lease";

const run = promisify(execFile);

/** JaCoCo CLI dump AND merge append by default. Stage a new file and publish it atomically. */
async function replaceExecutionFile(java: string, args: string[], destination: string): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.part`;
  try {
    await run(java, [...args, "--destfile", temporary], { env: withoutToolOptions(), maxBuffer: 16 << 20 });
    renameSync(temporary, destination);
  } finally { rmSync(temporary, { force: true }); }
}

export const JACOCO_VERSION = "0.8.12";
const JACOCO = {
  agent: {
    url: `https://repo1.maven.org/maven2/org/jacoco/org.jacoco.agent/${JACOCO_VERSION}/org.jacoco.agent-${JACOCO_VERSION}-runtime.jar`,
    sha256: "115e8e6e6593ca3a9892dfef695df4d487c706e59e71e64dc0ab95716ee02622",
  },
  cli: {
    url: `https://repo1.maven.org/maven2/org/jacoco/org.jacoco.cli/${JACOCO_VERSION}/org.jacoco.cli-${JACOCO_VERSION}-nodeps.jar`,
    sha256: "594c01125b84864a7fc5a9efab19b71b7de36b27346863f6d7cd0cd45400ceb0",
  },
};

/** A target's coverage settings (`coverage:` in mc-test.yml, or `--coverage`). */
export interface CoverageSettings {
  /** JaCoCo class patterns, e.g. `dev.mrshawn.mapfactions.*` (`*` any characters, `?` one). */
  includes: string[];
  /** Classes left out even when included: test code (`dev.mrshawn.mapfactions.gametest.*`), generated code. */
  excludes?: string[];
}

export interface JacocoJars {
  agentJar: string;
  cliJar: string;
}

/** The JaCoCo agent and CLI, downloaded once into the cache and checked against their pinned sha256. */
export async function resolveJacoco(cacheDir: string): Promise<JacocoJars> {
  const dir = join(cacheDir, "jacoco");
  return {
    agentJar: await resolveArtifact(JACOCO.agent, dir),
    cliJar: await resolveArtifact(JACOCO.cli, dir),
  };
}

/** The runner's JaCoCo helpers (single-file Java programs run on JaCoCo's own CLI jar), shipped beside `dist`. */
export function jacocoResource(name: "CoverageReport.java" | "RekeyExec.java"): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "resources", "jacoco", name);
}

/** A file name for a case id: `org.membership.leader-only@neoforge-1.21.1` → `org.membership.leader-only_neoforge-1.21.1`. */
export function execNameOf(caseId: string): string {
  return caseId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/_+$/, "");
}


/** One server boot's capture: its agent option, and dumps from its tcpserver. */
export class CoverageCapture {
  private constructor(
    readonly name: string,
    readonly dir: string,
    readonly classdump: string,
    readonly port: number,
    private readonly includes: string[],
    private readonly jars: JacocoJars,
    private readonly javaPath: string,
    private readonly excludes: string[] = [],
    private readonly lease?: PortLease,
  ) {}

  static async start(opts: {
    name: string;
    dir: string;
    includes: string[];
    excludes?: string[];
    jars: JacocoJars;
    javaPath: string;
  }): Promise<CoverageCapture> {
    const lease = await leasePort({ from: 6300, to: 6499 });
    let classdump: string;
    try {
      mkdirSync(opts.dir, { recursive: true });
      classdump = join(mkdtempSync(join(opts.dir, `${opts.name}-`)), "classdump");
      mkdirSync(classdump, { recursive: true });
    }
    catch (error) { lease.release(); throw error; }
    return new CoverageCapture(opts.name, opts.dir, classdump, lease.port, opts.includes, opts.jars, opts.javaPath, opts.excludes ?? [], lease);
  }

  /** The `-javaagent:` option the server JVM starts with. */
  get jvmArg(): string {
    return (
      `-javaagent:${this.jars.agentJar}=output=tcpserver,address=127.0.0.1,port=${this.port},` +
      `includes=${this.includes.join(":")},${this.excludes.length ? `excludes=${this.excludes.join(":")},` : ""}classdumpdir=${this.classdump}`
    );
  }

  /**
   * Write the hits since the last dump to `<dir>/<file>.exec` and reset them, so
   * the next dump holds only what ran after this one. Undefined (and a warning)
   * when the server's agent can't be reached: a lost dump must not fail a run.
   */
  async dump(file: string): Promise<string | undefined> {
    const dest = join(this.dir, `${file}.exec`);
    try {
      await replaceExecutionFile(
        this.javaPath,
        ["-jar", this.jars.cliJar, "dump", "--address", "127.0.0.1", "--port", String(this.port), "--reset", "--quiet"],
        dest,
      );
      return dest;
    } catch (err) {
      console.warn(`  ⚠ coverage dump '${file}' failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      return undefined;
    }
  }

  release(): void {
    this.lease?.release();
  }
}

/** The JaCoCo CLI must not pick up an agent meant for a server through JAVA_TOOL_OPTIONS. */
function withoutToolOptions(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["JAVA_TOOL_OPTIONS"];
  return env;
}

/** One case's coverage in results.json: its `.exec` and the lines it ran, per source file. */
export interface CaseCoverage {
  exec: string;
  lines: Record<string, number[]>;
}

/** One target's coverage in results.json (`coverage[]`). */
export interface TargetCoverageReport {
  target: string;
  tool: string;
  includes: string[];
  /** Left out even when included (test code). */
  excludes?: string[];
  /** Every dump of the run merged: what the whole run executed. */
  exec: string;
  classdump: string[];
  /** Lines with code vs lines any case (or boot) ran, mixin sources excluded. */
  lines: { total: number; covered: number };
  /** Per source file (`package/File.java`): its lines with code, and the ones the run executed. */
  files: Record<string, { lines: number[]; covered: number[] }>;
  /** Sources of `@Mixin` classes: their bodies run inside the classes they target, so they can't be attributed. */
  na: string[];
  /** Classes whose execution data didn't match the bytes reported against (should be none: a false red if any). */
  mismatches: string[];
}

interface HelperOutput {
  classes: { dumped: number; jar: number; mixins: number };
  na: string[];
  files: Record<string, number[]>;
  execs: Record<string, { covered: Record<string, number[]>; mismatches: string[] }>;
}

/**
 * Everything one target's coverage produced in a run: its boots (a target can
 * boot more than once — one per step file, or per environment group), the case
 * each `.exec` belongs to, and the jars the classes that never loaded come from.
 */
export class TargetCoverage {
  private readonly boots: CoverageCapture[] = [];
  private readonly execs = new Map<string, string>();
  private readonly sutJars = new Set<string>();
  private bootCount = 0;

  constructor(
    readonly target: string,
    readonly dir: string,
    readonly settings: CoverageSettings,
    private readonly jars: JacocoJars,
    private readonly javaPath: string,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** The deployed jars a never-loaded class may come from (SUT mods/plugins, agents; nested jars are read too). */
  addJars(paths: string[]): void {
    for (const p of paths) if (existsSync(p)) this.sutJars.add(p);
  }

  async newBoot(): Promise<CoverageCapture> {
    const capture = await CoverageCapture.start({
      name: `boot-${++this.bootCount}`,
      dir: this.dir,
      includes: this.settings.includes,
      ...(this.settings.excludes?.length ? { excludes: this.settings.excludes } : {}),
      jars: this.jars,
      javaPath: this.javaPath,
    });
    this.boots.push(capture);
    return capture;
  }

  /** Dump the boot's own hits (startup, before any case). */
  async afterBoot(capture: CoverageCapture): Promise<void> {
    const exec = await capture.dump(`${capture.name}.startup`);
    if (exec) this.execs.set(`${capture.name}.startup`, exec);
  }

  /** Dump a case's hits into its own `.exec`. */
  async afterCase(capture: CoverageCapture, caseId: string): Promise<void> {
    const exec = await capture.dump(execNameOf(caseId));
    if (exec) this.execs.set(caseId, exec);
  }

  /** Dump teardown while the JVM is alive. Caller releases the capture after the JVM stops. */
  async beforeStop(capture: CoverageCapture): Promise<void> {
    const exec = await capture.dump(`${capture.name}.teardown`);
    if (exec) this.execs.set(`${capture.name}.teardown`, exec);
  }

  get hasData(): boolean {
    return this.execs.size > 0;
  }

  /**
   * Merge every dump into `all.exec` and analyze it and each case's `.exec`
   * against the class dumps (plus the jars, for never-loaded classes). Paths in
   * the report are relative to `outDir` (results.json's folder).
   */
  async report(outDir: string): Promise<{ target: TargetCoverageReport; cases: Map<string, CaseCoverage> }> {
    const all = join(this.dir, "all.exec");
    await replaceExecutionFile(this.javaPath, ["-jar", this.jars.cliJar, "merge", ...this.execs.values(), "--quiet"], all);
    const out = join(this.dir, "report.json");
    const caseIds = [...this.execs.keys()].filter((id) => !/^boot-\d+\.(startup|teardown)$/.test(id));
    const args = [
      "-cp",
      this.jars.cliJar,
      jacocoResource("CoverageReport.java"),
      "--includes",
      this.settings.includes.join(":"),
      ...(this.settings.excludes?.length ? ["--excludes", this.settings.excludes.join(":")] : []),
      ...this.boots.flatMap((b) => ["--classdump", b.classdump]),
      ...[...this.sutJars].flatMap((jar) => ["--jar", jar]),
      "--exec",
      `all=${all}`,
      ...caseIds.map((id, i) => ["--exec", `case${i}=${this.execs.get(id)!}`]).flat(),
      "--out",
      out,
    ];
    await run(this.javaPath, args, { env: withoutToolOptions(), maxBuffer: 64 << 20 });
    const helper = JSON.parse(readFileSync(out, "utf8")) as HelperOutput;
    const rel = (p: string) => relative(outDir, p).replace(/\\/g, "/");
    const whole = helper.execs["all"]!;
    const files: TargetCoverageReport["files"] = {};
    let total = 0;
    let covered = 0;
    for (const [source, lines] of Object.entries(helper.files)) {
      const hit = whole.covered[source] ?? [];
      files[source] = { lines, covered: hit };
      total += lines.length;
      covered += hit.length;
    }
    const cases = new Map<string, CaseCoverage>();
    caseIds.forEach((id, i) => {
      const entry = helper.execs[`case${i}`];
      cases.set(id, { exec: rel(this.execs.get(id)!), lines: entry?.covered ?? {} });
    });
    const mismatches = [...new Set(Object.values(helper.execs).flatMap((e) => e.mismatches))].sort();
    return {
      target: {
        target: this.target,
        tool: `jacoco ${JACOCO_VERSION}`,
        includes: this.settings.includes,
        ...(this.settings.excludes?.length ? { excludes: this.settings.excludes } : {}),
        exec: rel(all),
        classdump: this.boots.map((b) => rel(b.classdump)),
        lines: { total, covered },
        files,
        na: helper.na,
        mismatches,
      },
      cases,
    };
  }
}
