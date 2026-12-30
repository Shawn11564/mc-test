/** Cooperative, cross-process reservations held from before JVM startup until after teardown. */
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, openSync, writeFileSync, closeSync, readFileSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";

export interface PortLease { port: number; release(): void }
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
};

function reclaim(file: string): boolean {
  // One reaper at a time; normal acquisition cannot replace the old lease until unlink.
  const guard = `${file}.reap`;
  let fd: number;
  try { fd = openSync(guard, "wx"); } catch { return false; }
  let removed = false;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { pid?: number };
    if (Number.isInteger(value.pid) && value.pid! > 0 && !alive(value.pid!)) { unlinkSync(file); removed = true; }
  } catch {
    // A creator may still be writing. Only reclaim malformed leases after its startup window.
    try { if (Date.now() - statSync(file).mtimeMs > 30000) { unlinkSync(file); removed = true; } } catch { /* gone */ }
  } finally { closeSync(fd); try { unlinkSync(guard); } catch { /* gone */ } }
  return removed;
}

export async function leasePort(options: { host?: string; from?: number; to?: number; directory?: string } = {}): Promise<PortLease> {
  const from = options.from ?? 20000, to = options.to ?? 60000;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > 65535 || to < from) throw new Error("Invalid port lease range");
  const dir = options.directory ?? join(tmpdir(), "mc-test-port-leases");
  mkdirSync(dir, { recursive: true });
  const offset = options.from === undefined ? randomInt(to - from + 1) : 0;
  for (let i = 0; i <= to - from; i++) {
    const port = from + (offset + i) % (to - from + 1);
    const file = join(dir, `${port}.json`);
    const token = JSON.stringify({ pid: process.pid, token: randomUUID() });
    let fd: number;
    try { fd = openSync(file, "wx"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (!reclaim(file)) continue;
      try { fd = openSync(file, "wx"); } catch (retry) { if ((retry as NodeJS.ErrnoException).code === "EEXIST") continue; throw retry; }
    }
    try { writeFileSync(fd, token); } finally { closeSync(fd); }
    const release = () => { try { if (readFileSync(file, "utf8") === token) unlinkSync(file); } catch { /* already gone */ } };
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once("error", () => resolve(false));
      server.listen(port, options.host ?? "127.0.0.1", () => server.close(() => resolve(true)));
    });
    if (!free) { release(); continue; }
    return { port, release };
  }
  throw new Error(`PORT_EXHAUSTED: no unreserved port in [${from}, ${to}]`);
}
