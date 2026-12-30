/**
 * `mc-test dev mcp`: a dev session as MCP tools for an agent. Every tool runs the matching
 * `mc-test dev … --json` command and hands back what it printed, so the two can't disagree.
 * This is not MCTP: nothing here reaches the game except through the session.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { McpTool } from "../mcp/StdioMcp.js";

export const DEV_INSTRUCTIONS = `One Minecraft server, and a rendered client if the target has one, kept running while you change a plugin or mod.
The loop: dev_start once, then edit, dev_apply, dev_test, and again. dev_apply builds and picks the cheapest way to load the edit that is safe: hot swap where the target allows it, else a restart of the side that changed; it says which and why.
Read "ok" in every answer. "refused" means nothing was done. An edit is verified only by a dev_test after a dev_apply that said ok.
Before you call the work finished, run dev_test with reset "clean", then the same checks with mc-test run, which starts from nothing. If they disagree with the session, trust the clean run.
dev_stop when done.`;

const text = (description: string) => ({ type: "string", description });
const yes = (description: string) => ({ type: "boolean", description });
const point = (extra: Record<string, unknown> = {}) => ({
  type: "object",
  properties: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" }, ...extra },
  required: ["x", "y", "z", ...Object.keys(extra)],
});

interface DevTool {
  description: string;
  properties?: Record<string, unknown>;
  required?: string[];
  /** The command line for these arguments. */
  args: (input: Record<string, unknown>) => string[];
}

/** `--name value` for each argument given, `--name` for a true one. */
function flags(input: Record<string, unknown>, names: Record<string, string>): string[] {
  return Object.entries(names).flatMap(([key, name]) => {
    const value = input[key];
    if (value === undefined || value === false) return [];
    return value === true ? [`--${name}`] : [`--${name}`, typeof value === "object" ? JSON.stringify(value) : String(value)];
  });
}
const list = (...parts: unknown[]): string => parts.join(",");

const TOOLS: Record<string, DevTool> = {
  dev_start: {
    description: "Boot the target's server (and rendered client) and keep them running. Once per working session.",
    properties: { target: text("target id from mc-test.yml"), matrix: text("path of mc-test.yml, if it isn't in the working folder"), idleMinutes: { type: "number", description: "stop by itself after this long without a command (default 30)" } },
    required: ["target"],
    args: (i) => ["start", ...flags(i, { target: "target", matrix: "matrix", idleMinutes: "idle" })],
  },
  dev_apply: {
    description: "Build the project and load the result: hot swap, or a restart of the side(s) that changed. Answers with the action, the reason, the timings, and the build's output if it failed. The answer to a failed build is about no build at all: the old one still runs.",
    properties: { restart: yes("restart even if the edit could be hot-swapped"), noBuild: yes("the jars are already built") },
    args: (i) => ["apply", ...flags(i, { restart: "restart", noBuild: "no-build" })],
  },
  dev_test: {
    description: "Run checks on the live server, each from a known state. Refuses when the source or the jar is newer than the loaded build. \"build\" in the answer is what the results are about.",
    properties: {
      files: { type: "array", items: { type: "string" }, description: ".mctest.yml files" },
      features: yes("run the approved features.yml expectations instead of files"),
      section: text("only this section, feature or expectation (with features)"),
      reset: { type: "string", enum: ["auto", "clean", "none"], description: "auto (default): a checked reset in place, else a clean restart. clean: always a clean restart, on the packaged jar. none: the state as it is" },
      out: text("report folder (default mc-test-report)"),
    },
    args: (i) => ["test", ...((i["files"] as string[] | undefined) ?? []), ...flags(i, { features: "features", section: "section", reset: "reset", out: "out" })],
  },
  dev_restart: {
    description: "Restart one side or both. A server restart is always clean: fresh world, player data and plugin data.",
    properties: { side: { type: "string", enum: ["server", "client", "both"] } },
    args: (i) => ["restart", ...flags(i, { side: "side" })],
  },
  dev_reset: {
    description: "Go back to a known state now, without a check.",
    properties: { clean: yes("restart the server, and the client if a check used it") },
    args: (i) => ["reset", ...flags(i, { clean: "clean" })],
  },
  dev_reconnect: { description: "Put the rendered client back in the world, so join code runs again.", args: () => ["reconnect"] },
  dev_inspect: {
    description: "Read live state: the session's processes and builds, its probes, and whatever you ask for. Changes nothing.",
    properties: {
      query: text("a plugin-state query of the project's McTestStateProvider"),
      plugin: text("the plugin that answers it"),
      args: { type: "object", description: "the query's arguments" },
      block: { ...point(), description: "read this block" },
      entities: { ...point({ radius: { type: "number" } }), description: "list the entities around this point" },
      screen: yes("what the rendered client shows"),
    },
    args: (i) => {
      const [block, near] = [i["block"], i["entities"]] as Array<Record<string, number> | undefined>;
      return [
        "inspect",
        ...flags(i, { query: "query", plugin: "plugin", args: "args", screen: "screen" }),
        // `=`: a negative number would read as another flag.
        ...(block ? [`--block=${list(block["x"], block["y"], block["z"])}`] : []),
        ...(near ? [`--entities=${list(near["x"], near["y"], near["z"], near["radius"])}`] : []),
      ];
    },
  },
  dev_screenshot: { description: "A picture of the rendered client.", args: () => ["screenshot"] },
  dev_logs: {
    description: "The end of a log. By default only what was logged since the last change was loaded.",
    properties: {
      side: { type: "string", enum: ["server", "client", "session"] },
      lines: { type: "number", description: "default 60" },
      all: yes("not only since the last change"),
    },
    args: (i) => ["logs", ...flags(i, { side: "side", lines: "lines" }), ...(i["all"] ? [] : ["--since-change"])],
  },
  dev_stop: { description: "Stop the session's server and client.", properties: { force: yes("even while checks run") }, args: (i) => ["stop", ...flags(i, { force: "force" })] },
};

/** Run one command to its end. Rejects only when it printed no answer. */
export function runDev(cli: string, args: string[]): Promise<Record<string, unknown>> {
  return new Promise((res, reject) => {
    const child = spawn(process.execPath, [cli, "dev", ...args, "--json"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err = (err + chunk).slice(-4000)));
    child.once("error", reject);
    child.once("close", () => {
      try {
        res(JSON.parse(out) as Record<string, unknown>);
      } catch {
        reject(new Error(`mc-test dev ${args[0]} gave no answer:\n${err}`));
      }
    });
  });
}

/** `matrix`: the file `dev_start` uses when the agent names none. */
export function devTools(cli: string, matrix?: string, run = runDev): McpTool[] {
  return Object.entries(TOOLS).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: {
      type: "object",
      properties: { ...tool.properties, session: text("which session, when there are several (default: the only one; for dev_start, the target id)") },
      ...(tool.required ? { required: tool.required } : {}),
    },
    run: async (input) => {
      const args = [...tool.args(name === "dev_start" && matrix ? { matrix, ...input } : input), ...flags(input, { session: "session" })];
      const answer = await run(cli, args);
      if (answer["refused"] !== undefined) throw new Error(`refused: ${String(answer["refused"])}`);
      if (name === "dev_inspect") answer["status"] = await run(cli, ["status", ...flags(input, { session: "session" })]);
      const said = JSON.stringify(answer, null, 1);
      if (name !== "dev_screenshot" || !answer["ok"]) return said;
      return [
        { type: "text", text: said },
        { type: "image", data: readFileSync(String(answer["path"])).toString("base64"), mimeType: "image/png" },
      ];
    },
  }));
}
