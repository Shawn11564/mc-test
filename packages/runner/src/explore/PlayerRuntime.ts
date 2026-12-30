import { type Capabilities } from "@mc-test/protocol";
import { DriverRegistry, type DriverHandle } from "../drivers/DriverRegistry.js";
import { MctpRpcError } from "../drivers/MctpClient.js";
import { SessionGroup } from "../engine/SessionGroup.js";
import { executeStep, VERB_CAPABILITY } from "../engine/StepExecutor.js";
import { advertisedKeys, stepCapMatch } from "../engine/CapabilityMatch.js";
import type { ProvisionHandle, TargetMeta } from "../engine/Runner.js";
import type { ExplorationAction, ExplorationProfile, ExplorationStep } from "./Profile.js";
import { canonical, type ActionOutcome, type ExplorationRuntime, type ExplorationSnapshot } from "./BreadthFirst.js";
import { openActorExploration } from "./ActorRuntime.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
interface View { position?: { x: number; y: number; z: number }; inventory?: unknown[]; chat?: Array<{ seq: number; text: string }> }
interface Element { label?: string; text?: string; testId?: string; role?: string; lore?: string[]; itemType?: string; enabled?: boolean; visible?: boolean }

/** One real provisioned server, one independent connected driver per player. All calls cross MCTP. */
export async function openPlayerExploration(options: {
  profile: ExplorationProfile; registry: DriverRegistry; meta: TargetMeta;
  provision: () => Promise<ProvisionHandle>;
}): Promise<ExplorationRuntime> {
  const { profile, registry, meta } = options;
  if (profile.backend === "nativeActors") return openActorExploration(profile, options.provision);
  const selection = registry.select({ command: true, ...(meta.loader ? { loader: meta.loader as Capabilities["loader"] } : {}), ...(meta.mc ? { mcVersionRange: meta.mc } : {}) }, meta.driverPin);
  if (!selection.driver) throw new Error(`No connected player driver: unmet ${selection.unmet.join(", ")} (server-only targets cannot simulate client play)`);
  const env = await options.provision();
  const players = new Map<string, { group: SessionGroup; driver: DriverHandle }>();
  const lastCommands = new Map<string, string>();
  const limitations = new Set<string>();
  let failed = false;
  const close = async () => {
    const errors: unknown[] = [];
    for (const { group, driver } of players.values()) {
      try { await group.closeAll("exploration branch ended"); } catch (e) { errors.push(e); }
      try { await driver.stop(); } catch (e) { errors.push(e); }
    }
    try { await env.stop(); } finally { await env.cleanup?.(failed); }
    if (errors.length) throw new Error(`Player teardown: ${errors.map(String).join("; ")}`);
  };
  const get = (name?: string) => {
    const player = name ?? profile.players[0]!;
    const record = players.get(player);
    if (!record) throw new Error(`Unknown connected player ${player}`);
    return { ...record, player };
  };
  const step = async (s: ExplorationStep, fallback?: string): Promise<string> => {
    const { group, player } = get(s.player ?? fallback);
    const match = stepCapMatch({}, VERB_CAPABILITY[s.verb], group.unionAdvertised());
    if (!match.ok) throw new Error(`CAPABILITY_UNAVAILABLE: ${match.unmet.join(", ")}`);
    const detail = await executeStep((cap) => group.route(cap), { verb: s.verb, args: s.args }, { host: env.host, port: env.port, defaultUsername: player });
    // Allow normal server responses and inventory updates to arrive before the next interaction.
    if (["command", "click", "useBlock", "setHeldItem", "press"].includes(s.verb)) await sleep(profile.budget?.settleMs ?? 200);
    if (s.verb === "command") lastCommands.set(player, typeof s.args === "string" ? s.args : String((s.args as { command?: string }).command ?? ""));
    return detail;
  };
  try {
    for (const player of profile.players) {
      const driver = await selection.driver.create({ ...meta.launch, username: player });
      const group = new SessionGroup();
      players.set(player, { group, driver });
      await group.connect([
        { url: driver.url, required: ["command"], optional: advertisedKeys(selection.driver.advertised), advertised: selection.driver.advertised, role: "driver", constraints: { ...(meta.mc ? { mcVersionRange: meta.mc } : {}), ...(meta.loader ? { loader: meta.loader } : {}) } },
        ...(env.agents ?? []).map((a) => ({ url: a.url, required: [], optional: advertisedKeys(a.advertised), advertised: a.advertised, role: "agent" as const, ...(a.token ? { token: a.token } : {}) })),
      ]);
      await step({ verb: "join", args: { username: player }, player });
    }
    for (const s of profile.setup ?? []) await step(s);
    await sleep(profile.budget?.settleMs ?? 200);
  } catch (error) {
    failed = true;
    await close();
    throw error;
  }

  async function view(player: string): Promise<View> {
    const { group } = get(player);
    if (!group.primary!.granted.includes("playerDiscovery")) return {};
    return group.primary!.call<View>("world.getPlayerView");
  }

  return {
    close,
    boundary: async (id) => { await env.coverage?.afterCase(id); },
    perform: async (action) => {
      const steps: ActionOutcome["steps"] = [];
      let phase: "action" | "check" = "action";
      const baseline = new Map<string, number>();
      try {
        for (const player of profile.players) baseline.set(player, Math.max(-1, ...(await view(player)).chat?.map((c) => c.seq) ?? [-1]));
        for (const s of action.steps) {
          const detail = await step(s, action.player);
          steps.push({ ...s, player: s.player ?? action.player ?? profile.players[0]!, phase, detail });
        }
        await sleep(profile.budget?.settleMs ?? 200);
        phase = "check";
        for (const s of action.checks ?? []) {
          const player = s.player ?? action.player ?? profile.players[0]!;
          let detail: string;
          if (s.verb === "assertChat" || s.verb === "waitForChat") {
            if (!get(player).group.primary!.granted.includes("playerDiscovery")) throw new Error("CAPABILITY_UNAVAILABLE: fresh chat requires playerDiscovery");
            const a = s.args as { contains?: string; regex?: string; timeoutMs?: number };
            const until = Date.now() + (a.timeoutMs ?? 5000);
            let matched: { seq: number; text: string } | undefined;
            do {
              matched = (await view(player)).chat?.find((c) => c.seq > baseline.get(player)! &&
                (a.contains === undefined || c.text.includes(a.contains)) && (a.regex === undefined || new RegExp(a.regex).test(c.text)));
              if (matched) break;
              await sleep(50);
            } while (Date.now() < until);
            if (!matched) throw new Error(`Expected fresh chat: ${JSON.stringify(a)}`);
            detail = matched.text;
          } else detail = await step(s, action.player);
          steps.push({ ...s, player, phase, detail });
        }
        return { status: action.checks?.length ? "verified" : "exercised", steps };
      } catch (error) {
        failed = true;
        const detail = error instanceof Error ? error.message : String(error);
        const blocked = detail.includes("CAPABILITY_UNAVAILABLE") || error instanceof MctpRpcError && error.code === -32002;
        const transport = error instanceof MctpRpcError && ![-32003, -32006].includes(error.code);
        return { status: blocked ? "blocked" : phase === "check" && !transport ? "failed" : "error", detail, steps };
      }
    },
    observe: async () => {
      const state: Record<string, unknown> = { facts: {}, players: {} };
      const evidence: Record<string, unknown> = {};
      const actions: ExplorationAction[] = [];
      for (const probe of profile.probes ?? []) {
        const { group } = get(probe.player);
        if (!group.unionAdvertised().pluginState) throw new Error(`CAPABILITY_UNAVAILABLE: probe ${probe.id} requires pluginState`);
        const result = await group.route("pluginState")!.call<{ value?: unknown }>("truth.assertPluginState", { query: probe.query, ...(probe.plugin ? { plugin: probe.plugin } : {}), ...(probe.args ? { args: probe.args } : {}) });
        if (!Object.hasOwn(result, "value")) throw new Error(`Probe ${probe.id} returned no value`);
        (state.facts as Record<string, unknown>)[probe.id] = result.value;
      }
      for (const player of profile.players) {
        const { group } = get(player);
        const session = group.primary!;
        const live = await view(player);
        const playerState: Record<string, unknown> = {};
        if (live.position) playerState.position = Object.fromEntries(Object.entries(live.position).map(([k, v]) => [k, Math.floor(v)]));
        if (live.inventory) playerState.inventory = live.inventory.slice().sort((a, b) => canonical(a).localeCompare(canonical(b)));
        if (!session.granted.includes("playerDiscovery")) limitations.add(`${player}: playerDiscovery unavailable; no automatic command suggestions, position/inventory snapshot or fresh-chat checks`);
        const commands = new Set(profile.roots);
        const scoped = (command: string) => profile.roots.some((r) => command === r || command.startsWith(`${r} `));
        if (profile.discovery?.commands !== false && session.granted.includes("playerDiscovery")) {
          const prefixes = [...profile.roots.flatMap((r) => [r, `${r} `]), ...[lastCommands.get(player)].filter((s): s is string => !!s && scoped(s)).map((s) => `${s.replace(/^\//, "")} `)];
          const cap = profile.discovery?.maxSuggestions ?? 100;
          for (const prefix of new Set(prefixes)) {
            try {
              const result = await session.call<{ commands: string[] }>("world.suggestCommands", { prefix });
              for (const c of result.commands) if (scoped(c) && !/[<>\[\]\r\n]/.test(c) && c.length <= 256 && commands.size < cap) commands.add(c);
              if (commands.size >= cap) limitations.add(`${player}: command suggestion cap reached (${cap})`);
            } catch (error) { limitations.add(`${player}: command suggestions unavailable for ${JSON.stringify(prefix)}: ${String(error)}`); }
          }
        }
        if (profile.discovery?.commands !== false) for (const command of commands) actions.push({ id: `command:${player}:${command}`, feature: `commands.${command.split(" ")[0]}`, player, steps: [{ verb: "command", args: command }], source: "command" });
        playerState.commands = [...commands].sort();
        let menu: unknown;
        if (group.unionAdvertised().containerGui || group.unionAdvertised().clientScreens) {
          const screen = await session.call<{ screen?: { kind?: string; title?: string } }>("screen.get");
          const elements = await session.call<{ elements?: Element[] }>("screen.listElements");
          const items = (elements.elements ?? []).filter((e) => e.enabled !== false && e.visible !== false && (e.testId || (e.label ?? e.text)?.trim()));
          menu = { screen: screen.screen, elements: elements.elements };
          playerState.menu = { kind: screen.screen?.kind, title: screen.screen?.title, elements: items.map((e) => ({ label: e.label ?? e.text, role: e.role, testId: e.testId, lore: e.lore, itemType: e.itemType })) };
          if (profile.discovery?.menus !== false && screen.screen?.kind !== "none" && items.length) {
            const occurrences = new Map<string, number>();
            for (const e of items) {
              const label = e.label ?? e.text;
              const key = canonical([label, e.role]);
              const nth = occurrences.get(key) ?? 0;
              occurrences.set(key, nth + 1);
              const selector = e.testId ? { testId: e.testId } : { label, ...(e.role ? { role: e.role } : {}), nth };
              actions.push({ id: `menu:${player}:${canonical([screen.screen?.title, selector])}`, feature: "menus", player, steps: [{ verb: "click", args: selector }], source: "menu" });
            }
          }
        } else limitations.add(`${player}: menu enumeration unavailable`);
        (state.players as Record<string, unknown>)[player] = playerState;
        evidence[player] = { ...live, menu };
      }
      // Facts must be in the evidence as well as the state identity.
      evidence.facts = state.facts;
      return { state, evidence, actions, limitations: [...limitations] } satisfies ExplorationSnapshot;
    },
  };
}
