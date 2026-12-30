/**
 * Which edits may go into a running JVM, judged on real compiled classes. The JVM's own half is
 * agents/hotswap's test; both together on a real server are tests/e2e/run-dev-hotswap.mjs.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SwapPlan, SwapPlanner, sameBehavior, type SwapDecision } from "../src/dev/hotswap/SwapPlan.js";
import { Jar } from "../src/dev/hotswap/Jar.js";
import type { LifecycleRules } from "../src/dev/hotswap/Lifecycle.js";
import { buildJar, hasJavac, zip } from "./javaBuild.js";

const STUBS = {
  "org/bukkit/event/Listener.java": "package org.bukkit.event; public interface Listener {}",
  "org/bukkit/event/EventHandler.java":
    "package org.bukkit.event; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) public @interface EventHandler { int priority() default 0; }",
  "org/bukkit/event/entity/EntityDamageEvent.java": "package org.bukkit.event.entity; public class EntityDamageEvent { public double damage; }",
  "org/bukkit/event/player/PlayerJoinEvent.java": "package org.bukkit.event.player; public class PlayerJoinEvent {}",
  "org/bukkit/event/world/WorldLoadEvent.java": "package org.bukkit.event.world; public class WorldLoadEvent {}",
  "org/bukkit/command/CommandExecutor.java": "package org.bukkit.command; public interface CommandExecutor { boolean onCommand(String[] args); }",
  "org/bukkit/plugin/java/JavaPlugin.java":
    "package org.bukkit.plugin.java; public abstract class JavaPlugin implements org.bukkit.command.CommandExecutor { public void onEnable() {} public boolean onCommand(String[] a) { return false; } public void register(Object o) {} public void command(String n, org.bukkit.command.CommandExecutor e) {} public void every(Runnable r) {} }",
  "com/mojang/brigadier/Command.java": "package com.mojang.brigadier; public interface Command { int run(Object context); }",
  "lib/Screen.java": "package lib; public abstract class Screen { public void init() {} }",
  "org/spongepowered/asm/mixin/Mixin.java": "package org.spongepowered.asm.mixin; public @interface Mixin {}",
};

const MAIN = `package demo;
import org.bukkit.plugin.java.JavaPlugin;
public final class Demo extends JavaPlugin {
  final Damage damage = new Damage(3);
  static final int LIMIT = 40;
  @Override public void onEnable() {
    register(new Hits(this));
    register(new Cmd.Sub());
    seed();
    command("menu", args -> { Menu menu = new Menu("menu"); menu.init(); return true; });
    every(() -> tick());
    Object late = (com.mojang.brigadier.Command) ctx -> brigadier();
    register(late);
  }
  @Override public boolean onCommand(String[] args) { return shared("command") > 0; }
  void seed() { shared("seed"); }
  void tick() { System.out.println("tick 1"); }
  int brigadier() { return 1; }
  int shared(String who) { return who.length() + 1; }
}
`;
const DAMAGE = `package demo;
public class Damage {
  private final int base;
  Damage(int base) { this.base = base + 0; }
  static final java.util.Map<String, Integer> TABLE = new java.util.HashMap<>();
  static { TABLE.put("a", 1); }
  double at(int level) { double m = 2; for (int i = 0; i < 1; i++) m += 0; return level * m; }
  double unused() { return 1; }
}
`;
const HITS = `package demo;
import org.bukkit.event.*;
public class Hits implements Listener {
  private final Demo demo;
  Hits(Demo demo) { this.demo = demo; }
  @EventHandler public void onHit(org.bukkit.event.entity.EntityDamageEvent e) { e.damage = Math.min(Demo.LIMIT, demo.damage.at(10)); }
  @EventHandler public void onJoin(org.bukkit.event.player.PlayerJoinEvent e) { System.out.println("welcome 1"); }
  @EventHandler public void onWorld(org.bukkit.event.world.WorldLoadEvent e) { System.out.println("world 1"); }
}
`;
const MENU = `package demo;
public class Menu extends lib.Screen {
  final String title;
  Menu(String title) { this.title = title; }
  @Override public void init() { System.out.println("menu 1 " + title); }
}
`;
const MIXIN = `package demo;
@org.spongepowered.asm.mixin.Mixin public class DemoMixin { void inject() { System.out.println("mixin 1"); } }
`;
/** ACF as plugins ship it: inside their jar, under a name of their own. It calls these methods by reflection. */
const COMMAND = `package demo;
import shaded.acf.annotation.*;
public class Cmd extends shaded.acf.BaseCommand {
  public static class Sub extends Cmd {
    @Subcommand("set") public void onSet() { System.out.println("set 1"); }
    public void helper() { System.out.println("helper 1"); }
  }
  public static class NoCommand { @Subcommand("x") public void onX() { System.out.println("x 1"); } }
}
`;
const ACF = {
  "shaded/acf/BaseCommand.java": "package shaded.acf; public abstract class BaseCommand {}",
  "shaded/acf/annotation/Subcommand.java": "package shaded.acf.annotation; @java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME) public @interface Subcommand { String value(); }",
};
const SOURCES: Record<string, string> = { ...ACF, "demo/Cmd.java": COMMAND, "demo/Demo.java": MAIN, "demo/Damage.java": DAMAGE, "demo/Hits.java": HITS, "demo/Menu.java": MENU, "demo/DemoMixin.java": MIXIN };
const RESOURCES = { "plugin.yml": "name: Demo\nmain: demo.Demo\n", "config.yml": "a: 1\n" };

