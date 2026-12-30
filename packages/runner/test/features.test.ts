/**
 * `mc-test/features.yml` (commandcenter spec/50 §4.1–§4.2): the validator's
 * rules, each on its own and all at once on a deliberately broken file; the
 * approval pin; choosing what runs; the run plan (one ordered sequence, setup
 * steps, by-hand cases); and a features run against a scripted agent, whose
 * event log rebuilds its results.json.
 *
 * The fixture project is tests/fixtures/features-project. Macro calls are
 * checked by the agent core's GuideCheck, so those tests need its jar (built
 * by `gradlew :core:jar` in agents/; CI builds it before the TypeScript tests).
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DriverRegistry,
  EventStream,
  Runner,
  SERVER_DRIVER_SENTINEL,
  buildResultsReport,
  expectationHash,
  findAgentCoreJar,
  guideProblems,
  loadFeatures,
  planFeatureRun,
  replayEvents,
  selectExpectations,
  setupGate,
  toResultCase,
  toldInLang,
  validateFeatures,
  type FeatureProblem,
  type TestResult,
} from "../src/index.js";
import { MockMacroAgent, toldWindow } from "./mockMacroAgent.js";

const here = dirname(fileURLToPath(import.meta.url));
const PROJECT = resolve(here, "../../../tests/fixtures/features-project");
const coreJar = findAgentCoreJar();
const rules = (problems: FeatureProblem[], severity?: "error" | "warning") =>
  problems.filter((p) => !severity || p.severity === severity).map((p) => p.rule).sort();

/** A throwaway project with one features.yml (and whatever else a test needs). */
function project(features: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "mctest-features-"));
  mkdirSync(join(root, "mc-test"), { recursive: true });
  writeFileSync(join(root, "mc-test", "features.yml"), features);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return join(root, "mc-test", "features.yml");
}

describe("validate-features — the fixture project", () => {
  it.skipIf(!coreJar)("finds nothing wrong with the valid file, guide included", async () => {
    const loaded = loadFeatures(join(PROJECT, "mc-test/features.yml"));
    expect(loaded.root).toBe(PROJECT);
    expect(await validateFeatures(loaded, { guides: ["docs/GUIDE.md"] })).toEqual([]);
  });

  it.skipIf(!coreJar)("reports each rule exactly once on the deliberately broken file", async () => {
    const loaded = loadFeatures(join(PROJECT, "mc-test/features.broken.yml"));
    const problems = await validateFeatures(loaded, { guides: ["docs/GUIDE.broken.md"] });
    expect(rules(problems, "error")).toEqual(
      ["approved", "guide-box", "macro-call", "macro-file", "mctest-file", "unique-id"].sort(),
    );
    expect(rules(problems, "warning")).toEqual(["id-prefix", "told-lang"]);
  });

  it("reports a file of the wrong shape, and checks nothing else in it", async () => {
    const loaded = loadFeatures(join(PROJECT, "mc-test/features.schema-broken.yml"));
    const problems = await validateFeatures(loaded);
    expect(rules(problems)).toEqual(["schema"]);
    expect(problems[0]!.message).toContain("/features/0/expectations/0/state");
  });
});

