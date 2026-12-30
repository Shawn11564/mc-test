import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { VERB_CAPABILITY } from "../engine/StepExecutor.js";
import type { StepVerb } from "@mc-test/protocol";

const obj = { additionalProperties: false } as const;
const Step = Type.Object({
  player: Type.Optional(Type.String()),
  verb: Type.Union(Object.keys(VERB_CAPABILITY).map((v) => Type.Literal(v as StepVerb))),
  args: Type.Unknown(),
}, obj);
const Action = Type.Object({
  id: Type.String({ minLength: 1 }), feature: Type.String({ minLength: 1 }),
  player: Type.Optional(Type.String()),
  when: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  parameters: Type.Optional(Type.Record(Type.String(), Type.Array(Type.Union([Type.String(), Type.Number(), Type.Boolean()]), { minItems: 1, maxItems: 30 }))),
  steps: Type.Array(Step, { minItems: 1 }), checks: Type.Optional(Type.Array(Step)),
}, obj);
export const ExplorationProfile = Type.Object({
  version: Type.Literal(1), name: Type.String({ minLength: 1 }),
  backend: Type.Optional(Type.Union([Type.Literal("connected"), Type.Literal("nativeActors")])),
  players: Type.Array(Type.String({ pattern: "^[A-Za-z0-9_]{1,16}$" }), { minItems: 1, maxItems: 8, uniqueItems: true }),
  roots: Type.Array(Type.String({ pattern: "^[A-Za-z0-9_:.-]+$" }), { minItems: 1, maxItems: 30, uniqueItems: true }),
  setup: Type.Optional(Type.Array(Step)),
  probes: Type.Optional(Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }), player: Type.Optional(Type.String()),
    query: Type.String({ minLength: 1 }), plugin: Type.Optional(Type.String()),
    args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }, obj))),
  actions: Type.Array(Action, { maxItems: 1000 }),
  discovery: Type.Optional(Type.Object({ commands: Type.Optional(Type.Boolean()), menus: Type.Optional(Type.Boolean()), maxSuggestions: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }, obj)),
  budget: Type.Optional(Type.Object({
    depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    actions: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
    states: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
    durationMs: Type.Optional(Type.Integer({ minimum: 1 })),
    settleMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })),
  }, obj)),
  seed: Type.Optional(Type.String()),
  assistance: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 30 })),
}, obj);
export type ExplorationProfile = Static<typeof ExplorationProfile>;
export type ExplorationStep = Static<typeof Step>;
export type ExplorationAction = Omit<Static<typeof Action>, "parameters"> & { source?: "profile" | "command" | "menu" };

const ACT = new Set(["command", "chat", "click", "type", "press", "move", "look", "useBlock", "attackBlock", "setHeldItem"]);
const CHECK = new Set(["assertChat", "waitForChat", "assertPluginState", "waitForPluginState", "getBlock", "waitForBlock", "getItem", "getContainer", "getEntities", "waitForScreen"]);

/** Strict input validation before any server is started. */
export function validateExplorationProfile(input: unknown): ExplorationProfile {
  if (!Value.Check(ExplorationProfile, input)) {
    throw new Error(`Invalid exploration profile: ${[...Value.Errors(ExplorationProfile, input)].map((e) => `${e.path}: ${e.message}`).join("; ")}`);
  }
  const p = input;
  if (new Set(p.players.map((s) => s.toLowerCase())).size !== p.players.length) throw new Error("Player names must be unique ignoring case");
  const names = new Set(p.players);
  const ids = new Set<string>();
  for (const a of p.actions) {
    if (ids.has(a.id)) throw new Error(`Duplicate action: ${a.id}`);
    ids.add(a.id);
    for (const s of a.steps) if (!ACT.has(s.verb) && !(p.backend === "nativeActors" && s.verb === "macro")) throw new Error(`${a.id}: ${s.verb} is not a player action (put provisioning in setup)`);
    for (const s of a.checks ?? []) {
      if (!CHECK.has(s.verb)) throw new Error(`${a.id}: ${s.verb} is not a check`);
      const args = s.args as Record<string, unknown> | null;
      if (["assertPluginState", "waitForPluginState"].includes(s.verb) && (!args || typeof args !== "object" || args.expect === undefined || typeof args.query !== "string")) throw new Error(`${a.id}: plugin-state checks require query and expect`);
      if (["assertChat", "waitForChat"].includes(s.verb)) {
        if (!args || typeof args !== "object" || !(typeof args.contains === "string" && args.contains.length || typeof args.regex === "string" && args.regex.length)) throw new Error(`${a.id}: chat checks require contains or regex`);
        if (typeof args.regex === "string") new RegExp(args.regex);
      }
      if (s.verb === "waitForScreen" && (!args || typeof args !== "object" || !Object.keys(args).some((k) => ["titleContains", "kind", "screenId", "screenIdPrefix"].includes(k)))) throw new Error(`${a.id}: screen checks require an explicit match`);
      if (["getBlock", "waitForBlock", "getItem", "getContainer", "getEntities"].includes(s.verb) &&
        (!args || typeof args !== "object" || !Object.keys(args).some((k) => k.startsWith("expect")))) {
        throw new Error(`${a.id}: ${s.verb} needs an explicit expectation`);
      }
    }
    if (a.player && !names.has(a.player)) throw new Error(`Unknown player: ${a.player}`);
  }
  for (const s of [...(p.setup ?? []), ...p.actions.flatMap((a) => [...a.steps, ...(a.checks ?? [])]), ...(p.probes ?? [])]) {
    if (s.player && !names.has(s.player)) throw new Error(`Unknown player: ${s.player}`);
  }
  const probes = (p.probes ?? []).map((q) => q.id);
  if (new Set(probes).size !== probes.length) throw new Error("Duplicate probe id");
  expandActions(p); // Bound the Cartesian product before provisioning, too.
  return p;
}

export function loadExplorationProfile(path: string): ExplorationProfile {
  return validateExplorationProfile(parse(readFileSync(path, "utf8")));
}

export function expandActions(profile: ExplorationProfile): ExplorationAction[] {
  const result: ExplorationAction[] = [];
  for (const action of profile.actions) {
    let variants: Record<string, string | number | boolean>[] = [{}];
    for (const [key, values] of Object.entries(action.parameters ?? {})) {
      if (variants.length * values.length > 1000) throw new Error(`${action.id}: parameter expansion exceeds 1000 variants`);
      variants = variants.flatMap((v) => values.map((value) => ({ ...v, [key]: value })));
    }
    const replace = (v: unknown, bindings: Record<string, unknown>): unknown => {
      if (typeof v === "string") {
        const exact = /^\$\{([^}]+)\}$/.exec(v);
        if (exact && Object.hasOwn(bindings, exact[1]!)) return bindings[exact[1]!];
        return v.replace(/\$\{([^}]+)\}/g, (_, k: string) => String(bindings[k] ?? `\u0024{${k}}`));
      }
      if (Array.isArray(v)) return v.map((x) => replace(x, bindings));
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replace(x, bindings)]));
      return v;
    };
    for (const bindings of variants) {
      const { parameters: _, ...base } = action;
      const a = replace(base, bindings) as ExplorationAction;
      a.id = action.id + (action.parameters ? `[${Object.entries(bindings).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(",")}]` : "");
      a.source = "profile";
      result.push(a);
      if (result.length > 5000) throw new Error("Profile expansion exceeds 5000 actions");
    }
  }
  if (new Set(result.map((a) => a.id)).size !== result.length) throw new Error("Expanded action ids must be unique");
  return result;
}
