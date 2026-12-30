/**
 * Per-case code coverage (commandcenter spec/50 §4.3), the parts that need no
 * server: how the agent is put on the JVM, how case files are named, that
 * concurrent boots never share a port, that the helpers ship with the runner,
 * and that a report with coverage still validates. The real thing — JaCoCo on a
 * booted NeoForge/Fabric server, attribution per case, the loader-rewrite hazard
 * and the IntelliJ export — is `node tests/e2e/run-coverage.mjs`.
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { CoverageCapture, TargetCoverage, execNameOf, jacocoResource } from "../src/coverage/Coverage.js";
import { buildResultsReport } from "../src/index.js";
import type { TestResult } from "../src/model/result.js";

const jars = { agentJar: "C:/cache/jacoco/org.jacoco.agent-0.8.12-runtime.jar", cliJar: "C:/cache/jacoco/cli.jar" };

describe("coverage capture", () => {
  it("isolates class dumps when a report directory is reused for another run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mctest-cov-repeated-"));
    const opts = { name: "boot-1", dir, includes: ["a.*"], jars, javaPath: "java" };
    const first = await CoverageCapture.start(opts);
    first.release();
    const second = await CoverageCapture.start(opts);
    try { expect(second.classdump).not.toBe(first.classdump); }
    finally { second.release(); }
  });
  it("puts the JaCoCo agent on the JVM as a loopback tcpserver with a class dump", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mctest-cov-"));
    const capture = await CoverageCapture.start({
      name: "boot-1",
      dir,
      includes: ["dev.mrshawn.mapfactions.*", "io.mctest.*"],
      jars,
      javaPath: "java",
    });
    try {
      expect(capture.jvmArg).toBe(
        `-javaagent:${jars.agentJar}=output=tcpserver,address=127.0.0.1,port=${capture.port},` +
          `includes=dev.mrshawn.mapfactions.*:io.mctest.*,classdumpdir=${capture.classdump}`,
      );
      expect(existsSync(capture.classdump)).toBe(true);
      expect(capture.classdump.startsWith(join(dir, "boot-1-"))).toBe(true);
    } finally {
      capture.release();
    }
  });

  it("leaves out what the target excludes (test code), on the agent as JaCoCo reads it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mctest-cov-"));
    const capture = await CoverageCapture.start({
      name: "boot-1",
      dir,
      includes: ["dev.mrshawn.mapfactions.*"],
      excludes: ["dev.mrshawn.mapfactions.gametest.*"],
      jars,
      javaPath: "java",
    });
    try {
      expect(capture.jvmArg).toContain(",includes=dev.mrshawn.mapfactions.*,excludes=dev.mrshawn.mapfactions.gametest.*,classdumpdir=");
    } finally {
      capture.release();
    }
  });

  it("gives concurrent boots different ports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mctest-cov-"));
    const opts = { dir, includes: ["a.*"], jars, javaPath: "java" };
    const [a, b] = await Promise.all([
      CoverageCapture.start({ ...opts, name: "boot-1" }),
      CoverageCapture.start({ ...opts, name: "boot-2" }),
    ]);
    try {
      expect(a.port).not.toBe(b.port);
    } finally {
      a.release();
      b.release();
    }
  });

  it("names a case's .exec after its id, safely", () => {
    expect(execNameOf("org.membership.leader-only@neoforge-1.21.1")).toBe("org.membership.leader-only_neoforge-1.21.1");
    expect(execNameOf("placement[face=north,held=sign]@paper-1.21.1")).toBe("placement_face_north_held_sign_paper-1.21.1");
  });

  it("a target with no dumps has no data to report", () => {
    const coverage = new TargetCoverage("t", mkdtempSync(join(tmpdir(), "mctest-cov-")), { includes: ["a.*"] }, jars, "java");
    expect(coverage.hasData).toBe(false);
  });

  it("ships its JaCoCo helpers with the runner", () => {
    for (const name of ["CoverageReport.java", "RekeyExec.java"] as const) {
      expect(existsSync(jacocoResource(name)), name).toBe(true);
    }
  });
});

describe("results.json with coverage", () => {
  const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../schema/results.schema.json", import.meta.url)), "utf8"));

  it("validates a case's lines and a target's totals", () => {
    const result: TestResult = {
      name: "raid.start.refused",
      target: "neoforge-1.21.1",
      outcome: "passed",
      durationMs: 900,
      steps: [{ index: 0, verb: "macro", outcome: "passed", durationMs: 800 }],
      coverage: {
        exec: "coverage/neoforge-1.21.1/raid.start.refused_neoforge-1.21.1.exec",
        lines: { "dev/mrshawn/mapfactions/raid/RaidService.java": [178, 179] },
      },
    };
    const report = buildResultsReport([result], "neoforge-1.21.1", undefined, {
      coverage: [
        {
          target: "neoforge-1.21.1",
          tool: "jacoco 0.8.12",
          includes: ["dev.mrshawn.mapfactions.*"],
          exec: "coverage/neoforge-1.21.1/all.exec",
          classdump: ["coverage/neoforge-1.21.1/boot-1/classdump"],
          lines: { total: 3, covered: 2 },
          files: { "dev/mrshawn/mapfactions/raid/RaidService.java": { lines: [178, 179, 180], covered: [178, 179] } },
          na: ["dev/mrshawn/mapfactions/mixin/NoiseChunkMixin.java"],
          mismatches: [],
        },
      ],
    });
    const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
    expect(validate(report), JSON.stringify(validate.errors, null, 2)).toBe(true);
    expect(report.cases[0]!.coverage!.lines["dev/mrshawn/mapfactions/raid/RaidService.java"]).toEqual([178, 179]);
  });
});
