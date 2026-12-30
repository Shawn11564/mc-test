#!/usr/bin/env node
/**
 * Time from an edit to a verified result, for a real project: a fresh `mc-test run` against a
 * dev session's server restart. Every round makes one new edit per way, so each result proves
 * its own build, and the ways alternate so a warming Gradle or disk favors neither.
 * With `--hot-swap` (the target needs `dev.hotSwap`) a third way loads the edit into the running
 * JVM; a round that restarted instead ends the measurement.
 *
 * Run it in a DISPOSABLE COPY of the project: it edits a source file and puts it back at the end.
 *
 *   cd <project copy> && node <mc-test>/tests/e2e/measure-dev-session.mjs --target <id> \
 *     --build "./gradlew shadowJar" --file <source> --text "<text in it that a check asserts>" \
 *     --check <step file that asserts the text> [--rounds 5] [--matrix mc-test.yml] [--hot-swap]
 *
 * Writes medians and every sample to `.mc-test/measure-dev-session.json`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../packages/runner/dist/cli.js", import.meta.url));
const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  if (at > 0) return process.argv[at + 1];
  if (fallback === undefined) throw new Error(`--${name} is required`);
  return fallback;
};
const [target, build, file, text, check] = ["target", "build", "file", "text", "check"].map((n) => arg(n));
const hotSwap = process.argv.includes("--hot-swap");
const rounds = Number(arg("rounds", "5"));
const where = ["--target", target, "--matrix", arg("matrix", "mc-test.yml")];
const [source, steps] = [readFileSync(file, "utf8"), readFileSync(check, "utf8")];
if (!source.includes(text) || !steps.includes(text)) throw new Error(`both files must contain ${JSON.stringify(text)}`);
const edited = join(".mc-test", "measure.mctest.yml");

function sh(argv, shell = false) {
  const t = Date.now();
  const r = shell ? spawnSync(argv, { shell: true, encoding: "utf8" }) : spawnSync(process.execPath, [CLI, ...argv], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`exit ${r.status} from ${argv}\n${(r.stdout + r.stderr).slice(-3000)}`);
  return { ms: Date.now() - t, out: r.stdout };
}
/** A check, tried again when it fails: only a passing one is timed, and every failure is reported. */
const failed = { fresh: 0, session: 0, "hot swap": 0 };
function passing(way, argv) {
  for (let attempt = 1; ; attempt++) {
    try {
      return sh(argv);
    } catch (err) {
      failed[way]++;
      if (attempt === 3) throw err;
      console.log(`a ${way} check failed: ${/→ failure: .*/.exec(err.message)?.[0] ?? err.message.slice(0, 200)}`);
    }
  }
}
/** One new text in the source, and a check that only passes on a build that has it. */
function edit(tag) {
  const now = `${text} [${tag}]`;
  writeFileSync(file, source.replaceAll(text, () => now));
  writeFileSync(edited, steps.replaceAll(text, () => now));
}
const EVENTS = join(".mc-test", "measure-events.ndjson");
/** How long the case took, split at its first step, which is the join. */
function caseParts(out) {
  const { ms } = JSON.parse(readFileSync(join(out, "results.json"), "utf8")).cases[0];
  const join1 = readFileSync(EVENTS, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((e) => e.type === "step-pass").ms;
  return { all: ms, parts: { join: join1, "setup and checks": ms - join1 } };
}

const samples = { fresh: [], session: [], ...(hotSwap ? { "hot swap": [] } : {}) };
sh(["dev", "start", ...where, "--session", "measure"]);
try {
  for (let i = 1; i <= rounds; i++) {
    edit(`fresh ${i}`);
    const out = join(".mc-test", "measure-report");
    const built = sh(build, true);
    const run = passing("fresh", ["run", edited, ...where, "--out", out, "--events", EVENTS]);
    const freshCase = caseParts(out);
    samples.fresh.push({ total: built.ms + run.ms, build: built.ms, "server and overhead": run.ms - freshCase.all, ...freshCase.parts });

    for (const way of hotSwap ? ["session", "hot swap"] : ["session"]) {
      edit(`${way} ${i}`);
      const applied = sh(["dev", "apply", "--session", "measure", "--build", build, ...(way === "session" ? ["--restart"] : [])]);
      if ((way === "hot swap") !== applied.out.includes("Hot-swapped")) throw new Error(`not what ${way} measures:\n${applied.out}`);
      const test = passing(way, ["dev", "test", edited, "--session", "measure", "--out", out, "--events", EVENTS]);
      const { parts } = JSON.parse(sh(["dev", "status", "--json", "--session", "measure"]).out).timings.filter((t) => t.op === "apply" || t.op === "hot-swap").at(-1);
      const live = caseParts(out);
      samples[way].push({ total: applied.ms + test.ms, "server and overhead": applied.ms + test.ms - parts.build - live.all, ...live.parts, ...parts });
    }
    console.log(`round ${i}: ${Object.entries(samples).map(([way, list]) => `${way} ${(list.at(-1).total / 1000).toFixed(1)}s`).join(", ")}`);
  }
  // The same check again without an edit, which is what most of a working hour is.
  samples["repeat fresh"] = [];
  samples["repeat session"] = [];
  for (let i = 1; i <= rounds; i++) {
    samples["repeat fresh"].push({ total: passing("fresh", ["run", edited, ...where, "--out", join(".mc-test", "measure-report")]).ms });
    samples["repeat session"].push({ total: passing("session", ["dev", "test", edited, "--session", "measure", "--out", join(".mc-test", "measure-report")]).ms });
  }
} finally {
  writeFileSync(file, source);
  sh(["dev", "stop", "--session", "measure"]);
}
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const medians = Object.fromEntries(
  Object.entries(samples).map(([way, list]) => [way, Object.fromEntries(Object.keys(list[0]).map((part) => [part, median(list.map((s) => s[part]))]))]),
);
writeFileSync(join(".mc-test", "measure-dev-session.json"), JSON.stringify({ target, rounds, failed, medians, samples }, null, 2));
console.log(JSON.stringify({ failed, medians }, null, 1));
console.log(Object.entries(samples).map(([way, list]) => `${way}: ${list.map((s) => (s.total / 1000).toFixed(1)).join(" ")}`).join("\n"));
