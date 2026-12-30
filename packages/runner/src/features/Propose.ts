/**
 * Adding a PROPOSED expectation to `mc-test/features.yml` (commandcenter
 * spec/50 D3, D4, D8): the one write an Explore session has. It can only add —
 * never edit, approve or remove — and it touches nothing but the lines it adds:
 * the file is the project's, with its comments, flow maps and quoting, so the
 * new lines are spliced in at the ranges the parser reports, never by
 * re-serializing the document.
 */
import { isMap, isScalar, isSeq, parse, parseDocument, type Node, type Pair, type YAMLMap, type YAMLSeq } from "yaml";
import type { ExpectationHow, FeaturesFile } from "@mc-test/protocol";
import { allExpectations } from "./Features.js";

export interface Proposal {
  /** The feature it belongs to; created (with `section`) when the file has no such feature. */
  feature: string;
  section?: string;
  summary?: string;
  id: string;
  text: string;
  told?: string;
  how: ExpectationHow;
  /** Why: the guide step, or what Explore saw ("Claude (Explore): …"). */
  source: string;
}

const ID = /^[a-z0-9][a-z0-9._-]*$/;

const range = (node: Node | null | undefined): [number, number, number] => {
  if (!node?.range) throw new Error("features.yml: a node without a source range");
  return node.range;
};
const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number) => {
  if (at > 0 && text[at - 1] === "\n") return at;
  const nl = text.indexOf("\n", at);
  return nl === -1 ? text.length : nl + 1;
};
const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");
const pairOf = (map: YAMLMap, key: string) =>
  (map.items as Pair<Node, Node>[]).find((p) => isScalar(p.key) && p.key.value === key);

/** A flow map for `how`, plain where unambiguous, JSON-quoted otherwise. */
function howYaml(how: ExpectationHow): string {
  const scalar = (v: string | number) =>
    typeof v === "number" ? String(v) : /^[A-Za-z_][A-Za-z0-9._/-]*$/.test(v) && !/^(true|false|yes|no|on|off|null)$/i.test(v) ? v : JSON.stringify(v);
  const entries = Object.entries(how as Record<string, unknown>).filter(([, v]) => v !== undefined);
  return `{ ${entries.map(([k, v]) => `${k}: ${scalar(v as string | number)}`).join(", ")} }`;
}

/** The expectation's lines, block style, its dash at `dash` columns. */
function itemLines(p: Proposal, dash: string, eol: string): string {
  const pad = `${dash}  `;
  return [
    `${dash}- id: ${p.id}`,
    `${pad}text: ${JSON.stringify(p.text)}`,
    ...(p.told !== undefined ? [`${pad}told: ${JSON.stringify(p.told)}`] : []),
    `${pad}how: ${howYaml(p.how)}`,
    `${pad}state: proposed`,
    `${pad}source: ${JSON.stringify(p.source)}`,
  ]
    .map((l) => l + eol)
    .join("");
}

/** The whitespace before a block-sequence item's dash. */
function dashIndent(text: string, item: Node): string {
  const start = range(item)[0];
  const before = text.slice(lineStart(text, start), start);
  return before.replace(/-\s*$/, "");
}

function checkHow(how: ExpectationHow): void {
  const kinds = ["macro", "mctest", "hand"].filter((k) => k in (how as object));
  if (kinds.length !== 1) throw new Error("how must be exactly one of { macro, args?, as? }, { mctest } or { hand }");
}

/**
 * The file with `p` added as a proposed expectation. Refuses an id that exists
 * already (an Explore session proposes; it never rewrites), and checks that
 * nothing else in the file changed.
 */
