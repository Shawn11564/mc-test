/**
 * A scripted server agent for runner-judged macros (PROTOCOL.md §7.5): answers
 * `bench.runMacro` / `bench.stopMacro` / `bench.continueMacro` and plays each
 * scripted run back as `event.macroStart` / `event.macroStep` / `event.macroEnd`
 * in the §3.6 envelope, one step per "tick". What it reports is exactly what the
 * script says — including a `hint` that lies — so the runner's judge can be
 * tested against evidence it does not control. No Minecraft boot.
 */
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import type { MacroCheck, MacroStepKind, MacroStepStatus } from "@mc-test/protocol";

/** One scripted step: how it starts, and (unless it pauses) how the agent says it ended. */
export interface MockMacroStep {
  kind: MacroStepKind;
  text: string;
  depth?: number;
  where?: string;
  /** How the agent reports the end. Ignored for a `pause` that is stopped instead of continued. */
  status?: MacroStepStatus;
  detail?: string;
  check?: MacroCheck;
  /** A `failed` step stops the run (as a refused command does on a real agent). */
}

export interface MockMacroScript {
  steps: MockMacroStep[];
  /** Overrides the run's end; default `done`, or `stopped` after a `failed` step. */
  end?: "done" | "stopped";
  /** Never end on its own (a macro that hangs), to exercise the runner's budget. */
  hang?: boolean;
}

export interface MockMacroAgentOptions {
  macros: Record<string, MockMacroScript>;
  /** Agent-owned actors `as` may name. */
  actors?: string[];
  capabilities?: string[];
  /** Milliseconds between steps (one "tick"). */
  tickMs?: number;
  /** Send `event.macroStart` and the first step BEFORE the `bench.runMacro` reply, as a fast agent can. */
  eventsBeforeReply?: boolean;
}

interface LiveRun {
  runId: string;
  ws: WebSocket;
  sessionId: string;
  script: MockMacroScript;
  next: number;
  open?: number;
  paused: boolean;
  finished: boolean;
  timer?: NodeJS.Timeout;
}

export class MockMacroAgent {
  private wss: WebSocketServer | null = null;
  private readonly runs = new Map<string, LiveRun>();
  private counter = 0;
  /** Every bench.* call the runner made, for assertions (`stopMacro` on a pause, …). */
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(private readonly opts: MockMacroAgentOptions) {}

  start(): Promise<{ url: string }> {
    return new Promise((resolve) => {
      const wss = new WebSocketServer({
        host: "127.0.0.1",
        port: 0,
        path: "/mctp",
        handleProtocols: (protocols) => (protocols.has("mctp.v1") ? "mctp.v1" : false),
      });
      this.wss = wss;
      wss.on("connection", (ws) => ws.on("message", (d) => this.onMessage(ws, d.toString())));
      wss.on("listening", () => {
        const addr = wss.address() as AddressInfo;
        resolve({ url: `ws://127.0.0.1:${addr.port}/mctp` });
      });
    });
  }

  async stop(): Promise<void> {
    for (const run of this.runs.values()) clearTimeout(run.timer);
    const wss = this.wss;
    this.wss = null;
    if (!wss) return;
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  }

  /** Drop every connection, mid-run (the agent's server stopping). */
  dropConnections(): void {
    for (const run of this.runs.values()) clearTimeout(run.timer);
    for (const client of this.wss?.clients ?? []) client.terminate();
  }

