/**
 * A project's `mc-test/features.yml` (commandcenter spec/50 §4.1): loading it,
 * checking it (`mc-test validate-features`), and choosing what
 * `mc-test run --features` runs.
 *
 * The checks, one rule each (`FeatureProblem.rule`):
 *   - `schema`       the file has the shape `@mc-test/protocol`'s `FeaturesFile` gives it;
 *   - `unique-id`    every feature and expectation id appears once;
 *   - `id-prefix`    (warning) an expectation's id starts with its feature's;
 *   - `macro-call`   every `how: { macro, args }` and setup step names a macro that exists, with arguments that
 *                    fit — checked by the agent core's own GuideCheck binder, so the rule is the one in-game `/m` applies;
 *   - `macro-file`   the macro files themselves parse;
 *   - `mctest-file`  every `how: { mctest }` file exists and loads;
 *   - `approved`     an approved expectation says who approved it and when, and still says what it said then
 *                    (`approved.hash`, the pin); a changed one must be approved again (spec/50 D4);
 *   - `guide-box`    with guides: in each section a feature covers, every box (`- [ ]`) cites an expectation id
 *                    (`<!-- expect: id -->`), every cited id exists, and every approved expectation has a box (D5);
 *   - `told-lang`    (warning) a `told` text can be found in the lang file (copied, never paraphrased).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { Value } from "@sinclair/typebox/value";
import {
  FeaturesFile,
  howKind,
  type Expectation,
  type Feature,
  type FeaturesFile as FeaturesFileType,
  type SetupStep,
} from "@mc-test/protocol";
import { loadSteps } from "../config/loadSteps.js";

export interface FeatureProblem {
  severity: "error" | "warning";
  rule: string;
  /** `mc-test/features.yml:12` or `docs/MACRO_TEST_GUIDE.md:258`: where to fix it. */
  where: string;
  message: string;
}

export interface LoadedFeatures {
  path: string;
  /** The project root: the folder that holds `mc-test/` (paths in the file are relative to it). */
  root: string;
  file: FeaturesFileType;
  /** The 1-based line each id is declared on, for problem locations. */
  lines: Map<string, number>;
}

/** The project root for a features file: the parent of `mc-test/`, else the file's own folder. */
export function featuresRoot(path: string): string {
  const dir = dirname(resolve(path));
  return basename(dir) === "mc-test" ? dirname(dir) : dir;
}

/** Where a project keeps its features file by default. */
export function defaultFeaturesPath(cwd = process.cwd()): string {
  return join(cwd, "mc-test", "features.yml");
}

/**
 * Read and parse a features file. Throws only when it can't be read or isn't
 * YAML; a file of the wrong shape loads and is reported by `validateFeatures`.
 */