export function addProposal(text: string, p: Proposal): string {
  if (!ID.test(p.feature)) throw new Error(`feature id ${JSON.stringify(p.feature)} isn't a dotted lower-case id`);
  if (!ID.test(p.id)) throw new Error(`expectation id ${JSON.stringify(p.id)} isn't a dotted lower-case id`);
  if (!p.text.trim()) throw new Error("a proposal needs its text: what should happen, as a sentence a person can check");
  if (!p.source.trim()) throw new Error("a proposal needs its source: why it's proposed");
  checkHow(p.how);
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`features.yml doesn't parse: ${doc.errors[0]!.message}`);
  const before = parse(text) as FeaturesFile;
  if (allExpectations(before).some((x) => x.expectation.id === p.id)) {
    throw new Error(`${p.id} exists already: propose a new id (Explore never rewrites an expectation)`);
  }
  const eol = eolOf(text);
  const features = doc.get("features", true);
  if (!isSeq(features) || features.flow) throw new Error("features.yml: `features:` must be a block list");
  const feature = features.items.find((f) => isMap(f) && f.get("id") === p.feature) as YAMLMap | undefined;

  let out: string;
  if (feature) {
    const exps = pairOf(feature, "expectations");
    const seq = exps?.value as YAMLSeq | undefined;
    if (seq && isSeq(seq) && !seq.flow && seq.items.length) {
      const last = seq.items[seq.items.length - 1] as Node;
      const at = lineEnd(text, range(last)[2]);
      out = `${text.slice(0, at)}${itemLines(p, dashIndent(text, last), eol)}${text.slice(at)}`;
    } else {
      // No expectations yet (`expectations: []`, or none at all): the list starts here.
      const keyStart = range((exps ?? (feature.items[0] as Pair<Node, Node>)).key)[0];
      const indent = text.slice(lineStart(text, keyStart), keyStart);
      const block = `expectations:${eol}${itemLines(p, `${indent}  `, eol)}`;
      if (exps) {
        const start = range(exps.key)[0];
        const end = lineEnd(text, range(exps.value as Node)[2]);
        out = `${text.slice(0, start)}${block}${text.slice(end)}`;
      } else {
        const lastPair = feature.items[feature.items.length - 1] as Pair<Node, Node>;
        const at = lineEnd(text, range(lastPair.value ?? lastPair.key)[2]);
        out = `${text.slice(0, at)}${indent}${block}${text.slice(at)}`;
      }
    }
  } else {
    const last = features.items[features.items.length - 1] as Node | undefined;
    const dash = last ? dashIndent(text, last) : "  ";
    const pad = `${dash}  `;
    const lines = [
      `${dash}- id: ${p.feature}`,
      ...(p.section ? [`${pad}section: ${JSON.stringify(p.section)}`] : []),
      ...(p.summary ? [`${pad}summary: ${JSON.stringify(p.summary)}`] : []),
      `${pad}expectations:`,
    ]
      .map((l) => l + eol)
      .join("");
    const at = last ? lineEnd(text, range(last)[2]) : text.length;
    const sep = at === text.length && !text.endsWith("\n") ? eol : "";
    // The list's dash sits two deeper than its key, as the file's own lists do.
    out = `${text.slice(0, at)}${sep}${lines}${itemLines(p, `${pad}  `, eol)}${text.slice(at)}`;
  }

  // Nothing but the new expectation may differ.
  const after = parse(out) as FeaturesFile;
  const was = new Map(allExpectations(before).map((x) => [x.expectation.id, JSON.stringify(x.expectation)]));
  const now = allExpectations(after);
  const added = now.filter((x) => !was.has(x.expectation.id));
  if (added.length !== 1 || added[0]!.expectation.id !== p.id || added[0]!.expectation.state !== "proposed") {
    throw new Error("features.yml: the proposal didn't land as one new proposed expectation; nothing was written");
  }
  for (const x of now) {
    if (x.expectation.id !== p.id && was.get(x.expectation.id) !== JSON.stringify(x.expectation)) {
      throw new Error(`features.yml: adding ${p.id} would change ${x.expectation.id}; nothing was written`);
    }
  }
  return out;
}