  private send(ws: WebSocket, frame: unknown): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }

  private emit(run: LiveRun, method: string, data: Record<string, unknown>): void {
    // §3.6: sessionId names the session whose bench.runMacro started the run (absent for one typed in game).
    // Like the real agent's EventBus, every connected client gets it: a watcher sees runs it didn't start.
    const frame = {
      jsonrpc: "2.0",
      method,
      params: { ...(run.sessionId ? { sessionId: run.sessionId } : {}), tsMs: Date.now(), data },
    };
    for (const client of this.wss?.clients ?? [run.ws]) this.send(client, frame);
  }

  /**
   * A run started the way a `/m` typed in game starts one: no session, `startedBy: "command"`, seen by every
   * connected client. Resolves with its run id.
   */
  typed(name: string, args = "", who = "Tester"): string {
    const script = this.opts.macros[name];
    if (!script) throw new Error(`mock has no macro ${name}`);
    const ws = [...(this.wss?.clients ?? [])][0]!;
    const run: LiveRun = {
      runId: `mr_${String(++this.counter).padStart(8, "0")}`,
      ws,
      sessionId: "",
      script,
      next: 0,
      paused: false,
      finished: false,
    };
    this.runs.set(run.runId, run);
    this.emit(run, "event.macroStart", {
      runId: run.runId,
      macro: name,
      args,
      title: `${name}${args ? ` who=${args}` : ""}`,
      who,
      startedBy: "command",
      where: "mock.macro:1",
    });
    this.schedule(run);
    return run.runId;
  }

  private onMessage(ws: WebSocket, raw: string): void {
    const req = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
    if (req.id === undefined || !req.method) return;
    const reply = (result: unknown) => this.send(ws, { jsonrpc: "2.0", id: req.id, result });
    const refuse = (message: string) =>
      this.send(ws, {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32602, message, data: { reason: "invalidParams", retryable: false } },
      });
    const params = req.params ?? {};
    if (req.method.startsWith("bench.")) this.calls.push({ method: req.method, params });
    switch (req.method) {
      case "session.create": {
        const caps = this.opts.capabilities ?? ["benchMacros", "fakePlayers", "worldTruth", "pluginState", "fixtures"];
        const required = (params["requiredCapabilities"] as string[] | undefined) ?? [];
        const optional = (params["optionalCapabilities"] as string[] | undefined) ?? [];
        const unmet = required.filter((c) => !caps.includes(c));
        if (unmet.length) {
          this.send(ws, {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32002, message: "missing caps", data: { reason: "METHOD_NOT_SUPPORTED", unmet, offered: caps } },
          });
          return;
        }
        return reply({
          ok: true,
          sessionId: `s_${++this.counter}`,
          protocolVersion: "1.0",
          agent: { name: "mock-macro-agent", version: "0.0.0", kind: "serverMod", lang: "ts" },
          grantedCapabilities: [...required, ...optional.filter((c) => caps.includes(c))],
          deniedCapabilities: optional.filter((c) => !caps.includes(c)),
        });
      }
      case "session.close":
      case "session.ping":
        return reply({ ok: true });
      case "player.list":
        return reply({ ok: true, players: (this.opts.actors ?? []).map((name) => ({ name, online: true, persist: true, spawnedBy: "command", position: { x: 0, y: 64, z: 0 } })) });
      case "player.menu":
        return reply({ ok: true, open: false });
      case "bench.runMacro": {
        const name = String(params["name"] ?? "");
        const script = this.opts.macros[name];
        if (!script) return refuse(`bench.runMacro: no macro named ${name}`);
        const as = params["as"] as string | undefined;
        if (as !== undefined && !(this.opts.actors ?? []).includes(as)) {
          return refuse(`bench.runMacro: ${as} is not an agent-owned actor`);
        }
        const run: LiveRun = {
          runId: `mr_${String(++this.counter).padStart(8, "0")}`,
          ws,
          sessionId: String(params["sessionId"] ?? ""),
          script,
          next: 0,
          paused: false,
          finished: false,
        };
        this.runs.set(run.runId, run);
        const args = String(params["args"] ?? "");
        const begin = () => {
          this.emit(run, "event.macroStart", {
            runId: run.runId,
            macro: name,
            args,
            title: `${name}${args ? ` who=${args}` : ""}`,
            who: as ?? "Server",
            startedBy: "mctp",
            where: "mock.macro:1",
          });
        };
        if (this.opts.eventsBeforeReply) {
          begin();
          this.advance(run); // the first step, before the reply that names the run
          reply({ ok: true, runId: run.runId });
        } else {
          reply({ ok: true, runId: run.runId });
          begin();
        }
        this.schedule(run);
        return;
      }
      case "bench.stopMacro": {
        const run = this.runs.get(String(params["runId"]));
        if (!run) return refuse(`bench.stopMacro: no macro run ${String(params["runId"])}`);
        const stopped = !run.finished;
        if (stopped) this.finish(run, "stopped", "stopped by bench.stopMacro");
        return reply({ ok: true, runId: run.runId, stopped });
      }
      case "bench.continueMacro": {
        const run = this.runs.get(String(params["runId"]));
        if (!run) return refuse(`bench.continueMacro: no macro run ${String(params["runId"])}`);
        const resumed = run.paused;
        if (resumed) {
          run.paused = false;
          this.endOpen(run, "ok");
          this.schedule(run);
        }
        return reply({ ok: true, runId: run.runId, resumed });
      }
      default:
        this.send(ws, {
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `mock has no ${req.method}`, data: { reason: "methodNotFound" } },
        });
    }
  }

  private schedule(run: LiveRun): void {
    if (run.finished || run.paused) return;
    run.timer = setTimeout(() => this.advance(run), this.opts.tickMs ?? 5);
  }

  /** One tick: start the next step and, unless it pauses, end it; or end the run. */
  private advance(run: LiveRun): void {
    if (run.finished || run.paused) return;
    clearTimeout(run.timer);
    const steps = run.script.steps;
    if (run.next >= steps.length) {
      if (!run.script.hang) this.finish(run, run.script.end ?? "done", `done (mock)`);
      return;
    }
    const index = run.next++;
    const step = steps[index]!;
    const seq = index + 1;
    run.open = seq;
    this.emit(run, "event.macroStep", {
      runId: run.runId,
      seq,
      phase: "start",
      depth: step.depth ?? 0,
      kind: step.kind,
      text: step.text,
      where: step.where ?? `mock.macro:${seq + 1}`,
    });
    if (step.kind === "pause") {
      run.paused = true;
      return;
    }
    this.endOpen(run, step.status ?? (step.check ? "observed" : "ok"), step.detail, step.check);
    if (step.status === "failed") {
      this.finish(run, "stopped", `stopped: ${step.detail ?? "a step failed"}`);
      return;
    }
    this.schedule(run);
  }

  private endOpen(run: LiveRun, status: MacroStepStatus, detail?: string, check?: MacroCheck): void {
    if (run.open === undefined) return;
    const seq = run.open;
    run.open = undefined;
    this.emit(run, "event.macroStep", {
      runId: run.runId,
      seq,
      phase: "end",
      status,
      ...(detail ? { detail } : {}),
      ...(check ? { check } : {}),
    });
  }

  private finish(run: LiveRun, status: "done" | "stopped", text: string): void {
    if (run.finished) return;
    run.finished = true;
    run.paused = false;
    clearTimeout(run.timer);
    this.endOpen(run, "stopped", text);
    this.emit(run, "event.macroEnd", { runId: run.runId, status, text });
  }
}

/** A check window as an honest agent reports it. */
export function toldWindow(
  who: string,
  text: string,
  told: string[],
  opts: Partial<Pick<MacroCheck, "negate" | "windowMs" | "closedBy" | "hint">> = {},
): MacroCheck {
  return {
    who,
    text,
    negate: opts.negate ?? false,
    windowMs: opts.windowMs ?? 5000,
    closedBy: opts.closedBy ?? (told.length ? "match" : "timeout"),
    hint: opts.hint ?? "pass",
    told: told.map((t, i) => ({ seq: 100 + i, text: t })),
  };
}