export function loadFeatures(path: string): LoadedFeatures {
  const abs = resolve(path);
  const text = readFileSync(abs, "utf8");
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    throw new Error(`${abs}: not valid YAML — ${err instanceof Error ? err.message : String(err)}`);
  }
  const lines = new Map<string, number>();
  text.split(/\r?\n/).forEach((line, i) => {
    // `id: x` on its own line, or inside a flow mapping (`- { id: x, … }`).
    const m = /(?:^|[\s{,])id:\s*["']?([^"'\s#,}]+)/.exec(line);
    if (m && !lines.has(m[1]!)) lines.set(m[1]!, i + 1);
  });
  const file = (doc && typeof doc === "object" ? doc : { features: [] }) as FeaturesFileType;
  return { path: abs, root: featuresRoot(abs), file, lines };
}

/**
 * The pin an approval carries: `sha256:` and 16 hex digits of the expectation's
 * `text`, `told` and `how`, canonically serialized. Anything that changes what
 * the expectation demands, or how it's tested, changes the pin.
 */
export function expectationHash(e: Pick<Expectation, "text" | "told" | "how">): string {
  const canonical = (v: unknown): string => {
    if (v === null || v === undefined) return "null";
    if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
    if (typeof v === "object") {
      return `{${Object.keys(v as object)
        .sort()
        .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(v);
  };
  const body = canonical({ text: e.text ?? null, told: e.told ?? null, how: e.how });
  return `sha256:${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
}

/** Every expectation with its feature, in file order. */
export function allExpectations(file: FeaturesFileType): Array<{ feature: Feature; expectation: Expectation }> {
  return (file.features ?? []).flatMap((feature) =>
    (feature.expectations ?? []).map((expectation) => ({ feature, expectation })),
  );
}

export interface ValidateOptions {
  /** Test guides whose boxes must cite expectations (and whose sections must cite every approved one). */
  guides?: string[];
  /** Macro folders; default the file's `macros:`. */
  macros?: string[];
  /** Lang files for `told`; default `<root>/src/main/resources/assets/<mod>/lang/en_us.json`. */
  lang?: string[];
  /** The agent core jar holding GuideCheck; default env `MCTEST_AGENT_CORE_JAR`, the monorepo build, mavenLocal. */
  coreJar?: string;
  /** The `java` to run GuideCheck with. */
  java?: string;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** Where the agent core (and its GuideCheck) can be found, if anywhere. */
export function findAgentCoreJar(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env["MCTEST_AGENT_CORE_JAR"],
    join(REPO_ROOT, "agents", "core", "build", "libs", "core-0.1.0.jar"),
    join(homedir(), ".m2", "repository", "io", "mctest", "mc-test-agent-core", "0.1.0", "mc-test-agent-core-0.1.0.jar"),
  ];
  return candidates.find((c): c is string => !!c && existsSync(c));
}

/** Resolve a features-file path (relative to the project root) to an absolute one. */
function rootPath(root: string, p: string): string {
  return isAbsolute(p) ? p : resolve(root, p);
}

/** The macro folders for a check: explicit ones, else the file's `macros:`. */
export function macroFolders(loaded: LoadedFeatures, explicit?: string[]): string[] {
  const from = explicit?.length ? explicit : loaded.file.macros === undefined ? [] : [loaded.file.macros].flat();
  return from.map((f) => rootPath(loaded.root, f));
}

export async function validateFeatures(loaded: LoadedFeatures, options: ValidateOptions = {}): Promise<FeatureProblem[]> {
  const problems: FeatureProblem[] = [];
  const rel = relative(process.cwd(), loaded.path).replace(/\\/g, "/") || loaded.path;
  const at = (id?: string) => `${rel}:${(id && loaded.lines.get(id)) ?? 1}`;
  const error = (rule: string, where: string, message: string) => problems.push({ severity: "error", rule, where, message });
  const warn = (rule: string, where: string, message: string) => problems.push({ severity: "warning", rule, where, message });

  // schema
  for (const e of Value.Errors(FeaturesFile, loaded.file)) {
    error("schema", rel, `${e.path || "/"}: ${e.message}`);
    if (problems.length >= 25) break;
  }
  if (problems.length) return problems; // the rest assumes the shape

  // unique-id, id-prefix
  const seen = new Set<string>();
  for (const feature of loaded.file.features) {
    if (seen.has(feature.id)) error("unique-id", at(feature.id), `feature id ${feature.id} is used more than once`);
    seen.add(feature.id);
    for (const e of feature.expectations) {
      if (seen.has(e.id)) error("unique-id", at(e.id), `id ${e.id} is used more than once`);
      seen.add(e.id);
      if (!e.id.startsWith(`${feature.id}.`)) {
        warn("id-prefix", at(e.id), `expectation ${e.id} doesn't start with its feature's id (${feature.id}.)`);
      }
    }
  }

  // approved
  for (const { expectation: e } of allExpectations(loaded.file)) {
    if (e.state === "approved") {
      if (!e.approved) {
        error("approved", at(e.id), `${e.id} is approved but says nothing of who approved it or when (approved: { by, on, hash })`);
      } else if (!e.approved.hash) {
        warn("approved", at(e.id), `${e.id} has no pin (approved.hash): approve it again to pin what was approved`);
      } else if (e.approved.hash !== expectationHash(e)) {
        error(
          "approved",
          at(e.id),
          `${e.id} changed after it was approved by ${e.approved.by} on ${e.approved.on} (pin ${e.approved.hash}, now ${expectationHash(e)}): approve it again`,
        );
      }
    } else if (e.approved) {
      warn("approved", at(e.id), `${e.id} is proposed but carries an approval: set state: approved, or drop approved:`);
    }
  }

  // mctest-file
  for (const { expectation: e } of allExpectations(loaded.file)) {
    if (!("mctest" in e.how)) continue;
    const file = rootPath(loaded.root, e.how.mctest);
    if (!existsSync(file)) {
      error("mctest-file", at(e.id), `${e.id}: no test file at ${e.how.mctest}`);
      continue;
    }
    try {
      loadSteps(file);
    } catch (err) {
      error("mctest-file", at(e.id), `${e.id}: ${e.how.mctest} doesn't load — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // macro-call (+ macro-file)
  problems.push(...macroCallProblems(loaded, options, at));

  // guide-box
  for (const guide of options.guides ?? []) problems.push(...guideProblems(loaded, guide));

  // told-lang
  problems.push(...toldProblems(loaded, options.lang, at));
  return problems;
}

/** Every macro call the file makes: each `how.macro` and each setup step, with where it's declared. */
function macroCalls(file: FeaturesFileType): Array<{ id: string; call: string }> {
  const calls: Array<{ id: string; call: string }> = [];
  const of = (step: SetupStep | { macro: string; args?: string }) => [step.macro, step.args ?? ""].join(" ").trim();
  for (const step of file.run?.setup ?? []) calls.push({ id: "run.setup", call: of(step) });
  for (const feature of file.features) {
    for (const step of feature.setup ?? []) calls.push({ id: feature.id, call: of(step) });
    for (const e of feature.expectations) if ("macro" in e.how) calls.push({ id: e.id, call: of(e.how) });
  }
  return calls;
}

function macroCallProblems(
  loaded: LoadedFeatures,
  options: ValidateOptions,
  at: (id?: string) => string,
): FeatureProblem[] {
  const calls = macroCalls(loaded.file);
  if (!calls.length) return [];
  const folders = macroFolders(loaded, options.macros);
  if (!folders.length) {
    return [
      {
        severity: "error",
        rule: "macro-call",
        where: at(calls[0]!.id),
        message: `${calls.length} macro call(s) can't be checked: say where the macros are (macros: in the file, or --macros)`,
      },
    ];
  }
  const missing = folders.filter((f) => !existsSync(f));
  if (missing.length) {
    return [{ severity: "error", rule: "macro-call", where: at(), message: `no macro folder at ${missing.join(", ")}` }];
  }
  const jar = findAgentCoreJar(options.coreJar);
  if (!jar) {
    return [
      {
        severity: "error",
        rule: "macro-call",
        where: at(calls[0]!.id),
        message:
          "macro calls can't be checked: the agent core jar (GuideCheck) wasn't found — build it (gradlew :core:jar in mc-test/agents) or set MCTEST_AGENT_CORE_JAR",
      },
    ];
  }
  const dir = mkdtempSync(join(tmpdir(), "mctest-features-"));
  const listFile = join(dir, "calls.txt");
  writeFileSync(listFile, calls.map((c) => c.call).join("\n"), "utf8");
  let output = "";
  try {
    output = execFileSync(
      options.java ?? "java",
      ["-cp", jar, "io.mctest.agent.core.bench.GuideCheck", ...folders.flatMap((f) => ["--macros", f]), "--calls", listFile],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    // Exit 1 = it found errors; the report is on stdout either way.
    const e = err as { stdout?: string; stderr?: string; message?: string };
    output = `${e.stdout ?? ""}`;
    if (!/macro calls checked/.test(output)) {
      rmSync(dir, { recursive: true, force: true });
      const why = `${e.stderr ?? ""}`.includes("--calls") || `${e.stderr ?? ""}`.includes("NoSuchFile")
        ? `the agent core at ${jar} is older than GuideCheck --calls: rebuild it (gradlew :core:jar)`
        : (e.stderr ?? e.message ?? "").split(/\r?\n/)[0];
      return [{ severity: "error", rule: "macro-call", where: at(), message: `GuideCheck failed: ${why}` }];
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const problems: FeatureProblem[] = [];
  const listName = listFile.replace(/\\/g, "/");
  for (const line of output.split(/\r?\n/)) {
    const m = /^(.*):(\d+): (error|warning): (.*)$/.exec(line.trim());
    if (!m) continue;
    const [, file, nr, severity, message] = m;
    if (file === listName) {
      const call = calls[Number(nr) - 1];
      problems.push({
        severity: severity as "error" | "warning",
        rule: "macro-call",
        where: at(call?.id),
        message: `${call?.id ?? "?"}: ${message!.replace(/`\/m /g, "`")}`,
      });
    } else {
      // The library names a file relative to its folder; with one folder, say which.
      const shownFile = folders.length === 1 ? relative(process.cwd(), join(folders[0]!, file!)).replace(/\\/g, "/") : file;
      problems.push({ severity: severity as "error" | "warning", rule: "macro-file", where: `${shownFile}:${nr}`, message: message! });
    }
  }
  return problems;
}

/** The leading section number of a heading or a feature's `section`: `2.3` of `2.3 Membership`. */
function sectionNumber(text: string | undefined): string | undefined {
  return text ? /^\s*(?:§\s*)?(\d+(?:\.\d+)*)\b/.exec(text)?.[1] : undefined;
}

const EXPECT_MARK = /<!--\s*expects?:\s*([^>]*?)\s*-->/g;

/**
 * D5, both directions, within the sections the features cover: a box with no
 * expectation id, an id that doesn't exist, and an approved expectation no box
 * cites are errors.
 */
export function guideProblems(loaded: LoadedFeatures, guidePath: string): FeatureProblem[] {
  const abs = rootPath(loaded.root, guidePath);
  const shown = relative(process.cwd(), abs).replace(/\\/g, "/");
  if (!existsSync(abs)) return [{ severity: "error", rule: "guide-box", where: shown, message: `no guide at ${guidePath}` }];
  const lines = readFileSync(abs, "utf8").split(/\r?\n/);
  const headings: Array<{ line: number; level: number; number?: string }> = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (line.trim().startsWith("```")) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) headings.push({ line: i, level: m[1]!.length, number: sectionNumber(m[2]) });
  });
  const ids = new Set(allExpectations(loaded.file).map(({ expectation }) => expectation.id));
  const problems: FeatureProblem[] = [];
  const at = (id?: string) => `${relative(process.cwd(), loaded.path).replace(/\\/g, "/")}:${(id && loaded.lines.get(id)) ?? 1}`;
  for (const feature of loaded.file.features) {
    const number = sectionNumber(feature.section);
    if (!number) continue;
    const head = headings.findIndex((h) => h.number === number);
    if (head < 0) {
      problems.push({
        severity: "warning",
        rule: "guide-box",
        where: at(feature.id),
        message: `${feature.id}: section ${feature.section} isn't in ${shown}`,
      });
      continue;
    }
    const start = headings[head]!.line;
    const next = headings.slice(head + 1).find((h) => h.level <= headings[head]!.level);
    const end = next ? next.line : lines.length;
    const cited = new Set<string>();
    for (let i = start + 1; i < end; i++) {
      const line = lines[i]!;
      if (!/^\s*[-*+]\s+\[[ xX]\]\s/.test(line)) continue;
      const marks = [...line.matchAll(EXPECT_MARK)].flatMap((m) => m[1]!.split(/[\s,]+/).filter(Boolean));
      if (!marks.length) {
        problems.push({
          severity: "error",
          rule: "guide-box",
          where: `${shown}:${i + 1}`,
          message: `this box in §${number} cites no expectation: add <!-- expect: <id> --> (${line.trim().slice(0, 80)})`,
        });
        continue;
      }
      for (const id of marks) {
        cited.add(id);
        if (!ids.has(id)) {
          problems.push({ severity: "error", rule: "guide-box", where: `${shown}:${i + 1}`, message: `no expectation ${id} in ${basename(loaded.path)}` });
        }
      }
    }
    for (const e of feature.expectations) {
      if (e.state === "approved" && !cited.has(e.id)) {
        problems.push({
          severity: "error",
          rule: "guide-box",
          where: at(e.id),
          message: `approved ${e.id} has no box in ${shown} §${number}: cite it from its box with <!-- expect: ${e.id} -->`,
        });
      }
    }
  }
  return problems;
}

/** The lang files a project ships: `src/main/resources/assets/<mod>/lang/en_us.json`. */
function defaultLangFiles(root: string): string[] {
  const assets = join(root, "src", "main", "resources", "assets");
  if (!existsSync(assets)) return [];
  return readdirSync(assets)
    .map((mod) => join(assets, mod, "lang", "en_us.json"))
    .filter((p) => existsSync(p));
}

/** Colour codes, whitespace and case don't matter, nor the full stop a message ends with. */
const normalizeLang = (s: string): string =>
  s.replace(/§./g, "").replace(/\s+/g, " ").trim().toLowerCase().replace(/[.!?]+$/, "");

/** Can `told` be found in one of the lang values (a fragment of one, or a rendering of one with its placeholders filled)? */
export function toldInLang(told: string, values: string[]): boolean {
  const want = normalizeLang(told);
  for (const raw of values) {
    const value = normalizeLang(raw);
    const literal = value.replace(/%(?:\d+\$)?[sd]/g, "\u0000");
    if (literal.split("\u0000").some((part) => part.includes(want))) return true;
    const source = literal
      .split("\u0000")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".+?");
    if (source.length && new RegExp(source).test(want)) return true;
  }
  return false;
}

function toldProblems(loaded: LoadedFeatures, explicit: string[] | undefined, at: (id?: string) => string): FeatureProblem[] {
  const files = explicit?.length ? explicit.map((f) => rootPath(loaded.root, f)) : defaultLangFiles(loaded.root);
  if (!files.length) return [];
  const values: string[] = [];
  for (const f of files) {
    try {
      const json = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
      for (const v of Object.values(json)) if (typeof v === "string") values.push(v);
    } catch {
      return [{ severity: "warning", rule: "told-lang", where: f, message: `can't read ${f} as JSON` }];
    }
  }
  return allExpectations(loaded.file)
    .filter(({ expectation: e }) => e.told && !toldInLang(e.told, values))
    .map(({ expectation: e }) => ({
      severity: "warning" as const,
      rule: "told-lang",
      where: at(e.id),
      message: `${e.id}: told "${e.told}" isn't in ${files.map((f) => relative(loaded.root, f).replace(/\\/g, "/")).join(", ")} — copy it from there, never paraphrase`,
    }));
}

/** What `mc-test run --features` should run: approved expectations, in file order, after the filters. */
export interface SelectedExpectation {
  feature: Feature;
  expectation: Expectation;
  kind: "macro" | "mctest" | "hand";
}

export interface ExpectationFilter {
  /** A section (`2.3`, or `2.3 Membership`), or a feature id (and its children: `org` matches `org.membership`). */
  section?: string;
  /** One expectation id. */
  expectation?: string;
}

/** Whether a feature is in a `--section` scope: its section number (or a sub-section of it), its id, or a child id. */
export function featureInSection(feature: Feature, section: string | undefined): boolean {
  const s = section?.trim();
  if (!s) return true;
  const number = sectionNumber(s);
  if (number && sectionNumber(feature.section) !== undefined) {
    const mine = sectionNumber(feature.section)!;
    if (mine === number || mine.startsWith(`${number}.`)) return true;
  }
  return feature.id === s || feature.id.startsWith(`${s}.`) || (feature.section ?? "") === s;
}

export function selectExpectations(
  file: FeaturesFileType,
  filter: ExpectationFilter = {},
): { selected: SelectedExpectation[]; proposed: number } {
  const matchesFeature = (feature: Feature): boolean => featureInSection(feature, filter.section);
  let proposed = 0;
  const selected: SelectedExpectation[] = [];
  for (const { feature, expectation } of allExpectations(file)) {
    if (!matchesFeature(feature)) continue;
    if (filter.expectation && expectation.id !== filter.expectation) continue;
    if (expectation.state !== "approved") {
      proposed++;
      continue;
    }
    selected.push({ feature, expectation, kind: howKind(expectation.how) });
  }
  return { selected, proposed };
}

/** `file:line: error: [rule] message`, the shape terminals and editors link. */
export function formatProblem(p: FeatureProblem): string {
  return `${p.where}: ${p.severity}: [${p.rule}] ${p.message}`;
}
