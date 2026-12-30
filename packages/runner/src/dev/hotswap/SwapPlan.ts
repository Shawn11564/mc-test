/**
 * Can this edit go into the running JVM? Compares the loaded build of a jar with the new one
 * and answers with the classes to redefine, or with the reason a restart is needed. Only an
 * edit inside methods that run anew on each use passes; everything else restarts.
 */
import { MIXIN, MOD, descriptorClasses, label, lifecycleOf, type LifecycleRules } from "./Lifecycle.js";
import { changedMethods, methodKey, parseClass, type ClassInfo } from "./ClassFile.js";
import { Jar } from "./Jar.js";

export interface SwapClass {
  /** Binary name, as the JVM's class loaders know it. */
  name: string;
  before: Buffer;
  after: Buffer;
}

export interface SwapPlan {
  classes: SwapClass[];
  /**
   * The project's own classes near the edit: one of them that is loaded shows which class loader to use.
   * Not every class of the jar: other plugins may have the same library in theirs.
   */
  siblings: string[];
  /** For each changed method, what runs it again. */
  triggers: string[];
  /** A changed method runs when a player joins, so whoever is online has to join again. */
  rejoin: boolean;
}

export type SwapDecision = { plan: SwapPlan } | { restart: string };

export interface JarChange {
  name: string;
  before: Buffer;
  after: Buffer;
}

const CLASS = /\.class$/;
const methodTraits = (c: ClassInfo): string => c.methods.map((m) => `${methodKey(m)} ${m.traits}`).sort().join("\n");
const some = (names: string[]): string => names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
const binaryName = (entry: string): string => entry.replace(CLASS, "").replaceAll("/", ".");

/** Keeps parsed classes between applies: most of a jar is the same in the next build. */
export class SwapPlanner {
  private cache = new Map<string, ClassInfo>();

  constructor(private readonly rules: LifecycleRules = {}) {}

  private classesOf(jar: Jar, used: Map<string, ClassInfo>): ClassInfo[] {
    return jar.names().filter((name) => CLASS.test(name) && !/^META-INF\/|(?:^|\/)(?:module|package)-info\.class$/.test(name)).map((name) => {
      const key = `${name}:${jar.crc(name)}`;
      const info = this.cache.get(key) ?? parseClass(jar.read(name)!);
      used.set(key, info);
      return info;
    });
  }

  /** `changes` are one side's edited jars, `others` its other project jars, `bukkit` whether that side loads plugins. */
  decide(changes: JarChange[], others: Buffer[], bukkit: boolean): SwapDecision {
    try {
      return this.compare(changes, others, bukkit);
    } catch (err) {
      return { restart: `the build could not be compared with the loaded one: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private compare(changes: JarChange[], others: Buffer[], bukkit: boolean): SwapDecision {
    const swaps: Array<SwapClass & { from: ClassInfo; to: ClassInfo; jar: Jar }> = [];
    const newJars: Jar[] = [];
    for (const change of changes) {
      const [before, after] = [new Jar(change.before), new Jar(change.after)];
      newJars.push(after);
      const { changed, added, removed } = before.differences(after);
      if (added.length) return { restart: `${change.name} has new files (${some(added)})` };
      if (removed.length) return { restart: `${change.name} lost files (${some(removed)})` };
      const other = changed.filter((name) => !CLASS.test(name) || name.startsWith("META-INF/"));
      if (other.length) return { restart: `${some(other)} changed in ${change.name}, which is read at startup` };
      for (const entry of changed) {
        const swap = { name: binaryName(entry), before: before.read(entry)!, after: after.read(entry)! };
        swaps.push({ ...swap, from: parseClass(swap.before), to: parseClass(swap.after), jar: after });
      }
    }

    for (const { from, to, name, jar } of swaps) {
      if (to.name !== name.replaceAll(".", "/")) return { restart: `${name} is not where its name says` };
      if (from.shape !== to.shape) return { restart: `${to.name.split("/").pop()} gained, lost or changed a field, a method or a parent, which a running JVM can't take` };
      if (from.traits !== to.traits || methodTraits(from) !== methodTraits(to)) {
        return { restart: `an annotation, constant or signature changed in ${to.name.split("/").pop()}` };
      }
      if (to.annotations.includes(MIXIN)) return { restart: `${to.name.split("/").pop()} is a Mixin` };
      // Paper remaps a whole jar like this before it loads it, which can't be repeated for one class.
      if (bukkit && to.classRefs.some((ref) => /^(?:net\/minecraft|org\/bukkit\/craftbukkit)\//.test(ref)) && !/^paperweight-mappings-namespace: *mojang/im.test(jar.text("META-INF/MANIFEST.MF") ?? "")) {
        return { restart: `${to.name.split("/").pop()} uses Minecraft's own classes, whose names Paper may translate at startup` };
      }
    }

    const used = new Map<string, ClassInfo>();
    const all = [...newJars, ...others.map((buf) => new Jar(buf))].map((jar) => ({ jar, classes: this.classesOf(jar, used) }));
    this.cache = used;
    const packageOf = (name: string): string => name.slice(0, name.lastIndexOf("/") + 1);
    const edited = new Set(swaps.map((s) => packageOf(s.to.name)));
    const siblings = all.slice(0, newJars.length).flatMap(({ jar, classes }) => {
      const main = descriptorClasses(jar);
      return classes.filter((c) => main.has(c.name) || edited.has(packageOf(c.name)) || c.annotations.some((a) => MOD.has(a))).map((c) => c.name.replaceAll("/", "."));
    });
    const lifecycle = lifecycleOf(all, this.rules);
    const triggers = new Set<string>();
    let rejoin = false;
    for (const { from, to } of swaps) {
      for (const method of changedMethods(from, to)) {
        if (method.name === "<clinit>") return { restart: `${label(to.name, method)} is a static initializer, which runs once` };
        const atStartup = lifecycle.startup(to.name, method);
        if (atStartup) return { restart: `${label(to.name, method)} runs at startup: ${atStartup}` };
        const live = lifecycle.live(to.name, method);
        if (!live) return { restart: `nothing shows when ${label(to.name, method)} runs (dev.hotSwap.live can name it if every use runs it anew)` };
        triggers.add(live);
        rejoin ||= lifecycle.onJoin(to.name, method);
      }
    }
    return { plan: { classes: swaps.map(({ name, before, after }) => ({ name, before, after })), siblings, triggers: [...triggers], rejoin } };
  }
}

/** Do two versions of a class do the same? Annotations and debug info aside: a JVM doesn't give those back unchanged. */
export function sameBehavior(a: Buffer, b: Buffer): boolean {
  const [x, y] = [parseClass(a), parseClass(b)];
  return x.name === y.name && x.shape === y.shape && changedMethods(x, y).length === 0;
}
