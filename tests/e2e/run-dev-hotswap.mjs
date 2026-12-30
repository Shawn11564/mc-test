#!/usr/bin/env node
/**
 * Hot swap on real servers (docs/PERSISTENT_DEV_PLAN.md phases 4 and 5). Every edit is judged by a check
 * that passes only on the new code, and process ids show what restarted.
 *   --lane=live     Paper: the edits that may go into the running server, then the same checks from a clean boot
 *   --lane=restart  Paper: the edits that must restart it, a failed build, an edit that was never built
 *   --lane=client [--loader=fabric|neoforge|forge]   a rendered client's mod and the plugin of its Paper server
 *   --lane=server --loader=fabric|neoforge|forge     a mod on that loader's own server
 *   --lane=both [--loader=…]                         one mod on a modded server and its client, which can't take the edit
 *   --lane=mcp      Paper: the whole loop through `mc-test dev mcp`, as an agent drives it
 * Prereqs: tests/e2e/dev/harness.mjs.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { CLI, CLIENT_GUI, lane, runLane } from "./dev/harness.mjs";

const COMBAT = "tests/e2e/dev/combat.mctest.yml";
const MODDED = "tests/e2e/dev/modded-clean.mctest.yml";
const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const which = arg("lane", "live");
const loader = arg("loader", "fabric");

/** An MCP client on the server's own stdio. `call` answers like the harness's `dev`, plus the parsed answer. */
function mcp(s) {
  const child = spawn(process.execPath, [CLI, "dev", "mcp", "--matrix", s.matrix], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line); // anything but a frame on stdout is a failure
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
  });
  child.once("exit", () => waiting.forEach((done) => done({ isError: true, content: [{ text: "the MCP server ended" }] })));
  let id = 0;
  const ask = (method, params) =>
    new Promise((done) => {
      waiting.set(++id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    ask,
    call: async (name, args = {}) => {
      const t = Date.now();
      const { isError, content } = await ask("tools/call", { name, arguments: { session: s.name, ...args } });
      const out = content[0].text;
      return { exit: isError ? 2 : JSON.parse(out).ok ? 0 : 1, out, ms: Date.now() - t, answer: isError ? undefined : JSON.parse(out) };
    },
    end: () => child.stdin.end(),
  };
}

const lanes = {
  /** One edit after another; the check carries every line changed so far. */
  live: async (s) => {
    const { pid } = s.status().server;
    let check = COMBAT;
    s.expect("the check passes on the first build", s.test(check), 0);
    const EDITS = [
      ["a damage formula", "Damage.java", "multiplier = 2;", "multiplier = 3.5;", "equals: 20 ", "equals: 35 ", "EntityDamageByEntityEvent runs CombatListener#onHit"],
      ["a menu a command builds", "Combat.java", "Kit sword", "Kit blade", "Kit sword", "Kit blade", "CommandExecutor runs Combat#lambda$onEnable$1"],
      ["an entity's constructor", "Dummy.java", "Dummy one", "Dummy two", "Dummy one", "Dummy two", "CommandExecutor runs Combat#lambda$onEnable$0"],
      ["what a join does", "CombatListener.java", "Welcome one", "Welcome two", "Welcome one", "Welcome two", "PlayerJoinEvent runs CombatListener#onJoin"],
      ["a method the target calls live", "Combat.java", "return 7;", "return 8;", "equals: 7 ", "equals: 8 ", "dev.hotSwap.live names it"],
    ];
    for (const [what, file, from, to, line, newLine, trigger] of EDITS) {
      s.edit(s.combatSource(file), from, to);
      s.expect(`${what} is hot-swapped`, s.dev("apply"), 0, "Hot-swapped, nothing restarted", trigger);
      s.expect(`control: the old expectation fails`, s.test(check), 1);
      check = s.variant(check, line, newLine);
      s.expect(`the new one passes`, s.test(check), 0, "known state — in-place", "hot-swapped");
    }
    s.edit(s.combatSource("Damage.java"), "final class Damage {", "// moved\n\nfinal class Damage {");
    s.expect("a comment changes no method", s.dev("apply"), 0, "Hot-swapped", "no method's code changed");
    s.check("all on the first server process", s.status().server.pid === pid && s.status().server.boots === 1);
    s.expect("an unchanged build loads nothing", s.dev("apply"), 0, "Nothing restarted");

    // Does the session agree with a clean start?
    s.expect("the packaged jar does the same after a clean restart", s.test(check, "--reset", "clean"), 0, "known state — clean-restart");
    s.check("that was a new process on the swapped build", s.status().server.pid !== pid && s.status().artifacts.every((a) => a.how === "boot" && !a.stale));
    s.expect("and in an ordinary run", s.fresh(check), 0);
  },

  restart: async (s) => {
    let check = COMBAT;
    let { pid } = s.status().server;
    const restarts = (label, r, why) => {
      s.expect(label, r, 0, "Restarted server", "not hot-swapped", why);
      const now = s.status().server.pid;
      s.check("it is a new process", now !== pid);
      pid = now;
    };
    const EDITS = [
      ["startup code", "Combat.java", "enabled one", "enabled two", "enabled one", "enabled two", "Combat#onEnable runs at startup"],
      ["a new field", "Damage.java", "    double at(", "    double scale = 1.5;\n\n    double at(", "", "", "Damage gained, lost or changed a field"],
      ["a config default", "config.yml", "reward: 5", "reward: 6", "equals: 5 ", "equals: 6 ", "config.yml changed"],
      ["a method nothing shows the caller of", "Combat.java", "return 7;", "return 8;", "equals: 7 ", "equals: 8 ", "nothing shows when Combat#bonus runs"],
    ];
    for (const [what, file, from, to, line, newLine, why] of EDITS) {
      s.edit(s.combatSource(file), from, to);
      restarts(`${what} restarts the server`, s.dev("apply"), why);
      if (line) check = s.variant(check, line, newLine);
      s.expect("the new behavior is there", s.test(check), 0);
    }
    s.edit(s.combatSource("Damage.java"), "multiplier = 2;", "multiplier = 3.5;");
    s.edit(s.combatSource("Combat.java"), "enabled two", "enabled three");
    restarts("a live and a startup edit together restart it", s.dev("apply"), "Combat#onEnable runs at startup");
    check = s.variant(s.variant(check, "equals: 20 ", "equals: 35 "), "enabled two", "enabled three");
    s.expect("both are there", s.test(check), 0);

    s.edit(s.combatSource("Damage.java"), "multiplier = 3.5;", "multiplier = 4;");
    restarts("a live edit restarts it when asked to", s.dev("apply", "--restart"), "a restart was asked for");
    s.expect("the new formula is there", s.test(s.variant(check, "equals: 35 ", "equals: 40 ")), 0);

    s.edit(s.combatSource("Damage.java"), "multiplier = 4;", "multiplier = 5;");
    s.expect("an edit that was never built can't be checked", s.test(check), 2, "Damage.java changed after the build this session runs");
    s.edit(s.combatSource("Damage.java"), "multiplier = 5;", "multiplier = five;");
    s.expect("a failed build is not verified", s.dev("apply"), 1, "NOT verified");
    s.expect("nor can the old build stand in for it", s.test(check), 2, "changed after the build");
    s.check("the old server is still up", s.status().server.pid === pid);
  },

  client: async (s) => {
    const before = s.status();
    s.expect("the check passes on the first build", s.test(CLIENT_GUI), 0);
    s.edit(s.modSource, "Region loaded: ", "Region loaded (edited): ");
    s.edit(s.pluginSource.replace("OpenRegionsPlugin", "RegionsStateProvider"), "return store.has(", "return !store.has(");
    s.expect("a screen's button and a plugin's query are hot-swapped together", s.dev("apply"), 0, "Hot-swapped, nothing restarted", "replaced on the server and the client");
    const now = s.status();
    s.check("on the same client and server", now.client.pid === before.client.pid && now.server.pid === before.server.pid);
    // The surviving client still has the region the first check made, so the next ones make another.
    const check = s.variant(CLIENT_GUI, "Sanctuary", "Haven");
    s.expect("control: the old expectation fails", s.test(check), 1);
    const clientOnly = s.variant(s.variant(CLIENT_GUI, "Sanctuary", "Oasis"), "Region loaded: ", "Region loaded (edited): ");
    s.expect("control: so does one with only the client's half", s.test(clientOnly), 1);
    const edited = s.variant(s.variant(clientOnly, "Oasis", "Refuge"), "expect: true", "expect: false");
    s.expect("the new one passes", s.test(edited), 0, "known state — in-place", "hot-swapped");
    const shot = s.dev("screenshot");
    s.expect("the client can be photographed", shot, 0, ".png");
    s.expect("the packaged jar does the same in new processes", s.test(edited, "--reset", "clean"), 0, "known state — clean-restart");
    s.check("the client is a new process", s.status().client.pid !== before.client.pid);
  },

  server: async (s) => {
    const { pid } = s.status().server;
    s.expect("the check passes on the first build", s.test(MODDED), 0);
    s.edit(s.modSource, "return n * 2;", "return n * 3;");
    s.expect("a method a query calls is hot-swapped", s.dev("apply"), 0, "Hot-swapped, nothing restarted", "McTestStateProvider calls DevFixture#query");
    s.expect("control: the old expectation fails", s.test(MODDED), 1);
    const check = s.variant(MODDED, "equals: 20 ", "equals: 30 ");
    s.expect("the new one passes", s.test(check), 0, "hot-swapped");
    s.check("on the same server", s.status().server.pid === pid);
    s.edit(s.modSource, 'BUILD = "one"', 'BUILD = "two"');
    s.expect("a constant restarts it", s.dev("apply"), 0, "Restarted server", "not hot-swapped: an annotation, constant or signature changed");
    s.expect("both edits are there", s.test(s.variant(check, '"one"', '"two"')), 0);
  },

  both: async (s) => {
    const before = s.status();
    s.expect("the check passes on the first build", s.test(MODDED), 0);
    s.edit(s.modSource, "return n * 2;", "return n * 3;");
    // The client has the mod's file but never used a class of it: the first use would read the old jar.
    s.expect("an edit only the server could take restarts both", s.dev("apply"), 0, "Restarted both", "not hot-swapped: on the client, ", "none of the jar's classes is loaded");
    const now = s.status();
    s.check("both are new processes, and the client is back in the world", now.server.pid !== before.server.pid && now.client.pid !== before.client.pid && now.client.inWorld, JSON.stringify(now));
    s.expect("the new check passes", s.test(s.variant(MODDED, "equals: 20 ", "equals: 30 ")), 0);
  },

  mcp: async (s) => {
    const agent = mcp(s);
    await agent.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lane", version: "1" } });
    s.check("ten tools are offered", (await agent.ask("tools/list", {})).tools.length === 10);
    if (!s.expect("dev_start", await agent.call("dev_start", { target: s.name }), 0)) return agent.end();
    let r = await agent.call("dev_test", { files: [COMBAT] });
    s.expect("dev_test passes on the first build", r, 0, '"passed": 1');

    s.edit(s.combatSource("Damage.java"), "multiplier = 2;", "multiplier = 3.5;");
    s.expect("dev_test refuses an edit that isn't loaded", await agent.call("dev_test", { files: [COMBAT] }), 2, "refused", "dev apply");
    r = await agent.call("dev_apply");
    s.expect("dev_apply hot-swaps it", r, 0, '"action": "hot-swap"', "EntityDamageByEntityEvent runs CombatListener#onHit");
    const loaded = r.answer?.classes;
    s.check("and names the class", loaded?.join() === "com.example.combat.Damage", r.out);
    r = await agent.call("dev_test", { files: [COMBAT] });
    s.expect("the old expectation fails, as an answer", r, 1, '"failed": 1', "combat.eventDamage");
    r = await agent.call("dev_test", { files: [s.variant(COMBAT, "equals: 20 ", "equals: 35 ")] });
    s.expect("the new one passes, on the swapped build", r, 0, '"passed": 1', '"how": "hot swap"');
    r = await agent.call("dev_inspect", { query: "combat.eventDamage", plugin: "DevCombat", block: { x: 0, y: -64, z: 0 } });
    s.expect("dev_inspect reads live state", r, 0, "35", "minecraft:bedrock");

    s.edit(s.combatSource("Damage.java"), "multiplier = 3.5;", "multiplier = five;");
    s.expect("a failed build comes with the compiler's words", await agent.call("dev_apply"), 1, "NOT verified", "cannot find symbol");
    s.edit(s.combatSource("Damage.java"), "multiplier = five;", "multiplier = 3.5;");
    s.edit(s.combatSource("Combat.java"), "enabled one", "enabled two");
    s.expect("a startup edit restarts the server, and says why", await agent.call("dev_apply"), 0, '"action": "server"', "Combat#onEnable runs at startup");
    s.expect("dev_logs shows the new boot only", await agent.call("dev_logs", { lines: 400 }), 0, "DevCombat");
    s.expect("dev_reset", await agent.call("dev_reset"), 0, '"verified": true');
    s.expect("no client, no screenshot", await agent.call("dev_screenshot"), 2, "no rendered client");
    s.expect("dev_stop", await agent.call("dev_stop"), 0);
    agent.end();
  },
};

const options = {
  live: { combat: true, hotSwap: { live: ["com.example.combat.Combat#bonus"] } },
  restart: { combat: true, hotSwap: true },
  client: { client: true, loader, hotSwap: true },
  server: { modded: true, loader, hotSwap: true },
  both: { modded: true, client: true, loader, hotSwap: true },
  mcp: { combat: true, hotSwap: true },
}[which];
await runLane(lane(`dev-hotswap-${which}${["client", "server", "both"].includes(which) ? `-${loader}` : ""}`, options), async (s) => {
  if (which === "mcp" || s.expect("start", s.start(), 0, "hot swap on")) await lanes[which](s);
});
