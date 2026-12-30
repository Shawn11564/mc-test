/**
 * The runner's judge for macro checks (PROTOCOL.md §7.5, commandcenter spec/50
 * D2). A server agent runs a macro's steps and reports, for every
 * `waitfor`/`expect`, its EVIDENCE WINDOW: everything the player was told after
 * the step's command mark. The verdict is decided here, from that window alone.
 * The agent's own reading arrives as `hint` and is never consulted — a lying or
 * buggy agent can't turn a check green (Prime Directive 2).
 *
 * Matching mirrors the agent's `ToldLog` (agents/core/.../bench/ToldLog.java)
 * so an honest agent's hint and this verdict always agree:
 *   - plain text: the SELECTORS.md §4.1 normalization on both sides, then
 *     "contains";
 *   - text with `{=name}` captures: each capture is one word, the literal parts
 *     match word by word with any run of whitespace between words, colour codes
 *     are ignored and case doesn't matter.
 * "Whitespace" is Java's `\s` (ASCII only) on both paths, as on the agent.
 */
import type { MacroCheck } from "@mc-test/protocol";

export type CheckVerdict = "pass" | "fail";

const SECTION_CODES = /[§&][0-9A-FK-ORa-fk-or]/g;
const ZERO_WIDTH = /[​‌‍﻿]/g;
const CAPTURE = /\{=([A-Za-z_][A-Za-z0-9_]*)\}/g;
const WS_RUN = /[ \t\n\x0B\f\r]+/g;
/** Regex source for one run of Java whitespace, and for one word (a run of anything else). */
const WS_SOURCE = "[ \\t\\n\\x0B\\f\\r]+";
const WORD_SOURCE = "[^ \\t\\n\\x0B\\f\\r]+";

/** SELECTORS.md §4.1: strip colour codes and zero-width artifacts, NFKC, collapse whitespace, case-fold. */
export function normalizeToldText(text: string): string {
  return text
    .replace(SECTION_CODES, "")
    .replace(ZERO_WIDTH, "")
    .normalize("NFKC")
    .replace(WS_RUN, " ")
    .trim()
    .toLowerCase();
}

/** What a `{=capture}` pattern is matched against: `§x` codes stripped, whitespace collapsed (ToldLog.clean). */
function cleanForCapture(text: string): string {
  return text.replace(/§./g, "").replace(WS_RUN, " ").trim();
}

const escapeRegex = (word: string): string => word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** A literal stretch of a capture pattern: its words, any run of whitespace between them (ToldLog.literal). */
function literal(text: string): string {
  return text.split(WS_RUN).map(escapeRegex).join(WS_SOURCE);
}

/** The names `{=name}` captures in a check's text, in order. */
export function capturesOf(pattern: string): string[] {
  return [...pattern.matchAll(CAPTURE)].map((m) => m[1]!);
}

function captureRegex(pattern: string): RegExp {
  let source = "";
  let at = 0;
  for (const m of pattern.matchAll(CAPTURE)) {
    source += literal(pattern.slice(at, m.index));
    const end = m.index! + m[0].length;
    // A capture takes one word; only the last runs to the end of its word greedily (ToldLog.compile).
    source += end >= pattern.length ? `(${WORD_SOURCE})` : `(${WORD_SOURCE}?)`;
    at = end;
  }
  source += literal(pattern.slice(at));
  return new RegExp(source, "iu");
}

/** Does one message satisfy a check's text? */
export function toldSatisfies(message: string, pattern: string): boolean {
  if (capturesOf(pattern).length === 0) {
    return normalizeToldText(message).includes(normalizeToldText(pattern));
  }
  return captureRegex(pattern).test(cleanForCapture(message));
}

/**
 * pass | fail for one check, from its evidence window alone. A positive check
 * passes when any message in the window satisfies it. A negated one passes only
 * when none does AND the window ran its full length (`closedBy: "timeout"`): a
 * window that closed early proves nothing about what would have come.
 */
export function judgeCheck(check: MacroCheck): CheckVerdict {
  const seen = check.told.some((t) => toldSatisfies(t.text, check.text));
  if (check.negate) return !seen && check.closedBy === "timeout" ? "pass" : "fail";
  return seen ? "pass" : "fail";
}

function seconds(ms: number): string {
  const s = ms / 1000;
  return Number.isInteger(s) ? `${s} s` : `${s.toFixed(1)} s`;
}

/** The check as a person reads it: `Bob is told "…" within 5 s`. */
export function describeExpected(check: MacroCheck): string {
  return check.negate
    ? `${check.who} is not told "${check.text}" for ${seconds(check.windowMs)}`
    : `${check.who} is told "${check.text}" within ${seconds(check.windowMs)}`;
}

/**
 * What the window actually held, for the failure box and results.json: every
 * message, or that there was none. A plain sentence, not JSON, because a person
 * reads it first.
 */
export function describeActual(check: MacroCheck): string {
  if (check.told.length === 0) return `${check.who} was told nothing in ${seconds(check.windowMs)}`;
  return `${check.who} was told ${check.told.map((t) => JSON.stringify(t.text.replace(/§./g, ""))).join(", ")}`;
}