describe("validate-features — one rule at a time", () => {
  const approved = (e: { text?: string; told?: string; how: Record<string, unknown> }) =>
    `{ by: user, on: 2026-10-16, hash: "${expectationHash(e as never)}" }`;

  it("unique-id: an id used twice", async () => {
    const path = project(`features:
  - id: a
    expectations:
      - { id: a.x, how: { hand: "x" }, state: proposed }
      - { id: a.x, how: { hand: "y" }, state: proposed }
`);
    expect(rules(await validateFeatures(loadFeatures(path)))).toEqual(["unique-id"]);
  });

  it("id-prefix: an expectation outside its feature's id is a warning", async () => {
    const path = project(`features:
  - id: a
    expectations:
      - { id: b.x, how: { hand: "x" }, state: proposed }
`);
    const problems = await validateFeatures(loadFeatures(path));
    expect(problems.map((p) => `${p.severity}:${p.rule}`)).toEqual(["warning:id-prefix"]);
  });

  it("approved: an approval with no record, one never pinned, and one that changed since", async () => {
    const how = { hand: "x" };
    const path = project(`features:
  - id: a
    expectations:
      - { id: a.none, how: { hand: "x" }, state: approved }
      - { id: a.unpinned, how: { hand: "x" }, state: approved, approved: { by: user, on: 2026-10-16 } }
      - { id: a.changed, text: "now different", how: { hand: "x" }, state: approved, approved: ${approved({ text: "as approved", how })} }
      - { id: a.ok, text: "as approved", how: { hand: "x" }, state: approved, approved: ${approved({ text: "as approved", how })} }
      - { id: a.stray, how: { hand: "x" }, state: proposed, approved: { by: user, on: 2026-10-16 } }
`);
    const problems = await validateFeatures(loadFeatures(path));
    expect(problems.map((p) => `${p.severity}:${p.message.split(" ")[0]}`)).toEqual([
      "error:a.none",
      "warning:a.unpinned",
      "error:a.changed",
      "warning:a.stray",
    ]);
  });

  it("mctest-file: a test file that's missing, and one that doesn't load", async () => {
    const path = project(
      `features:
  - id: a
    expectations:
      - { id: a.missing, how: { mctest: tests/nope.mctest.yml }, state: proposed }
      - { id: a.bad, how: { mctest: tests/bad.mctest.yml }, state: proposed }
      - { id: a.good, how: { mctest: tests/good.mctest.yml }, state: proposed }
`,
      {
        "tests/bad.mctest.yml": "name: bad\nsteps:\n  - teleportEverywhere: {}\n",
        "tests/good.mctest.yml": "name: good\nsteps:\n  - macro: desk.open\n",
      },
    );
    const problems = await validateFeatures(loadFeatures(path));
    expect(problems.map((p) => `${p.rule}:${p.message.split(":")[0]}`)).toEqual(["mctest-file:a.missing", "mctest-file:a.bad"]);
  });

  it.skipIf(!coreJar)("macro-call: a macro that doesn't exist, and arguments that don't fit, in checks and in setup", async () => {
    const path = project(
      `macros: macros
run:
  setup: [{ macro: nope.setup }]
features:
  - id: a
    setup: [{ macro: greet, args: "Bob Carol" }]
    expectations:
      - { id: a.ok, how: { macro: greet, args: Bob }, state: proposed }
      - { id: a.typo, how: { macro: gret, args: Bob }, state: proposed }
      - { id: a.named, how: { macro: greet, args: "who=Bob loud=yes" }, state: proposed }
`,
      { "macros/m.macro": "macro greet who\n  /say hi {who}\nend\n" },
    );
    const problems = await validateFeatures(loadFeatures(path));
    expect(problems.every((p) => p.rule === "macro-call")).toBe(true);
    expect(problems.map((p) => p.message.split(":")[0])).toEqual(["run.setup", "a", "a.typo", "a.named"]);
  });

  it("macro-call: macro calls with nowhere to look for the macros are an error, not a pass", async () => {
    const path = project(`features:
  - id: a
    expectations:
      - { id: a.x, how: { macro: greet }, state: proposed }
`);
    const problems = await validateFeatures(loadFeatures(path));
    expect(problems.map((p) => p.rule)).toEqual(["macro-call"]);
    expect(problems[0]!.message).toContain("say where the macros are");
  });
});

