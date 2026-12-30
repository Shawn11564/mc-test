import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { leasePort } from "../src/index.js";

it("independent processes reserve different ports before either service binds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-test-leases-"));
  const children: ReturnType<typeof spawn>[] = [];
  try {
    const acquire = () => new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `import {leasePort} from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)}; const lease=await leasePort({from:35000,to:35100,directory:${JSON.stringify(dir)}}); console.log(lease.port); process.stdin.resume(); process.stdin.once('data',()=>{lease.release();process.exit(0)});`], { stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      child.once("error", reject);
      child.once("exit", code => { if (code) reject(new Error(`child exited ${code}`)); });
      child.stdout!.once("data", chunk => resolve(Number(String(chunk).trim())));
    });
    const ports = await Promise.all([acquire(), acquire(), acquire()]);
    expect(new Set(ports).size).toBe(3);
    expect(ports.every(Number.isInteger)).toBe(true);
  } finally {
    await Promise.all(children.map(child => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.stdin!.write("release"); })));
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects a leased pinned port and releases idempotently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-test-leases-"));
  const first = await leasePort({ from: 35000, to: 35100, directory: dir });
  try {
    await expect(leasePort({ from: first.port, to: first.port, directory: dir })).rejects.toThrow("PORT_EXHAUSTED");
    first.release(); first.release();
    const next = await leasePort({ from: first.port, to: first.port, directory: dir });
    next.release();
  } finally { first.release(); rmSync(dir, { recursive: true, force: true }); }
});

it("reclaims a crashed process and skips a port held by an unrelated service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-test-leases-"));
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    writeFileSync(join(dir, `${port}.json`), JSON.stringify({ pid: 2147483647 }));
    await expect(leasePort({ from: port, to: port, directory: dir })).rejects.toThrow("PORT_EXHAUSTED");
    await new Promise<void>(resolve => server.close(() => resolve()));
    writeFileSync(join(dir, `${port}.json`), JSON.stringify({ pid: 2147483647 }));
    const lease = await leasePort({ from: port, to: port, directory: dir });
    expect(lease.port).toBe(port); lease.release();
  } finally { if (server.listening) server.close(); rmSync(dir, { recursive: true, force: true }); }
});
