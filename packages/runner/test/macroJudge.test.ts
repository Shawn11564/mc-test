/**
 * The runner's judge for macro checks (PROTOCOL.md §7.5; commandcenter spec/50
 * D2). A verdict comes from the evidence window alone — never from the agent's
 * `hint` — and matches exactly what the agent's own `ToldLog` would match, so an
 * honest agent's hint and the runner's verdict agree.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MacroCheck } from "@mc-test/protocol";
import {
  capturesOf,
  describeActual,
  describeExpected,
  judgeCheck,
  normalizeToldText,
  toldSatisfies,
} from "../src/engine/MacroJudge.js";

const honest: MacroCheck = {
  who: "Bob",
  text: "ticket is #42",
  negate: false,
  windowMs: 5000,
  closedBy: "match",
  hint: "pass",
  told: [{ seq: 7, text: "Your ticket is #42." }],
};

describe("judgeCheck — the verdict comes from the told window", () => {
  it("POSITIVE: a window holding the message passes", () => {
    expect(judgeCheck(honest)).toBe("pass");
  });

  it("a positive check whose message never came fails, with what was told instead", () => {
    const wrong = { ...honest, text: "ticket is #43", closedBy: "timeout" as const, hint: "fail" as const };
    expect(judgeCheck(wrong)).toBe("fail");
    expect(describeActual(wrong)).toBe('Bob was told "Your ticket is #42."');
  });

  it("TAMPER: the same window without the message fails although hint says pass", () => {
    expect(judgeCheck({ ...honest, told: [] })).toBe("fail");
    expect(judgeCheck({ ...honest, told: [{ seq: 1, text: "Your ticket is #41." }] })).toBe("fail");
  });

  it("TAMPER: a window holding the message passes although hint says fail", () => {
    expect(judgeCheck({ ...honest, hint: "fail" })).toBe("pass");
  });

  it("NEGATED: passes only when the message never came AND the window ran its full length", () => {
    const quiet: MacroCheck = { ...honest, text: "ticket is #43", negate: true, closedBy: "timeout", told: [] };
    expect(judgeCheck(quiet)).toBe("pass");
    // Other messages in the window don't matter, only the one it must not see.
    expect(judgeCheck({ ...quiet, told: [{ seq: 1, text: "Your ticket is #42." }] })).toBe("pass");
  });

  it("NEGATED: the message arriving fails it", () => {
    expect(judgeCheck({ ...honest, negate: true, closedBy: "match" })).toBe("fail");
    expect(judgeCheck({ ...honest, negate: true, closedBy: "timeout" })).toBe("fail");
  });

  it("CUT SHORT: a negated window that closed early is not a pass, even with nothing in it", () => {
    expect(judgeCheck({ ...honest, negate: true, told: [], closedBy: "match" })).toBe("fail");
  });

  it("{=CAPTURE}: a capture takes one word of the message", () => {
    const capture: MacroCheck = {
      ...honest,
      text: "listed it as #{=listing}",
      told: [{ seq: 1, text: "The bank listed it as #12." }],
    };
    expect(judgeCheck(capture)).toBe("pass");
    expect(judgeCheck({ ...capture, told: [{ seq: 1, text: "The bank listed it." }] })).toBe("fail");
    // The capture is a word: a space where the word should be doesn't match (as on the agent).
    expect(judgeCheck({ ...capture, told: [{ seq: 1, text: "The bank listed it as # 12" }] })).toBe("fail");
  });

  it("{=CAPTURE}: several captures, colour codes and case are ignored", () => {
    expect(toldSatisfies("§aCarol§r took §lexpedition #2", "{=who} took expedition #{=n}")).toBe(true);
    expect(toldSatisfies("CAROL TOOK EXPEDITION #2", "{=who} took expedition #{=n}")).toBe(true);
    expect(toldSatisfies("Carol left expedition #2", "{=who} took expedition #{=n}")).toBe(false);
    expect(capturesOf("{=who} took expedition #{=n}")).toEqual(["who", "n"]);
  });
});

describe("normalization mirrors the agent (SELECTORS.md §4.1, ToldLog)", () => {
  it("strips § and & colour codes, collapses whitespace, case-folds", () => {
    expect(normalizeToldText("§cOnly the  §lfaction§r leader\tcan do that")).toBe("only the faction leader can do that");
    expect(normalizeToldText("&aDone &r!")).toBe("done !");
  });

  it("applies NFKC and drops zero-width characters", () => {
    expect(normalizeToldText("ﬁnal​ly")).toBe("finally");
    expect(toldSatisfies("You joined North", "you JOINED north")).toBe(true);
  });

  it("matches a substring of the message, not the whole of it", () => {
    expect(toldSatisfies("§c[MapFactions] You haven't been invited to North.", "You haven't been invited to North")).toBe(true);
  });

  it("does not let regex characters in the text act as regex", () => {
    expect(toldSatisfies("Costs 1.5 (+tax)", "1.5 (+tax)")).toBe(true);
    expect(toldSatisfies("Costs 105 +tax", "1.5 (+tax)")).toBe(false);
    expect(toldSatisfies("ticket [a] is #42", "[a] is #{=n}")).toBe(true);
  });
});

/**
 * The shared table the agent's ToldLog is tested against too (agents/core
 * ToldLogParityTest): if both sides pass it, an honest agent's hint and the
 * runner's verdict can't disagree.
 */
describe("told matching: the conformance table the agent's ToldLog also passes", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const table = JSON.parse(
    readFileSync(resolve(here, "../../protocol/fixtures/conformance/told-matching.json"), "utf8"),
  ) as { cases: Array<{ message: string; text: string; matches: boolean }> };
  it("has cases for both paths", () => {
    expect(table.cases.some((c) => capturesOf(c.text).length > 0)).toBe(true);
    expect(table.cases.some((c) => capturesOf(c.text).length === 0)).toBe(true);
  });
  for (const c of table.cases) {
    it(`${JSON.stringify(c.text)} ${c.matches ? "matches" : "doesn't match"} ${JSON.stringify(c.message)}`, () => {
      expect(toldSatisfies(c.message, c.text)).toBe(c.matches);
    });
  }
});

describe("how a check reads in a report", () => {
  it("says what was demanded and what the window held", () => {
    expect(describeExpected(honest)).toBe('Bob is told "ticket is #42" within 5 s');
    expect(describeExpected({ ...honest, negate: true, windowMs: 1500 })).toBe('Bob is not told "ticket is #42" for 1.5 s');
    expect(describeActual({ ...honest, told: [] })).toBe("Bob was told nothing in 5 s");
    expect(describeActual({ ...honest, told: [{ seq: 1, text: "§cNo." }, { seq: 2, text: "Try again" }] })).toBe(
      'Bob was told "No.", "Try again"',
    );
  });
});
