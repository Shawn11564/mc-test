/**
 * When does a method run? A swapped method only shows an edit if something runs it again, and
 * what already ran at startup is not redone. This follows the calls from where the server or
 * loader enters the project's code, and sorts methods into those that startup reaches and those
 * only a player's action, a command or a live event reaches. Everything it can't place stays
 * unknown, which means a restart. It over-counts what startup reaches, never the other way on purpose.
 */
import { parse as parseYaml } from "yaml";
import { ACC_PRIVATE, ACC_STATIC, methodKey, type ClassInfo, type MemberRef, type MethodInfo, type MethodUses } from "./ClassFile.js";
import type { Jar } from "./Jar.js";

/** What the target's `dev.hotSwap` says about its own code: `com.example.Foo#bar`, `*` for any characters. */
export interface LifecycleRules {
  /** Runs anew on every use, whatever the code looks like. */
  live?: string[];
  /** Runs at startup, whatever the code looks like. */
  startup?: string[];
}

export interface Lifecycle {
  /** Why startup runs this method, or undefined. */
  startup(cls: string, method: MethodInfo): string | undefined;
  /** What makes this method run again, or undefined. */
  live(cls: string, method: MethodInfo): string | undefined;
  /** Only a player joining runs it again. */
  onJoin(cls: string, method: MethodInfo): boolean;
}

export const MIXIN = "org/spongepowered/asm/mixin/Mixin";

/** Events that need a player, or a loaded entity or block: nothing a plugin builds at startup hangs on them. */
const LIVE_EVENTS =
  /^(?:org\/bukkit\/event|io\/papermc\/paper\/event|com\/destroystokyo\/paper\/event)\/(?:player|inventory|entity|block|enchantment|hanging|vehicle)\/|^net\/(?:neoforged\/neoforge|minecraftforge)\/event\/(?:entity\/(?!EntityAttribute|SpawnPlacement|RegisterSpawn)|level\/BlockEvent|ServerChatEvent|CommandEvent)/;
/** Function types a mod hands to its loader to be called on a live event. */
const LIVE_CALLBACKS =
  /^net\/fabricmc\/fabric\/api\/(?:event\/player\/|entity\/event\/v1\/|message\/v1\/|(?:client\/)?networking\/v1\/(?:Server|Client)PlayNetworking\$|networking\/v1\/ServerPlayConnectionEvents\$(?:Join|Disconnect))/;
const JOIN = /(?:PlayerJoin|PlayerLogin|PlayerLoggedIn|PlayerSpawnLocation|ServerPlayConnectionEvents\$Join)/;

/** Library types this knows: the methods called on a live event, and those called at startup. Others count by when their object is made. */
const KNOWN: Array<[RegExp, { live?: string[]; startup?: string[] }]> = [
  [/^org\/bukkit\/plugin\/java\/JavaPlugin$/, { live: ["onCommand", "onTabComplete"], startup: ["onLoad", "onEnable", "onDisable", "getDefaultWorldGenerator", "getDefaultBiomeProvider", "getConfig", "reloadConfig", "saveConfig", "saveDefaultConfig"] }],
  [/^org\/bukkit\/command\/CommandExecutor$/, { live: ["onCommand"] }],
  [/^org\/bukkit\/command\/TabCompleter$/, { live: ["onTabComplete"] }],
  [/^org\/bukkit\/command\/TabExecutor$/, { live: ["onCommand", "onTabComplete"] }],
  [/^org\/bukkit\/command\/(?:Command|defaults\/BukkitCommand)$/, { live: ["execute", "tabComplete"] }],
  [/^io\/papermc\/paper\/command\/brigadier\/BasicCommand$/, { live: ["execute", "suggest", "canUse", "permission"] }],
  [/^com\/mojang\/brigadier\/Command$/, { live: ["run"] }],
  [/^com\/mojang\/brigadier\/suggestion\/SuggestionProvider$/, { live: ["getSuggestions"] }],
  [/^io\/mctest\/agent\/core\/McTestStateProvider$/, { live: ["query"] }],
  [/^io\/mctest\/agent\/core\/McTestFixtureProvider$/, { live: ["supports", "apply", "undo"] }],
  // Markers, and types whose methods Object's cover.
  [/^org\/bukkit\/event\/Listener$|^java\/lang\/(?:Object|Enum|Record|Cloneable)$|^java\/io\/Serializable$/, {}],
];
/** Anything may call these on an object it was given. */
const OBJECT_METHODS = new Set(["toString", "equals", "hashCode", "compareTo", "compare", "finalize"]);
const HANDLER = new Set(["org/bukkit/event/EventHandler", "net/neoforged/bus/api/SubscribeEvent", "net/minecraftforge/eventbus/api/SubscribeEvent"]);
/** ACF, which plugins ship under a package name of their own: it runs such a method of a BaseCommand by reflection, when someone uses the command. */
const ACF_COMMAND = /\/BaseCommand$/;
const ACF_METHOD = /\/annotation\/(?:Subcommand|CommandAlias|Default|CatchUnknown|HelpCommand)$/;
export const MOD = new Set(["net/neoforged/fml/common/Mod", "net/minecraftforge/fml/common/Mod"]);

