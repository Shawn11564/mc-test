#!/usr/bin/env node
/** Real JaCoCo TCP capture: two compiled builds into the SAME report folder must never mix hits. */
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { resolveJacoco, TargetCoverage } from "../../packages/runner/dist/coverage/Coverage.js";

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "mc-test-coverage-reset-"));
const source = join(root, "CoverageResetFixture.java"), output = join(root, "report");
const jars = await resolveJacoco(join(homedir(), ".mc-test", "cache"));
const java = process.env.MC_TEST_JAVA ?? "java";
const env = { ...process.env }; delete env.JAVA_TOOL_OPTIONS;
for (const version of [1, 2]) {
  writeFileSync(source, `class CoverageResetFixture {
  public static void main(String[] args) throws Exception {
    System.out.println("READY");
    System.in.read();
    System.out.println("HIT-${version}");
    System.in.read();
  }
}\n`);
  const coverage = new TargetCoverage("fixture", output, { includes: ["CoverageResetFixture"] }, jars, java);
  const capture = await coverage.newBoot();
  const child = spawn(java, [capture.jvmArg, source], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code)); });
  async function marker(text) {
    const deadline = Date.now() + 15000;
    while (!stdout.includes(text)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Fixture did not reach ${text}: ${stdout}\n${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  try {
    await marker("READY"); await coverage.afterBoot(capture);
    child.stdin.write("a"); await marker(`HIT-${version}`);
    await coverage.afterCase(capture, "same-case");
    await coverage.beforeStop(capture);
    child.stdin.end("b"); assert.equal(await exited, 0);
  } finally { if (child.exitCode === null) { child.kill(); await exited; } capture.release(); }
  const measured = await coverage.report(root);
  assert.deepEqual(measured.target.mismatches, [], `Build ${version} inherited execution data from an earlier build`);
  assert(measured.target.lines.covered > 0, "The fixture produced no actual JaCoCo hits");
  assert(measured.cases.get("same-case"), "Per-case capture missing");
  console.log(`PASS: build ${version} has actual coverage and no stale class IDs`);
}
console.log("PASS: real JaCoCo dump/reset/merge isolates reused report directories");