describe("validate-features — guide boxes ↔ expectations (D5)", () => {
  const features = `features:
  - id: t
    section: "2.1 Tickets"
    expectations:
      - { id: t.a, how: { hand: "x" }, state: approved, approved: { by: user, on: 2026-10-16, hash: "${expectationHash({ how: { hand: "x" } })}" } }
      - { id: t.b, how: { hand: "y" }, state: proposed }
  - id: elsewhere
    section: "9.9 Not in the guide"
    expectations: []
`;
  it("a box with no id, an id that doesn't exist, an approved expectation with no box — only in covered sections", () => {
    const path = project(features, {
      "GUIDE.md": [
        "## 1. Setup",
        "- [ ] Not covered by any feature: no id needed.",
        "### 2.1 Tickets",
        "- [ ] A box with no id.",
        "- [ ] A box with an id that doesn't exist. <!-- expect: t.zzz -->",
        "## 3. Other",
        "- [ ] Not covered either.",
      ].join("\n"),
    });
    const loaded = loadFeatures(path);
    const problems = guideProblems(loaded, "GUIDE.md");
    expect(problems.map((p) => `${p.severity}:${p.where.split(":").at(-1)}:${p.message.slice(0, 24)}`)).toEqual([
      "error:4:this box in §2.1 cites n",
      "error:5:no expectation t.zzz in ",
      `error:${loaded.lines.get("t.a")}:approved t.a has no box `,
      `warning:${loaded.lines.get("elsewhere")}:elsewhere: section 9.9 N`,
    ]);
    expect(loaded.lines.get("t.a")).toBe(5); // a flow-style `- { id: t.a, … }` entry is located too
  });

  it("is satisfied when every box cites, and the approved expectation is cited", () => {
    const path = project(features, {
      "GUIDE.md": "### 2.1 Tickets\n- [ ] One. <!-- expect: t.a -->\n- [x] Two. <!-- expect: t.a, t.b -->\n",
    });
    expect(guideProblems(loadFeatures(path), "GUIDE.md").filter((p) => p.severity === "error")).toEqual([]);
  });
});

describe("the approval pin", () => {
  const base = { text: "A plain member can't set the flag.", told: "Only the faction leader can do that", how: { macro: "member.leader-only", args: "Bob" } };

  it("is stable, and sees every change to what is demanded or how it is tested", () => {
    expect(expectationHash(base)).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(expectationHash({ ...base })).toBe(expectationHash(base));
    expect(expectationHash({ ...base, how: { args: "Bob", macro: "member.leader-only" } })).toBe(expectationHash(base));
    expect(expectationHash({ ...base, text: "changed" })).not.toBe(expectationHash(base));
    expect(expectationHash({ ...base, told: "changed" })).not.toBe(expectationHash(base));
    expect(expectationHash({ ...base, how: { macro: "member.leader-only", args: "Carol" } })).not.toBe(expectationHash(base));
  });

  it("ignores what isn't the expectation: its state, approval, source and notes", () => {
    const e = { ...base, state: "approved", source: "x", notes: "y", approved: { by: "user", on: "2026-10-16" } };
    expect(expectationHash(e as never)).toBe(expectationHash(base));
  });
});

describe("told-lang", () => {
  const lang = ["Only the faction leader can do that.", "You haven't been invited to %s.", "%s and %s are now allies.", "Your ticket is #%s."];
  it("finds a told text copied from the lang file, filled in or as a fragment", () => {
    expect(toldInLang("Only the faction leader can do that", lang)).toBe(true);
    expect(toldInLang("You haven't been invited to North", lang)).toBe(true);
    expect(toldInLang("are now allies", lang)).toBe(true);
    expect(toldInLang("Your ticket is #42", lang)).toBe(true);
  });
  it("doesn't find a paraphrase", () => {
    expect(toldInLang("Only leaders can do that", lang)).toBe(false);
    expect(toldInLang("You were not invited to North", lang)).toBe(false);
  });
});