const dotted = (name: string): string => name.replaceAll("/", ".");
const short = (name: string): string => name.slice(name.lastIndexOf("/") + 1);
export const label = (cls: string, method: { name: string }): string => `${short(cls)}#${method.name}`;
const parameters = (desc: string): string[] => [...desc.slice(1, desc.indexOf(")")).matchAll(/\[*(?:L([^;]+);|[BCDFIJSZ])/g)].map((m) => m[1] ?? "");
const known = (type: string) => KNOWN.find(([pattern]) => pattern.test(type))?.[1];

/** The live event or caller a function was made for, by the type it became or what it is called with. */
function liveUse({ type, params }: MethodUses["lambdas"][number]): string | undefined {
  if (LIVE_CALLBACKS.test(type) || known(type)?.live) return type;
  const args = parameters(params);
  return args.length === 1 && LIVE_EVENTS.test(args[0]!) ? args[0] : undefined;
}

function matcher(patterns: string[] | undefined): (cls: string, method: string) => boolean {
  const tests = (patterns ?? []).map((pattern) => {
    const text = pattern.includes("#") ? pattern : `${pattern}#*`;
    return new RegExp(`^${text.replace(/[\\^$+?.()|[\]{}]/g, "\\$&").replaceAll("*", ".*")}$`);
  });
  return (cls, method) => tests.some((test) => test.test(`${dotted(cls)}#${method}`));
}

/** Classes the plugin's or mod's descriptor names for the server or loader to construct, and why. */
export function descriptorClasses(jar: Jar): Map<string, string> {
  const found = new Map<string, string>();
  const add = (name: unknown, why: string): void => {
    if (typeof name === "string" && name) found.set(name.split("::")[0]!.replaceAll(".", "/"), why);
  };
  for (const file of ["plugin.yml", "paper-plugin.yml"]) {
    const text = jar.text(file);
    if (!text) continue;
    const yml = parseYaml(text) as Record<string, unknown>;
    for (const key of ["main", "bootstrapper", "loader"]) add(yml[key], `${file} names it as ${key}`);
  }
  const fabric = jar.text("fabric.mod.json");
  if (fabric) {
    const entrypoints = (JSON.parse(fabric) as { entrypoints?: Record<string, unknown[]> }).entrypoints ?? {};
    for (const [key, list] of Object.entries(entrypoints)) {
      for (const entry of [list].flat()) add(typeof entry === "string" ? entry : (entry as { value?: unknown })?.value, `it is a ${key} entrypoint`);
    }
  }
  return found;
}

/** Those, and the services, which may be a library's. */
function entryClasses(jar: Jar): Map<string, string> {
  const found = descriptorClasses(jar);
  for (const file of jar.names().filter((name) => name.startsWith("META-INF/services/"))) {
    for (const line of jar.text(file)!.split(/\r?\n/)) {
      const name = line.replace(/#.*/, "").trim();
      if (name) found.set(name.replaceAll(".", "/"), "it is a service");
    }
  }
  return found;
}

interface Node {
  cls: ClassInfo;
  method: MethodInfo;
}
interface Root extends Node {
  why: string;
}
type Reached = Map<string, { from: string | undefined; why: string }>;

/** `jars` are all of the project's own jars on one side: one may call another at startup. */
export function lifecycleOf(jars: Array<{ jar: Jar; classes: ClassInfo[] }>, rules: LifecycleRules = {}): Lifecycle {
  const classes = new Map(jars.flatMap(({ classes: list }) => list.map((c) => [c.name, c] as const)));
  const subtypes = new Map<string, ClassInfo[]>();
  for (const c of classes.values()) {
    for (const parent of [c.superName, ...c.interfaces]) if (parent && classes.has(parent)) subtypes.set(parent, [...(subtypes.get(parent) ?? []), c]);
  }
  const byRule = { live: matcher(rules.live), startup: matcher(rules.startup) };
  const id = (cls: string, method: { name: string; desc: string }): string => `${cls}.${methodKey(method)}`;
  const methodsOf = new Map<string, Map<string, MethodInfo>>();
  for (const c of classes.values()) methodsOf.set(c.name, new Map(c.methods.map((m) => [methodKey(m), m])));

  /** A project class with its project supertypes, and the library types they end in. */
  const ancestry = (cls: ClassInfo): { own: ClassInfo[]; library: string[] } => {
    const own: ClassInfo[] = [];
    const library = new Set<string>();
    const walk = (c: ClassInfo): void => {
      if (own.includes(c)) return;
      own.push(c);
      for (const parent of [c.superName, ...c.interfaces]) {
        if (!parent) continue;
        const project = classes.get(parent);
        if (project) walk(project);
        else library.add(parent);
      }
    };
    walk(cls);
    return { own, library: [...library] };
  };

  const startup: Root[] = [];
  const live: Root[] = [];
  const liveIds = new Set<string>();
  const addLive = (root: Root): void => {
    live.push(root);
    liveIds.add(id(root.cls.name, root.method));
  };
  /** Methods that run when some object of a project event class is made. */
  const handlersOf = new Map<string, Node[]>();

  /** Every project method a call may land in: the declaration it resolves to, and every override. */
  const targets = (ref: MemberRef): Node[] => {
    const owner = classes.get(ref.owner);
    if (!owner) return [];
    const key = methodKey(ref);
    const found: Node[] = [];
    const declared = ancestry(owner).own.find((c) => methodsOf.get(c.name)!.has(key));
    if (declared) found.push({ cls: declared, method: methodsOf.get(declared.name)!.get(key)! });
    if (ref.name === "<init>") return found;
    const seen = new Set<string>();
    const down = (name: string): void => {
      for (const sub of subtypes.get(name) ?? []) {
        if (seen.has(sub.name)) continue;
        seen.add(sub.name);
        const method = methodsOf.get(sub.name)!.get(key);
        if (method) found.push({ cls: sub, method });
        down(sub.name);
      }
    };
    down(owner.name);
    return found;
  };

  /** Methods whoever holds an object of this class may call without the project's code showing it. */
  const callbacks = new Map<string, Node[]>();
  for (const cls of classes.values()) {
    const { own, library } = ancestry(cls);
    const hooks = library.map((type) => ({ type, known: known(type), callback: LIVE_CALLBACKS.test(type) }));
    const open = hooks.some((h) => !h.known && !h.callback);
    const nodes: Node[] = [];
    for (const declaring of own) {
      for (const method of declaring.methods) {
        if (method.name.startsWith("<") || method.flags & (ACC_STATIC | ACC_PRIVATE)) continue;
        const liveHook = hooks.find((h) => h.known?.live?.includes(method.name) || (h.callback && !OBJECT_METHODS.has(method.name) && !open));
        if (liveHook) addLive({ cls: declaring, method, why: `${short(liveHook.type)} calls ${label(declaring.name, method)}` });
        else if (open || OBJECT_METHODS.has(method.name) || hooks.some((h) => h.callback || h.known?.startup?.includes(method.name))) nodes.push({ cls: declaring, method });
      }
    }
    callbacks.set(cls.name, nodes);

    const acf = [...library, ...own.map((c) => c.name)].some((name) => ACF_COMMAND.test(name));
    const mixin = cls.annotations.includes(MIXIN);
    for (const method of cls.methods) {
      if (byRule.live(cls.name, method.name)) addLive({ cls, method, why: "dev.hotSwap.live names it" });
      if (byRule.startup(cls.name, method.name)) startup.push({ cls, method, why: "dev.hotSwap.startup names it" });
      if (acf && method.annotations.some((a) => ACF_METHOD.test(a))) addLive({ cls, method, why: `a command runs ${label(cls.name, method)}` });
      if (mixin) startup.push({ cls, method, why: `${short(cls.name)} is a Mixin, which is merged into its target at startup` });
      if (method.name === "<clinit>") startup.push({ cls, method, why: `${short(cls.name)}'s static initializer runs once` });
      if (method.name === "<init>" && cls.annotations.some((a) => MOD.has(a))) startup.push({ cls, method, why: `${short(cls.name)} is a @Mod class` });
      if (method.annotations.some((a) => HANDLER.has(a))) {
        const event = parameters(method.desc)[0] ?? "";
        if (LIVE_EVENTS.test(event)) addLive({ cls, method, why: `${short(event)} runs ${label(cls.name, method)}` });
        else if (classes.has(event)) handlersOf.set(event, [...(handlersOf.get(event) ?? []), { cls, method }]);
        else startup.push({ cls, method, why: `${label(cls.name, method)} handles ${short(event)}, which can fire at startup` });
      }
    }
  }
  for (const { jar } of jars) {
    for (const [name, why] of entryClasses(jar)) {
      const cls = classes.get(name);
      for (const method of cls?.methods.filter((m) => m.name === "<init>") ?? []) startup.push({ cls: cls!, method, why: `${short(name)} is made at startup: ${why}` });
    }
  }

  const next = ({ cls, method }: Node): Node[] => {
    const uses = method.code()?.uses;
    const out = (uses?.calls ?? []).flatMap(targets);
    // A function made here for a live event runs later, not now: it is a root of its own.
    for (const lambda of uses?.lambdas ?? []) if (!liveUse(lambda)) out.push(...targets(lambda.target));
    if (method.name === "<init>") {
      out.push(...callbacks.get(cls.name)!.filter((node) => !liveIds.has(id(node.cls.name, node.method))), ...(handlersOf.get(cls.name) ?? []));
    }
    return out;
  };
  for (const cls of classes.values()) {
    for (const method of cls.methods) {
      for (const lambda of method.code()?.uses.lambdas ?? []) {
        const event = liveUse(lambda);
        if (event) for (const node of targets(lambda.target)) addLive({ ...node, why: `${short(event)} runs ${label(node.cls.name, node.method)}` });
      }
    }
  }

  const reach = (roots: Root[], stopAt: (node: Node) => boolean = () => false): Reached => {
    const reached: Reached = new Map();
    const queue: Node[] = [];
    const visit = (node: Node, from: string | undefined, why: string): void => {
      const key = id(node.cls.name, node.method);
      if (reached.has(key) || stopAt(node)) return;
      reached.set(key, { from, why });
      queue.push(node);
    };
    for (const root of roots) visit(root, undefined, root.why);
    for (let node = queue.shift(); node; node = queue.shift()) {
      const from = id(node.cls.name, node.method);
      for (const to of next(node)) visit(to, from, "");
    }
    return reached;
  };
  /** "why the first one runs: A#x → B#y". */
  const explain = (reached: Reached, key: string): string | undefined => {
    const steps: string[] = [];
    for (let at: string | undefined = key; at !== undefined; ) {
      const step: { from: string | undefined; why: string } | undefined = reached.get(at);
      if (!step) return undefined;
      const [cls = "", name = ""] = [at.slice(0, at.indexOf(".")), at.slice(at.indexOf(".") + 1, at.indexOf(" "))];
      steps.unshift(`${short(cls)}#${name}`);
      if (step.from === undefined) {
        if (steps.length === 1) return step.why;
        const path = steps.length > 5 ? [...steps.slice(0, 2), "…", ...steps.slice(-2)] : steps;
        return `${step.why} (${path.join(" → ")})`;
      }
      at = step.from;
    }
    return undefined;
  };

  const atStartup = reach(startup, ({ cls, method }) => method.name !== "<clinit>" && byRule.live(cls.name, method.name) && !byRule.startup(cls.name, method.name));
  const onEvents = reach(live);
  const joins = reach(live.filter((root) => JOIN.test(root.why)));
  return {
    startup: (cls, method) => explain(atStartup, id(cls, method)),
    live: (cls, method) => explain(onEvents, id(cls, method)),
    onJoin: (cls, method) => joins.has(id(cls, method)),
  };
}
