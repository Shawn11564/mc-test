/**
 * `mc-test explore` (commandcenter spec/50 D3, D8, FM-G): an Explore session's
 * tools. What matters is the boundary: the only write is `propose`, it can only
 * ADD one proposed expectation (touching no other line of the file), and a run
 * is judged by the runner exactly as a Validate run's would be. The MCP framing
 * is driven over real streams against the scripted agent.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parse } from "yaml";
import { MctpClient } from "../src/drivers/MctpClient.js";
import { Session } from "../src/engine/Session.js";
import { addProposal } from "../src/features/Propose.js";
import { exploreTools, observeMacro, NOTHING } from "../src/explore/Explore.js";
import { serveMcp } from "../src/mcp/StdioMcp.js";
import { MockMacroAgent, toldWindow } from "./mockMacroAgent.js";

const FIXTURE = readFileSync(new URL("../../../tests/fixtures/features-project/mc-test/features.yml", import.meta.url), "utf8");

/** Lines that went and came (LCS diff). */
function lineDiff(a: string, b: string): { removed: number; added: number } {
  const x = a.split("\n");
  const y = b.split("\n");
  const lcs = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) lcs[i]![j] = x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  return { removed: x.length - lcs[0]![0]!, added: y.length - lcs[0]![0]! };
}

describe("addProposal: Explore's only write", () => {
  const proposal = {
    feature: "tickets.once",
    id: "tickets.once.ask-again",
    text: "Asking the desk again repeats why.",
    told: "You already have a ticket",
    how: { macro: "ticket.twice", args: "Bob" },
    source: "Claude (Explore): asked twice, was told the same",
  };

  it("adds one proposed expectation under its feature, and changes no other line", () => {
    const out = addProposal(FIXTURE, proposal);
    expect(lineDiff(FIXTURE, out)).toEqual({ removed: 0, added: 6 });
    expect(out).toContain(`      - id: tickets.once.ask-again
        text: "Asking the desk again repeats why."
        told: "You already have a ticket"
        how: { macro: ticket.twice, args: Bob }
        state: proposed
        source: "Claude (Explore): asked twice, was told the same"
  - id: desk.open`);
    const file = parse(out) as { features: Array<{ id: string; expectations: Array<{ id: string; state: string }> }> };
    expect(file.features.find((f) => f.id === "tickets.once")!.expectations.map((e) => `${e.id}:${e.state}`)).toEqual([
      "tickets.once.refused:approved",
      "tickets.once.desk-says-so:proposed",
      "tickets.once.ask-again:proposed",
    ]);
  });

  it("creates the feature when the file has none by that id", () => {
    const out = addProposal(FIXTURE, { ...proposal, feature: "tickets.queue", section: "2.3 The queue", id: "tickets.queue.order" });
    expect(lineDiff(FIXTURE, out)).toEqual({ removed: 0, added: 9 });
    expect(out.endsWith(`  - id: tickets.queue
    section: "2.3 The queue"
    expectations:
      - id: tickets.queue.order
        text: "Asking the desk again repeats why."
        told: "You already have a ticket"
        how: { macro: ticket.twice, args: Bob }
        state: proposed
        source: "Claude (Explore): asked twice, was told the same"
`)).toBe(true);
  });

  it("starts the list of a feature that has none, and keeps a CRLF file CRLF", () => {
    const empty = "features:\r\n  - id: a\r\n    expectations: []\r\n";
    const out = addProposal(empty, { ...proposal, feature: "a", id: "a.one", how: { hand: "Look." } });
    expect(out).toBe(
      'features:\r\n  - id: a\r\n    expectations:\r\n      - id: a.one\r\n        text: "Asking the desk again repeats why."\r\n' +
        '        told: "You already have a ticket"\r\n        how: { hand: Look. }\r\n        state: proposed\r\n' +
        '        source: "Claude (Explore): asked twice, was told the same"\r\n',
    );
  });

  it("never rewrites: an existing id, a bad id or a muddled how is refused", () => {
    expect(() => addProposal(FIXTURE, { ...proposal, id: "tickets.once.refused" })).toThrow(/exists already/);
    expect(() => addProposal(FIXTURE, { ...proposal, id: "Tickets Again" })).toThrow(/isn't a dotted lower-case id/);
    expect(() => addProposal(FIXTURE, { ...proposal, how: { macro: "m", hand: "x" } as never })).toThrow(/exactly one of/);
  });
});

describe("observe's one-off macro", () => {
  it("runs the command, carrying on if it's refused, then keeps the window open the whole time", () => {
    expect(observeMacro("explore.observe1", "Dave", 3, "/faction ally North", "Dave")).toBe(
      `macro explore.observe1\n  -/actor Dave cmd faction ally North\n  expect Dave not told "${NOTHING}" within 3s\nend\n`,
    );
    expect(observeMacro("explore.observe2", "Bob", 2)).toBe(`macro explore.observe2\n  expect Bob not told "${NOTHING}" within 2s\nend\n`);
  });
});

describe("a bench still booting", () => {
  it("is what a tool says, rather than holding the call past the client's patience", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mctest-explore-"));
    const tools = exploreTools({ session: () => new Promise(() => {}), featuresPath: join(dir, "features.yml"), root: dir, macroFolders: [], bootWaitMs: 50 });
    await expect(tools.find((t) => t.name === "run_macro")!.run({ name: "greet" })).rejects.toThrow(/still booting \(\d+ s so far\)\. Call again in a minute\./);
    // Tools that need no bench still answer.
    expect(await tools.find((t) => t.name === "macros")!.run({})).toBe("No macros in the project's macro folders.");
  });
});