describe("what runs", () => {
  const loaded = loadFeatures(join(PROJECT, "mc-test/features.yml"));

  it("approved expectations only, in file order; proposed ones are counted, never run", () => {
    const { selected, proposed } = selectExpectations(loaded.file);
    expect(selected.map((s) => `${s.expectation.id}:${s.kind}`)).toEqual([
      "tickets.take.told:macro",
      "tickets.take.menu:hand",
      "tickets.once.refused:macro",
      "desk.open.test:mctest",
    ]);
    expect(proposed).toBe(1);
  });

  it("by section (number or name), by feature id, by expectation", () => {
    const ids = (filter: Parameters<typeof selectExpectations>[1]) =>
      selectExpectations(loaded.file, filter).selected.map((s) => s.expectation.id);
    expect(ids({ section: "2.1" })).toEqual(["tickets.take.told", "tickets.take.menu"]);
    expect(ids({ section: "2" })).toEqual(["tickets.take.told", "tickets.take.menu", "tickets.once.refused"]);
    expect(ids({ section: "2.2 One ticket each" })).toEqual(["tickets.once.refused"]);
    expect(ids({ section: "tickets" })).toEqual(["tickets.take.told", "tickets.take.menu", "tickets.once.refused"]);
    expect(ids({ expectation: "tickets.once.refused" })).toEqual(["tickets.once.refused"]);
  });

  it("plans one ordered sequence: the run's setup on the first case, a feature's on its first macro case", () => {
    const plan = planFeatureRun(loaded, selectExpectations(loaded.file).selected);
    expect(plan.sequence.map((t) => t.name)).toEqual(["tickets.take.told", "tickets.take.menu", "tickets.once.refused"]);
    const [first, menu, refused] = plan.sequence;
    expect(first!.steps.map((s) => `${s.index}:${(s.args as { name: string }).name}`)).toEqual([
      "-1:cast",
      "-2:desk.open",
      "0:ticket.take",
    ]);
    expect(first!.steps[2]!.args).toEqual({ name: "ticket.take", args: "Bob", as: "Alice" });
    expect(menu!.manual).toEqual({ instruction: "Open the ticket menu as Bob and look for ticket #42." });
    expect(refused!.steps.map((s) => s.index)).toEqual([0]);
    expect(plan.setup.get("tickets.take.told")).toEqual({ run: 1, feature: 1 });
    expect(plan.mctest.map((m) => m.test.name)).toEqual(["desk.open.test"]);
    expect(first!.expectation).toEqual({ id: "tickets.take.told", feature: "tickets.take", section: "2.1 Taking a ticket", how: "macro" });
  });

  it("a failed setup skips what it guards: the run's setup every later case, a feature's setup that feature's", () => {
    const plan = planFeatureRun(loaded, selectExpectations(loaded.file).selected);
    const gate = setupGate(plan);
    const failedAt = (index: number): TestResult => ({
      name: "tickets.take.told",
      target: "t",
      outcome: "failed",
      durationMs: 0,
      steps: [{ index, verb: "macro", outcome: "failed", durationMs: 0, error: { message: "boom" } }],
      expectation: plan.sequence[0]!.expectation!,
    });
    const [, menu, refused] = plan.sequence;
    expect(gate(refused!, [failedAt(-1)])?.message).toContain("the run's setup failed");
    expect(gate(menu!, [failedAt(-2)])?.message).toContain("tickets.take's setup failed");
    expect(gate(refused!, [failedAt(-2)])).toBeUndefined(); // another feature: not guarded by tickets.take's setup
    expect(gate(refused!, [failedAt(0)])).toBeUndefined(); // the check itself failing guards nothing
  });
});

