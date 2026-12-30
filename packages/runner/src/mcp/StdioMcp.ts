/**
 * A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0): what
 * `mc-test explore` needs to hand a Claude session its tools, and no more —
 * `initialize`, `tools/list`, `tools/call`, `ping`. Kept dependency-free on
 * purpose, like the rest of the runner's wire code.
 */
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";

/** What a tool answers with, when plain text won't do. */
export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments (`type: "object"`). */
  inputSchema: Record<string, unknown>;
  /** The tool's answer for the model, usually text. A thrown error becomes an `isError` result, never a crash. */
  run(args: Record<string, unknown>): Promise<string | McpContent[]>;
}

export interface McpServerInfo {
  name: string;
  version: string;
  /** Shown to the model at connect: how to use the tools together. */
  instructions?: string;
}

interface Request {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** Serve `tools` until `input` ends. Never writes anything but protocol frames to `output`. */
export function serveMcp(tools: McpTool[], info: McpServerInfo, input: Readable, output: Writable): Promise<void> {
  const send = (frame: unknown): void => {
    output.write(`${JSON.stringify(frame)}\n`);
  };
  const reply = (id: Request["id"], result: unknown) => send({ jsonrpc: "2.0", id, result });
  const fail = (id: Request["id"], code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

  const handle = async (req: Request): Promise<void> => {
    const isRequest = req.id !== undefined && req.id !== null;
    switch (req.method) {
      case "initialize":
        return reply(req.id, {
          // Tools-only servers speak every revision the same way: answer the client's own.
          protocolVersion: typeof req.params?.["protocolVersion"] === "string" ? req.params["protocolVersion"] : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: info.name, version: info.version },
          ...(info.instructions ? { instructions: info.instructions } : {}),
        });
      case "ping":
        return reply(req.id, {});
      case "tools/list":
        return reply(req.id, {
          tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        });
      case "tools/call": {
        const name = String(req.params?.["name"] ?? "");
        const tool = tools.find((t) => t.name === name);
        if (!tool) return fail(req.id, -32602, `no tool named ${name}`);
        try {
          const answer = await tool.run((req.params?.["arguments"] as Record<string, unknown> | undefined) ?? {});
          return reply(req.id, { content: typeof answer === "string" ? [{ type: "text", text: answer }] : answer });
        } catch (err) {
          return reply(req.id, { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
        }
      }
      default:
        // Notifications (`notifications/initialized`, cancellations) need no answer.
        if (isRequest) fail(req.id, -32601, `method not found: ${req.method}`);
    }
  };

  return new Promise((resolveDone) => {
    const lines = createInterface({ input, crlfDelay: Infinity });
    const pending = new Set<Promise<void>>();
    lines.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req: Request;
      try {
        req = JSON.parse(trimmed) as Request;
      } catch {
        fail(null, -32700, "parse error");
        return;
      }
      const p = handle(req).catch(() => undefined);
      pending.add(p);
      void p.finally(() => pending.delete(p));
    });
    lines.on("close", () => {
      void Promise.allSettled([...pending]).then(() => resolveDone());
    });
  });
}
