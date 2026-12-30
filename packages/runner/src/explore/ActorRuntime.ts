import { SessionGroup } from "../engine/SessionGroup.js";
import { executeStep, VERB_CAPABILITY, macroRequestOf } from "../engine/StepExecutor.js";
import { runJudgedMacro } from "../engine/BenchMacros.js";
import { advertisedKeys, stepCapMatch } from "../engine/CapabilityMatch.js";
import type { ProvisionHandle } from "../engine/Runner.js";
import { expandActions, type ExplorationProfile, type ExplorationStep } from "./Profile.js";
import { canonical, type ActionOutcome, type ExplorationRuntime } from "./BreadthFirst.js";
import { MctpRpcError } from "../drivers/MctpClient.js";

/** Explicit lower-fidelity lane for server-only modded targets. Never described as connected clients. */
export async function openActorExploration(profile: ExplorationProfile, provision: () => Promise<ProvisionHandle>): Promise<ExplorationRuntime> {
  const env = await provision();
  const group = new SessionGroup();
  let failed = false;
  const milestones: Record<string, boolean> = Object.fromEntries(expandActions(profile).map((a) => [a.id, false]));
  const close = async () => {
    try { await group.closeAll("actor exploration ended"); }
    finally { try { await env.stop(); } finally { await env.cleanup?.(failed); } }
  };
  const playerOf = (s: ExplorationStep, fallback?: string) => s.player ?? fallback ?? profile.players[0]!;
  const ordinary = async (s: ExplorationStep) => {
    const match = stepCapMatch({}, VERB_CAPABILITY[s.verb], group.unionAdvertised());
    if (!match.ok) throw new Error(`CAPABILITY_UNAVAILABLE: ${match.unmet.join(", ")}`);
    // Exported prerequisites retain their player; a macro must replay as that actor,
    // while an unqualified setup macro intentionally runs as the console.
    const request = s.verb === "macro" && s.player ? macroRequestOf(s.args) : undefined;
    const replayStep = request ? { ...s, args: { ...request, as: request.as ?? s.player } } : s;
    return executeStep((cap) => group.route(cap), replayStep, { host: env.host, port: env.port, defaultUsername: playerOf(s), serverTruthOnly: true });
  };
  try {
    const agent = env.agents?.[0];
    if (!agent) throw new Error("Native actor exploration requires a server agent");
    await group.connect([{ url: agent.url, required: ["fakePlayers", "benchMacros"], optional: advertisedKeys(agent.advertised), advertised: agent.advertised, role: "driver", ...(agent.token ? { token: agent.token } : {}) }]);
    for (const s of profile.setup ?? []) await ordinary(s);
    const roster = await group.primary!.call<{ players: Array<{ name: string; online: boolean }> }>("player.list");
    for (const name of profile.players) if (!roster.players.some((p) => p.name === name && p.online)) {
      await group.primary!.call("player.spawnFake", { name, at: { x: 0, y: 64, z: 0 }, persist: false });
    }
  } catch (error) { failed = true; await close(); throw error; }
  return {
    close, boundary: async (id) => { await env.coverage?.afterCase(id); },
    perform: async (action) => {
      const steps: ActionOutcome["steps"] = [];
      let phase: "action" | "check" = "action";
      let checked = 0;
      try {
        for (const s of action.steps) {
          const player = playerOf(s, action.player);
          if (s.verb === "macro") {
            const request = macroRequestOf(s.args);
            const run = await runJudgedMacro(group.primary!, { ...request, as: request.as ?? player });
            for (const m of run.steps) steps.push({ player: m.check?.who ?? run.who, verb: `macro.${m.kind}`, args: m.text, phase: m.check ? "check" : "action", detail: m.check ? `${m.expected}; ${m.actual}` : m.detail, ...(m.check ? { evidence: m.check } : {}) });
            if (run.verdict !== "pass") return { status: run.verdict === "fail" ? "failed" : run.verdict === "skip" ? "blocked" : "error", steps, detail: run.reason };
            checked += run.checks.passed;
          } else {
            const a = s.args && typeof s.args === "object" ? s.args as Record<string, unknown> : {};
            let verb: string; let args: Record<string, unknown>;
            if (s.verb === "command") { verb = "command"; args = { command: typeof s.args === "string" ? s.args : a.command }; }
            else if (s.verb === "chat") { verb = "chat"; args = { message: typeof s.args === "string" ? s.args : a.message }; }
            else if (s.verb === "click") {
              if (a.testId || a.role || a.textContains) throw new Error("CAPABILITY_UNAVAILABLE: actor clicks require exact label selectors");
              verb = "clickMenuText"; args = { text: typeof s.args === "string" ? s.args : a.label, exact: true, ...(a.nth !== undefined ? { index: a.nth } : {}) };
            } else throw new Error(`CAPABILITY_UNAVAILABLE: actor action ${s.verb}`);
            const result = await group.primary!.call<{ detail?: string }>("player.act", { name: player, verb, args });
            steps.push({ player, verb: s.verb, args: s.args, phase, detail: result.detail });
          }
        }
        phase = "check";
        for (const s of action.checks ?? []) {
          if (["assertChat", "waitForChat", "waitForScreen"].includes(s.verb)) throw new Error("CAPABILITY_UNAVAILABLE: native actor message/menu checks require a judged macro");
          const detail = await ordinary(s);
          steps.push({ ...s, player: playerOf(s, action.player), phase, detail });
          checked++;
        }
        // A workflow milestone records passed checks, not a claim about all current mod state.
        if (checked) milestones[action.id] = true;
        return { status: checked ? "verified" : "exercised", steps };
      } catch (error) {
        failed = true;
        const detail = error instanceof Error ? error.message : String(error);
        const blocked = detail.includes("CAPABILITY_UNAVAILABLE") || error instanceof MctpRpcError && error.code === -32002;
        return { status: blocked ? "blocked" : phase === "check" && !(error instanceof MctpRpcError) ? "failed" : "error", steps, detail };
      }
    },
    observe: async () => {
      const facts: Record<string, unknown> = {};
      for (const probe of profile.probes ?? []) {
        const result = await group.primary!.call<{ value?: unknown }>("truth.assertPluginState", { query: probe.query, ...(probe.plugin ? { plugin: probe.plugin } : {}), ...(probe.args ? { args: probe.args } : {}) });
        if (!Object.hasOwn(result, "value")) throw new Error(`Probe ${probe.id} returned no value`);
        facts[probe.id] = result.value;
      }
      const roster = await group.primary!.call<{ players: Array<{ name: string; position?: { x: number; y: number; z: number }; gameMode?: string; dimension?: string }> }>("player.list");
      const state: Record<string, unknown> = { facts, milestones: { ...milestones }, players: {} };
      const evidence: Record<string, unknown> = { backend: "nativeActors", facts, milestones: { ...milestones } };
      const actions: import("./Profile.js").ExplorationAction[] = [];
      for (const name of profile.players) {
        const player = roster.players.find((p) => p.name === name);
        if (!player) throw new Error(`Actor ${name} is missing`);
        const menu = await group.primary!.call<{ open: boolean; title?: string; type?: string; slots?: Array<{ name: string; lore?: string[]; playerInventory?: boolean }> }>("player.menu", { name });
        const slots = (menu.slots ?? []).filter((s) => !s.playerInventory && s.name?.trim());
        const menuState = { open: menu.open, title: menu.title, type: menu.type, items: slots.map((s) => ({ name: s.name, lore: s.lore })) };
        (state.players as Record<string, unknown>)[name] = { ...(player.position ? { position: Object.fromEntries(Object.entries(player.position).map(([k, v]) => [k, Math.floor(v)])) } : {}), gameMode: player.gameMode, dimension: player.dimension, menu: menuState };
        evidence[name] = { ...player, menu };
        if (profile.discovery?.menus !== false && menu.open) {
          const seen = new Map<string, number>();
          for (const s of slots) {
            const nth = seen.get(s.name) ?? 0; seen.set(s.name, nth + 1);
            actions.push({ id: `menu:${name}:${canonical([menuState, s.name, nth])}`, feature: "menus", source: "menu", player: name, steps: [{ verb: "click", args: { label: s.name, nth } }] });
          }
        }
      }
      return { state, evidence, actions, limitations: ["Native actors: server-side player interactions and judged macro checks; client handshake, rendering and client-only behavior are not exercised.", "Native actor command suggestions unavailable; commands and argument variations come from the profile."] };
    },
  };
}
