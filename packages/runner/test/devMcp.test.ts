/** `mc-test dev mcp`: the tools are the command line, over a real stdio frame exchange. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withSwitches } from "../src/dev/DevCli.js";
import { devTools } from "../src/dev/DevMcp.js";
import { serveMcp } from "../src/mcp/StdioMcp.js";

let root: string;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), "mct-mcp-"))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Call one tool as a client would; `answers` are what the command line prints. */
async function call(name: string, args: Record<string, unknown>, ...answers: Array<Record<string, unknown>>) {
  const ran: string[][] = [];
  const tools = devTools("cli.js", "m.yml", async (_cli, line) => (ran.push(line), answers.shift() ?? { ok: true }));
  const [input, output] = [new PassThrough(), new PassThrough()];
  const served = serveMcp(tools, { name: "t", version: "1" }, input, output);
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
  await served;
  const { result } = JSON.parse(String(output.read())) as { result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string }> } };
  return { ran, ...result };
}

it("offers the plan's tools, each with a schema", () => {
  const tools = devTools("cli.js");
  expect(tools.map((t) => t.name).sort()).toEqual(
    ["dev_apply", "dev_inspect", "dev_logs", "dev_reconnect", "dev_reset", "dev_restart", "dev_screenshot", "dev_start", "dev_stop", "dev_test"],
  );
  for (const tool of tools) expect(tool.inputSchema).toMatchObject({ type: "object", properties: { session: { type: "string" } } });
});

it.each([
  ["dev_start", { target: "paper" }, ["start", "--target", "paper", "--matrix", "m.yml"]],
  ["dev_apply", { restart: true, noBuild: false }, ["apply", "--restart"]],
  ["dev_test", { files: ["a.yml", "b.yml"], reset: "clean", session: "s" }, ["test", "a.yml", "b.yml", "--reset", "clean", "--session", "s"]],
  ["dev_logs", { side: "client" }, ["logs", "--side", "client", "--since-change"]],
  ["dev_logs", { all: true }, ["logs"]],
  ["dev_inspect", { query: "q", args: { a: 1 }, block: { x: -1, y: 2, z: 3 } }, ["inspect", "--query", "q", "--args", '{"a":1}', "--block=-1,2,3"]],
])("%s runs the command line %#", async (name, args, line) => {
  expect((await call(name, args)).ran[0]).toEqual(line);
});

it("passes a failed check on as an answer, and a refusal as an error", async () => {
  const failed = await call("dev_test", { files: ["a.yml"] }, { ok: false, failed: 1 });
  expect(failed.isError).toBeUndefined();
  expect(JSON.parse(failed.content[0]!.text!)).toEqual({ ok: false, failed: 1 });
  expect(await call("dev_test", { files: ["a.yml"] }, { ok: false, refused: "run mc-test dev apply first" })).toMatchObject({
    isError: true,
    content: [{ text: "refused: run mc-test dev apply first" }],
  });
});

it("doesn't lose the file after a flag that takes no value", () => {
  const args = { _: ["dev", "test"], flags: { json: "a.yml", session: "s" } };
  expect(withSwitches(args)).toEqual({ _: ["dev", "test", "a.yml"], flags: { json: "true", session: "s" } });
});

it("shows a screenshot as a picture", async () => {
  const path = join(root, "shot.png");
  writeFileSync(path, "png!");
  expect((await call("dev_screenshot", {}, { ok: true, path })).content[1]).toEqual({ type: "image", data: Buffer.from("png!").toString("base64"), mimeType: "image/png" });
});
