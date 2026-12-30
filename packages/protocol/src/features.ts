/**
 * `mc-test/features.yml` — a project's features, what each is expected to do, and
 * how each expectation is tested (commandcenter spec/50 §4.1). One file per
 * project, versioned with its code; the source of truth the Command Center
 * Features pane reads and writes, `mc-test validate-features` checks, and
 * `mc-test run --features` runs.
 *
 * Everything an agent maps starts `proposed`; only expectations a person
 * approved run, and approval pins them: `approved.hash` is the expectation's
 * content when it was approved, so an edit made after it (by anyone) shows as a
 * change that needs approving again, never as a silently moved goalpost
 * (spec/50 D4; spec/40 §7).
 *
 * Paths in the file are relative to the project root: the folder that holds
 * `mc-test/`. Pure data — the validator and the runner live in `@mc-test/runner`.
 */
import { Type } from "@sinclair/typebox";
import type { Static } from "@sinclair/typebox";
import { Obj } from "./common.js";

const Id = Type.String({
  pattern: "^[a-z0-9][a-z0-9._-]*$",
  description: "Stable, dotted lower-case id; guide boxes and test runs cite it.",
});

/** `proposed` (mapped, not yet trusted) or `approved` (a person approved it; it runs and it is pinned). */
export const ExpectationState = Type.Union([Type.Literal("proposed"), Type.Literal("approved")]);
export type ExpectationState = Static<typeof ExpectationState>;

/** Run one of the project's saved macros (docs/MACROS.md) and judge every check in the runner. */
export const HowMacro = Obj({
  /** The macro's name. */
  macro: Type.String({ minLength: 1 }),
  /** The values as typed after `/m <name>`. */
  args: Type.Optional(Type.String()),
  /** Run as this agent-owned actor (`{me}` in the macro); default: the file's `run.as`, else the console. */
  as: Type.Optional(Type.String()),
  /** Budget for the run; default 120 s. */
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type HowMacro = Static<typeof HowMacro>;

/** Run an `.mctest.yml` test (a matrix test shows its cases in Permutations). */
export const HowMctest = Obj({ mctest: Type.String({ minLength: 1 }) });
export type HowMctest = Static<typeof HowMctest>;

/** By hand: what a person at the bench does and looks for. Skipped unattended; asked at the bench. */
export const HowHand = Obj({ hand: Type.String({ minLength: 1 }) });
export type HowHand = Static<typeof HowHand>;

export const ExpectationHow = Type.Union([HowMacro, HowMctest, HowHand], {
  description: "How the expectation is tested: { macro, args?, as? } | { mctest } | { hand }.",
});
export type ExpectationHow = Static<typeof ExpectationHow>;

/** Who approved an expectation, when, at which commit, and what it said then. */
export const Approval = Obj({
  by: Type.String({ minLength: 1 }),
  /** `YYYY-MM-DD`. */
  on: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}" }),
  /** The project's commit when it was approved (informational). */
  sha: Type.Optional(Type.String()),
  /**
   * The pin: `sha256:` + 16 hex of the expectation's `text`, `told` and `how` when it
   * was approved (`expectationHash` in `@mc-test/runner`). A mismatch means it
   * changed after approval and must be approved again.
   */
  hash: Type.Optional(Type.String({ pattern: "^sha256:[0-9a-f]{16}$" })),
});
export type Approval = Static<typeof Approval>;

export const Expectation = Obj({
  id: Id,
  /** What should happen, in a sentence a person can check. */
  text: Type.Optional(Type.String()),
  /** What a player is told when it does — copied from the lang file, never paraphrased. */
  told: Type.Optional(Type.String()),
  how: ExpectationHow,
  state: ExpectationState,
  /** Present (and required) once approved. */
  approved: Type.Optional(Approval),
  /** Where it comes from: a guide step (`MACRO_TEST_GUIDE §2.3 step 6`), or `Claude: <why>` for a proposal. */
  source: Type.Optional(Type.String()),
  notes: Type.Optional(Type.String()),
});
export type Expectation = Static<typeof Expectation>;

/** A setup step: a macro run before the first expectation it guards (runner mechanics, not a check). */
export const SetupStep = Obj({
  macro: Type.String({ minLength: 1 }),
  args: Type.Optional(Type.String()),
  /** Run as this agent-owned actor; default the console (setup usually brings the actors in). */
  as: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type SetupStep = Static<typeof SetupStep>;

export const Feature = Obj({
  id: Id,
  /** The test guide's section, e.g. `2.3 Membership` (guide boxes are checked within it). */
  section: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  /** Where the feature is described: `docs/TEST_GUIDE.md#2.3`. */
  sources: Type.Optional(Type.Array(Type.String())),
  /** Macros that put the world in the state this feature's checks expect, run once before its first expectation. */
  setup: Type.Optional(Type.Array(SetupStep)),
  expectations: Type.Array(Expectation),
});
export type Feature = Static<typeof Feature>;

export const FeaturesFile = Obj(
  {
    version: Type.Optional(Type.Literal(1)),
    /** The folder(s) of the project's `.macro` files, for checking `how.macro` calls. */
    macros: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    /** How `mc-test run --features` runs the macro checks. */
    run: Type.Optional(
      Obj({
        /** The agent-owned actor every macro check runs as unless it names one (`{me}` in the macro). */
        as: Type.Optional(Type.String()),
        /** Macros run once before the first expectation of a run. */
        setup: Type.Optional(Type.Array(SetupStep)),
      }),
    ),
    features: Type.Array(Feature),
  },
  {
    $id: "https://mc-test.dev/schema/features.schema.json",
    title: "mc-test features.yml",
    description:
      "A project's features, what each is expected to do, and how each is tested (commandcenter spec/50 §4.1). Paths are relative to the project root (the folder that holds mc-test/).",
  },
);
export type FeaturesFile = Static<typeof FeaturesFile>;

/** Which kind of `how` an expectation uses. */
export function howKind(how: ExpectationHow): "macro" | "mctest" | "hand" {
  if ("macro" in how) return "macro";
  if ("mctest" in how) return "mctest";
  return "hand";
}
