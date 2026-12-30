/** Transport integration checks for the runtime; real game proof lives in run-player-exploration.mjs. */
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { DriverRegistry } from "../src/drivers/DriverRegistry.js";
import { openPlayerExploration } from "../src/explore/PlayerRuntime.js";
import { validateExplorationProfile, type ExplorationAction } from "../src/explore/Profile.js";
import { openActorExploration } from "../src/explore/ActorRuntime.js";
import { MockMacroAgent, toldWindow } from "./mockMacroAgent.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function harness(discovery = true) {
  let stopped = false;
  const calls: Array<{ player: string; method: string; params: Record<string, unknown> }> = [];
  const registry = new DriverRegistry();
  const p = validateExplorationProfile({ version: 1, name: "transport", roots: ["f"], players: ["Alice", "Bob"], actions: [], budget: { settleMs: 0 }, discovery: { commands: true, menus: false } });
  const caps = { command: true, chat: true, containerGui: true, ...(discovery ? { playerDiscovery: true } : {}) };
  registry.register({ id: "transport", kind: "test", cost: 1, advertised: caps, create: async () => {
    let player = ""; let seq = 0;
    const chat: Array<{ seq: number; text: string }> = [];
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/mctp" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    server.on("connection", (ws) => ws.on("message", (data) => {
      const req = JSON.parse(String(data));
      calls.push({ player, method: req.method, params: req.params });
      let result: unknown = { ok: true };
      if (req.method === "session.create") result = { ok: true, sessionId: "test-session", protocolVersion: "1.0", grantedCapabilities: Object.keys(caps) };
      if (req.method === "world.join") player = req.params.username;
      if (req.method === "world.runCommand" && req.params.command === "f success") chat.push({ seq: seq++, text: "success" });
      if (req.method === "world.getPlayerView") result = { ok: true, position: { x: 0, y: 64, z: 0 }, inventory: [], chat };
      if (req.method === "world.suggestCommands") result = { ok: true, commands: ["f create", "op Alice", "f <name>"] };
      if (req.method === "screen.get") result = { ok: true, screen: { kind: "none" } };
      if (req.method === "screen.listElements") result = { ok: true, elements: [] };
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
    }));
    return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/mctp`, stop: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); } };
  } });
  const runtime = await openPlayerExploration({ profile: p, registry, meta: { target: "transport" }, provision: async () => ({ host: "127.0.0.1", port: 1, stop: async () => { stopped = true; } }) });
  cleanup.push(() => runtime.close());
  return { runtime, calls, stopped: () => stopped };
}

const command = (text: string, player = "Alice"): ExplorationAction => ({ id: text, feature: "f", player, steps: [{ verb: "command", args: text }], checks: [{ verb: "assertChat", args: { contains: "success", timeoutMs: 50 } }] });

describe("player exploration MCTP runtime", () => {
  it("replays actor macro prerequisites as the recorded player while unqualified setup stays console", async () => {
    const agent = new MockMacroAgent({ actors: ["Alice"], tickMs: 1, macros: {
      bench: { steps: [] },
      prior: { steps: [{ kind: "expect", text: "done", check: toldWindow("Alice", "done", ["done"]) }] },
    } });
    const { url } = await agent.start();
    cleanup.push(() => agent.stop());
    const profile = validateExplorationProfile({ version: 1, name: "actor replay", backend: "nativeActors", roots: ["f"], players: ["Alice"], actions: [], setup: [
      { verb: "macro", args: { name: "bench" } },
      { player: "Alice", verb: "macro", args: { name: "prior" } },
    ] });
    const runtime = await openActorExploration(profile, async () => ({ host: "127.0.0.1", port: 0, agents: [{ url, advertised: { fakePlayers: true, benchMacros: true } }], stop: async () => {} }));
    cleanup.push(() => runtime.close());
    expect(agent.calls.filter((c) => c.method === "bench.runMacro").map((c) => c.params.as)).toEqual([undefined, "Alice"]);
    expect((await runtime.observe()).evidence).toHaveProperty("backend", "nativeActors");
  });
  it("cannot pass from an earlier action's stale success message", async () => {
    const { runtime } = await harness();
    expect((await runtime.perform(command("f success"))).status).toBe("verified");
    const stale = await runtime.perform(command("f silent"));
    expect(stale.status).toBe("failed");
    expect(stale.detail).toContain("Expected fresh chat");
  });

  it("keeps each connected player's message history and action routing separate", async () => {
    const { runtime, calls } = await harness();
    expect((await runtime.perform(command("f success", "Bob"))).status).toBe("verified");
    expect((await runtime.perform(command("f silent", "Alice"))).status).toBe("failed");
    expect(calls.filter((c) => c.method === "world.runCommand").map((c) => c.player)).toEqual(["Bob", "Alice"]);
    const snapshot = await runtime.observe();
    expect(snapshot.actions.some((a) => a.id === "command:Bob:f create")).toBe(true);
    expect(snapshot.actions.some((a) => a.steps.some((s) => s.args === "op Alice"))).toBe(false);
    expect(snapshot.actions.some((a) => a.steps.some((s) => s.args === "f <name>"))).toBe(false);
  });

  it("blocks fresh-chat assertions when the driver lacks playerDiscovery", async () => {
    const { runtime } = await harness(false);
    const result = await runtime.perform(command("f success"));
    expect(result.status).toBe("blocked");
    expect((await runtime.observe()).limitations.join(" ")).toContain("playerDiscovery unavailable");
  });
});
