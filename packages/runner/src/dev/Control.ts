/**
 * How `mc-test dev` commands reach a running session: a state file under
 * `.mc-test/dev/<name>/` and an HTTP endpoint on loopback, guarded by a random token
 * only that file holds. This is process supervision for one machine, outside MCTP.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { join, resolve } from "node:path";
import { DevRefusal, type DevSession, type InspectRequest, type ResetMode, type Side } from "./DevSession.js";

/** What a `dev` command needs to find a session. */
export interface SessionFile {
  version: 1;
  name: string;
  phase: "starting" | "ready";
  /** The session's own process, which owns the server and the client. */
  pid: number;
  target: string;
  matrix: string;
  url?: string;
  token?: string;
  serverPid?: number;
  instanceDir?: string;
}

const ROOT = join(".mc-test", "dev");

export function sessionDir(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`invalid session name '${name}'`);
  return resolve(ROOT, name);
}

const fileOf = (name: string): string => join(sessionDir(name), "session.json");

export function writeSessionFile(state: SessionFile): void {
  const file = fileOf(state.name);
  mkdirSync(sessionDir(state.name), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600);
  renameSync(`${file}.tmp`, file);
}

export function readSessionFile(name: string): SessionFile | undefined {
  try {
    return JSON.parse(readFileSync(fileOf(name), "utf8")) as SessionFile;
  } catch {
    return undefined;
  }
}

export function removeSessionFile(name: string): void {
  rmSync(fileOf(name), { force: true });
}

/** Names of the sessions recorded in this working directory. */
export function sessionNames(): string[] {
  const root = resolve(ROOT);
  return existsSync(root) ? readdirSync(root).filter((name) => existsSync(join(root, name, "session.json"))) : [];
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Clear up after a session whose own process died without stopping. Its server is ended
 * only when it can be shown to be that session's (Linux: its working directory).
 * Resolves the pid of a server that may still be running and could not be checked.
 */
export function clearDeadSession(state: SessionFile): number | undefined {
  let unchecked: number | undefined;
  const { serverPid, instanceDir } = state;
  if (serverPid !== undefined && instanceDir && processAlive(serverPid)) {
    let cwd: string | undefined;
    try {
      cwd = readlinkSync(`/proc/${serverPid}/cwd`);
    } catch {
      unchecked = serverPid;
    }
    if (cwd === instanceDir) process.kill(serverPid, "SIGKILL");
  }
  removeSessionFile(state.name);
  return unchecked;
}

/** Ask a session to do something. Rejects with its reason when it refuses or fails. */
export function callSession<T>(state: SessionFile, command: string, body: Record<string, unknown> = {}): Promise<T> {
  return new Promise((res, reject) => {
    const payload = JSON.stringify(body);
    // node:http, not fetch: a reset or an apply may take minutes before the first header.
    const req = request(
      `${state.url}/${command}`,
      { method: "POST", headers: { authorization: `Bearer ${state.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => {
          let answer: { ok?: boolean; result?: T; error?: string };
          try {
            answer = JSON.parse(text) as typeof answer;
          } catch {
            return reject(new Error(`the session answered ${response.statusCode} with no JSON`));
          }
          if (answer.ok) res(answer.result as T);
          else reject(response.statusCode === 409 ? new DevRefusal(answer.error) : new Error(answer.error));
        });
      },
    );
    req.on("error", (err) => reject(new Error(`the session does not answer: ${err.message}`)));
    req.end(payload);
  });
}

/** Commands that only look: they don't keep an idle session alive. */
const PASSIVE = new Set(["status"]);

export interface ServedSession {
  url: string;
  token: string;
  /** Resolves with why, once the session has been told to stop or has been idle too long. */
  ended: Promise<string>;
  close: () => Promise<void>;
  end: (why: string) => void;
}

/** Serve `session` on a free loopback port. */
export async function serveSession(session: DevSession, idleMs: number): Promise<ServedSession> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  let lastUsed = Date.now();
  let active = 0;
  let end!: (why: string) => void;
  const ended = new Promise<string>((res) => (end = res));

  const run = async (command: string, body: Record<string, unknown>): Promise<unknown> => {
    switch (command) {
      case "status":
        return session.status();
      case "test-begin":
        return session.beginTests(Number(body["pid"]));
      case "test-end":
        return session.endTests(Number(body["pid"]));
      case "prepare":
        return session.prepare(body["mode"] as ResetMode);
      case "reset":
        return session.reset(body["clean"] === true);
      case "apply":
        return session.apply(body["built"] as Record<string, number>, {
          restart: body["restart"] === true,
          ...(typeof body["builtAt"] === "number" ? { builtAt: body["builtAt"] } : {}),
        });
      case "restart":
        return session.restart(body["side"] as Side | "both");
      case "reconnect":
        return session.reconnect();
      case "inspect":
        return session.inspect(body as InspectRequest);
      case "screenshot":
        return session.screenshot();
      case "stop":
        if (session.testing && body["force"] !== true) throw new DevRefusal("checks are running on this session (--force stops it anyway)");
        return undefined;
      default:
        throw new DevRefusal(`unknown command '${command}'`);
    }
  };

  const server: Server = createServer((req, response) => {
    const given = Buffer.from(req.headers.authorization ?? "");
    const answer = (status: number, value: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (given.length !== expected.length || !timingSafeEqual(given, expected) || req.method !== "POST") {
      req.resume();
      return answer(401, { ok: false, error: "not authorized" });
    }
    const command = (req.url ?? "/").slice(1);
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (text += chunk));
    req.on("end", () => {
      const counts = !PASSIVE.has(command);
      if (counts) active++;
      void (async () => {
        try {
          const result = await run(command, text ? (JSON.parse(text) as Record<string, unknown>) : {});
          answer(200, { ok: true, result: result ?? null });
          if (command === "stop") end("asked to stop");
        } catch (err) {
          answer(err instanceof DevRefusal ? 409 : 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        } finally {
          if (counts) {
            active--;
            lastUsed = Date.now();
          }
        }
      })();
    });
  });
  // An operation may outlast every default HTTP timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  await new Promise<void>((res, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", res);
  });
  const timer = setInterval(() => {
    if (active > 0 || session.testing) lastUsed = Date.now();
    else if (Date.now() - lastUsed > idleMs) end(`idle for ${Math.round(idleMs / 60_000)} minute(s)`);
  }, Math.min(5000, Math.max(100, idleMs / 4)));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the control endpoint has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    token,
    ended,
    end,
    close: async () => {
      clearInterval(timer);
      await new Promise<void>((res) => {
        server.close(() => res());
        server.closeAllConnections();
      });
    },
  };
}