describe("the MCP server", () => {
  let agent: MockMacroAgent | undefined;
  const clients: MctpClient[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {});
    await agent?.stop();
    agent = undefined;
  });

  it("lists the tools, runs a macro judged by the runner, and proposes — the file's only write", async () => {
    agent = new MockMacroAgent({
      macros: {
        greet: {
          steps: [
            { kind: "command", text: '/tellraw Bob {"text":"Your ticket is #42."}' },
            { kind: "expect", text: 'expect Bob told "ticket is #42"', check: toldWindow("Bob", "ticket is #42", ["Your ticket is #42."]) },
          ],
        },
      },
    });
    const { url } = await agent.start();
    const client = new MctpClient();
    clients.push(client);
    await client.connect(url);
    const session = new Session(client);
    await session.create({ protocolVersion: "1.0", requiredCapabilities: ["benchMacros"] });
    const dir = mkdtempSync(join(tmpdir(), "mctest-explore-"));
    const featuresPath = join(dir, "features.yml");
    writeFileSync(featuresPath, FIXTURE);

    const input = new PassThrough();
    const output = new PassThrough();
    const frames: Array<{ id?: number; result?: any; error?: any }> = [];
    let buffer = "";
    output.on("data", (d) => {
      buffer += String(d);
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        frames.push(JSON.parse(buffer.slice(0, nl)));
        buffer = buffer.slice(nl + 1);
      }
    });
    const done = serveMcp(
      exploreTools({ session: async () => session, featuresPath, root: dir, macroFolders: [] }),
      { name: "mc-test-explore", version: "1", instructions: "explore" },
      input,
      output,
    );
    let id = 0;
    const call = async (method: string, params: unknown) => {
      const mine = ++id;
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`);
      for (let i = 0; i < 200 && !frames.some((f) => f.id === mine); i++) await new Promise((r) => setTimeout(r, 10));
      return frames.find((f) => f.id === mine)!;
    };

    const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, instructions: "explore" });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const list = await call("tools/list", {});
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(["macros", "run_macro", "observe", "act", "menu", "spawn", "note", "propose"]);

    const ran = await call("tools/call", { name: "run_macro", arguments: { name: "greet", args: "Bob" } });
    expect(ran.result.isError).toBeUndefined();
    expect(ran.result.content[0].text).toMatch(/^PASS: greet who=Bob \(as Server\)/);
    expect(ran.result.content[0].text).toContain('actual:   Bob was told "Your ticket is #42."');

    const before = readFileSync(featuresPath, "utf8");
    const proposed = await call("tools/call", {
      name: "propose",
      arguments: { feature: "tickets.once", id: "tickets.once.ask-again", text: "Asking again repeats why.", how: { macro: "ticket.twice", args: "Bob" }, source: "asked twice" },
    });
    expect(proposed.result.content[0].text).toMatch(/^Proposed tickets\.once\.ask-again \(state: proposed\)/);
    const after = readFileSync(featuresPath, "utf8");
    expect(lineDiff(before, after)).toEqual({ removed: 0, added: 5 });
    expect(after).toContain('source: "Claude (Explore): asked twice"');

    // Errors come back as tool errors, never a crash.
    const observe = await call("tools/call", { name: "observe", arguments: { who: "Bob" } });
    expect(observe.result).toMatchObject({ isError: true });
    expect(observe.result.content[0].text).toMatch(/observe needs a macro folder the bench reads/);
    const act = await call("tools/call", { name: "act", arguments: { actor: "Bob", verb: "chat", args: { message: "hi" } } });
    expect(act.result.isError).toBe(true);
    const unknown = await call("tools/call", { name: "write_file", arguments: {} });
    expect(unknown.error).toMatchObject({ code: -32602 });

    input.end();
    await done;
  });
});