interface Case {
  edit: Array<[file: string, from: string, to: string]>;
  /** What runs the edit again, or why the server restarts. */
  live?: string;
  restart?: RegExp;
  rules?: LifecycleRules;
  rejoin?: boolean;
}
const CASES: Record<string, Case> = {
  "a formula a damage event reaches": { edit: [["Damage", "double m = 2;", "double m = 3.5;"]], live: "EntityDamageEvent runs Hits#onHit" },
  "an event handler": { edit: [["Hits", "10", "20"]], live: "EntityDamageEvent runs Hits#onHit" },
  "a menu a command builds": { edit: [["Menu", "menu 1", "menu 2"]], live: "CommandExecutor runs Demo#lambda$onEnable$0" },
  "a brigadier command": { edit: [["Demo", "return 1;", "return 2;"]], live: "Command runs Demo#lambda$onEnable$2" },
  "an ACF subcommand": { edit: [["Cmd", "set 1", "set 2"]], live: "a command runs Cmd$Sub#onSet" },
  "a public method beside an ACF subcommand": { edit: [["Cmd", "helper 1", "helper 2"]], restart: /nothing shows when Cmd\$Sub#helper runs/ },
  "that annotation on a class that is no command": { edit: [["Cmd", "x 1", "x 2"]], restart: /nothing shows when Cmd\$NoCommand#onX runs/ },
  "a join handler": { edit: [["Hits", "welcome 1", "welcome 2"]], live: "PlayerJoinEvent runs Hits#onJoin", rejoin: true },
  "a formula, moved down by a new comment": { edit: [["Damage", "  double at(", "  // new\n\n  double at("]], live: undefined },
  "startup itself": { edit: [["Demo", '"menu"', '"menus"']], restart: /Demo#onEnable runs at startup/ },
  "a method that startup and a command both call": { edit: [["Demo", "+ 1;", "+ 2;"]], restart: /Demo#shared runs at startup.*onEnable → Demo#seed → Demo#shared/ },
  "a repeating task startup makes": { edit: [["Demo", "tick 1", "tick 2"]], restart: /Demo#tick runs at startup/ },
  "a constructor startup runs": { edit: [["Damage", "base + 0", "base + 1"]], restart: /Damage#<init> runs at startup/ },
  "a handler of an event that fires at startup": { edit: [["Hits", "world 1", "world 2"]], restart: /WorldLoadEvent, which can fire at startup/ },
  "a static initializer": { edit: [["Damage", '"a", 1', '"a", 2']], restart: /static initializer/ },
  "a method nothing calls": { edit: [["Damage", "return 1;", "return 2;"]], restart: /nothing shows when Damage#unused runs/ },
  "a new field": { edit: [["Damage", "private final int base;", "private final int base; int extra;"]], restart: /Damage gained, lost or changed a field/ },
  "a new method": { edit: [["Damage", "double unused()", "double more() { return 2; } double unused()"]], restart: /gained, lost or changed/ },
  "a new class": { edit: [["Damage", "public class Damage", "class Extra {} public class Damage"]], restart: /new files \(demo\/Extra\.class\)/ },
  "a constant": { edit: [["Demo", "LIMIT = 40", "LIMIT = 50"]], restart: /an annotation, constant or signature changed in Demo/ },
  "an annotation": { edit: [["Hits", "@EventHandler public void onHit", "@EventHandler(priority = 2) public void onHit"]], restart: /annotation, constant or signature changed in Hits/ },
  "a Mixin": { edit: [["DemoMixin", "mixin 1", "mixin 2"]], restart: /DemoMixin is a Mixin/ },
  "one live edit and one startup edit": { edit: [["Damage", "double m = 2;", "double m = 3.5;"], ["Demo", '"menu"', '"menus"']], restart: /Demo#onEnable runs at startup/ },
  "a task the target calls live": { edit: [["Demo", "tick 1", "tick 2"]], rules: { live: ["demo.Demo#tick"] }, live: "dev.hotSwap.live names it" },
  "a formula the target calls startup": { edit: [["Damage", "double m = 2;", "double m = 3.5;"]], rules: { startup: ["demo.Damage"] }, restart: /dev.hotSwap.startup names it/ },
};

describe.skipIf(!hasJavac)("deciding whether an edit can be hot-swapped", () => {
  let root: string;
  let original: Buffer;
  const built = new Map<string, Buffer>();
  const build = (edit: Case["edit"] = []): Promise<Buffer> => {
    const sources = { ...SOURCES };
    for (const [file, from, to] of edit) {
      const path = `demo/${file}.java`;
      if (!sources[path]!.includes(from)) throw new Error(`${file} has no ${from}`);
      sources[path] = sources[path]!.replace(from, () => to);
    }
    return buildJar(root, sources, STUBS, RESOURCES);
  };
  const decide = (after: Buffer, rules?: LifecycleRules, others: Buffer[] = []): SwapDecision =>
    new SwapPlanner(rules).decide([{ name: "demo.jar", before: original, after }], others, true);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "mct-swap-"));
    original = await build();
    const names = Object.keys(CASES);
    for (let i = 0; i < names.length; i += 6) await Promise.all(names.slice(i, i + 6).map(async (name) => built.set(name, await build(CASES[name]!.edit))));
  }, 120_000);
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it.each(Object.entries(CASES))("%s", (name, { live, restart, rules, rejoin = false }) => {
    const decision = decide(built.get(name)!, rules);
    if (restart) expect(decision).toEqual({ restart: expect.stringMatching(restart) });
    else expect(decision).toMatchObject({ plan: { triggers: live ? [expect.stringContaining(live)] : [], rejoin } });
  });

  it("finds the jar's class loader by the project's own classes, not by a library in the jar that others may have too", () => {
    const { plan } = decide(built.get("a formula a damage event reaches")!) as { plan: SwapPlan };
    expect(plan.siblings).toEqual(expect.arrayContaining(["demo.Demo", "demo.Damage"]));
    expect(plan.siblings.filter((name) => name.startsWith("shaded."))).toEqual([]);
  });

  it("restarts for a changed resource, and for what another project jar calls at startup", async () => {
    const files = Object.fromEntries(new Jar(original).names().map((name) => [name, new Jar(original).read(name)!]));
    expect(decide(zip({ ...files, "config.yml": "a: 2\n" }))).toEqual({ restart: expect.stringContaining("config.yml changed") });

    const formula = built.get("a formula a damage event reaches")!;
    const companion = await buildJar(
      root,
      { "demo/Tool.java": "package demo; public class Tool extends org.bukkit.plugin.java.JavaPlugin { public void onEnable() { new Damage(1).at(1); } }" },
      { ...STUBS, "demo/Damage.java": DAMAGE },
      { "plugin.yml": "name: Tool\nmain: demo.Tool\n" },
    );
    expect(decide(formula)).toHaveProperty("plan");
    expect(decide(formula, undefined, [companion])).toEqual({ restart: expect.stringMatching(/Damage#at runs at startup.*Tool#onEnable/) });
  });

  it("sees the same code in two builds, and another formula as different", () => {
    const damage = (jar: Buffer): Buffer => new Jar(jar).read("demo/Damage.class")!;
    const moved = damage(built.get("a formula, moved down by a new comment")!);
    expect(moved.equals(damage(original))).toBe(false);
    expect(sameBehavior(damage(original), moved)).toBe(true);
    expect(sameBehavior(damage(original), damage(built.get("a formula a damage event reaches")!))).toBe(false);
  });

  it("restarts when a jar can't be read", () => {
    expect(decide(Buffer.from("not a jar"))).toEqual({ restart: expect.stringContaining("could not be compared") });
  });
});