describe("a features run (scripted agent)", () => {
  const loaded = loadFeatures(join(PROJECT, "mc-test/features.yml"));
  const SCRIPTS = {
    cast: { steps: [{ kind: "command" as const, text: "-/actor spawn Alice" }] },
    "desk.open": { steps: [{ kind: "command" as const, text: "/say The ticket desk is open" }] },
    "ticket.take": {
      steps: [
        { kind: "command" as const, text: '/tellraw Bob {"text":"Your ticket is #42."}' },
        { kind: "expect" as const, text: 'expect Bob told "Your ticket is #42"', check: toldWindow("Bob", "Your ticket is #42", ["Your ticket is #42."]) },
      ],
    },
    "ticket.twice": {
      steps: [
        { kind: "command" as const, text: '/tellraw Bob {"text":"Your ticket is #43."}' },
        {
          kind: "expect" as const,
          text: 'expect Bob told "You already have a ticket" within 1s',
          check: toldWindow("Bob", "You already have a ticket", ["Your ticket is #43."], { windowMs: 1000, closedBy: "timeout", hint: "fail" }),
        },
      ],
    },
  };

  async function runSequence(onByHand?: Parameters<Runner["runTargetCases"]>[5] extends infer O ? O extends { onByHand?: infer H } ? H : never : never) {
    const lines: string[] = [];
    let tick = 0;
    const stream = new EventStream((l) => lines.push(l.trimEnd()), undefined, () => new Date(Date.UTC(2026, 9, 16, 0, 0, tick++)));
    const agent = new MockMacroAgent({ macros: SCRIPTS, actors: ["Alice", "Bob"] });
    const { url } = await agent.start();
    try {
      const registry = new DriverRegistry();
      registry.register({
        id: "server",
        kind: "serverAgent",
        cost: 1,
        advertised: { benchMacros: true },
        create: async () => ({ url: SERVER_DRIVER_SENTINEL, stop: async () => {} }),
      });
      const runner = new Runner(registry, stream);
      const plan = planFeatureRun(loaded, selectExpectations(loaded.file).selected);
      stream.runStart(
        plan.sequence.map((t) => ({ id: `${t.name}@bench`, config: { target: "bench" } })),
        { declared: plan.sequence.length, coverageModel: "flat", target: "bench" },
      );
      const results = await runner.runTargetCases(
        plan.sequence,
        { target: "bench" },
        async () => ({ host: "127.0.0.1", port: 0, agents: [{ url, advertised: { benchMacros: true } }], stop: async () => {} }),
        "Tester",
        undefined,
        { gate: setupGate(plan), ...(onByHand ? { onByHand } : {}) },
      );
      const report = buildResultsReport(results, "bench");
      for (const r of results) stream.ensureAnnounced(toResultCase(r));
      stream.runEnd(report);
      return { results, report, lines, agent };
    } finally {
      await agent.stop();
    }
  }

  it("judges each expectation: a pass, a by-hand to-do, a red check — in order, on one boot", async () => {
    const { report, agent } = await runSequence();
    expect(report.cases.map((c) => `${c.expectation}=${c.status}`)).toEqual([
      "tickets.take.told=pass",
      "tickets.take.menu=skip",
      "tickets.once.refused=fail",
    ]);
    expect(report.cases[1]!.skip_reason).toBe("BY_HAND — by hand: Open the ticket menu as Bob and look for ticket #42.");
    expect(report.cases[1]!.judged_by).toBeUndefined();
    expect(report.cases[2]).toMatchObject({ how: "macro", judged_by: "runner", failed_step: "0.2:expect" });
    expect(report.cases[2]!.actual).toBe('Bob was told "Your ticket is #43."');
    // Setup ran once, as the run's and the feature's first steps, as the console (it brings the actors in);
    // the checks ran as the file's run.as.
    const runs = agent.calls.filter((c) => c.method === "bench.runMacro").map((c) => `${String(c.params["name"])}/${String(c.params["as"] ?? "console")}`);
    expect(runs).toEqual(["cast/console", "desk.open/console", "ticket.take/Alice", "ticket.twice/Alice"]);
    expect(report.cases[0]!.steps!.map((s) => s.step).filter((s) => !s.includes("."))).toEqual(["-1:macro", "-2:macro", "0:macro"]);
    // A setup macro's checks aren't the case's verdict: only the check macro's are.
    expect(report.cases[0]!.expected).toBe('Bob is told "Your ticket is #42" within 5 s');
  });

  it("REPLAY: the event log rebuilds the same cases, expectations and verdicts", async () => {
    const { report, lines } = await runSequence();
    const replayed = replayEvents(lines);
    expect(replayed.cases.map((c) => `${c.id}|${c.expectation}|${c.status}`)).toEqual(
      report.cases.map((c) => `${c.id}|${c.expectation}|${c.status}`),
    );
    const handStart = lines.map((l) => JSON.parse(l)).find((e) => e.type === "step-start" && e.step === "0:hand");
    expect(handStart).toMatchObject({ kind: "hand", text: "Open the ticket menu as Bob and look for ticket #42." });
  });

  it("AT THE BENCH: a person's verdict on a by-hand case counts, and says who judged it", async () => {
    const asked: string[] = [];
    const { report } = await runSequence(async ({ caseId }) => {
      asked.push(caseId);
      return { status: "pass" };
    });
    expect(asked).toEqual(["tickets.take.menu@bench"]);
    expect(report.cases[1]).toMatchObject({ status: "pass", how: "hand", judged_by: "person" });
  });
});
