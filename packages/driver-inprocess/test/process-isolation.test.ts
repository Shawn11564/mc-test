import { expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { defaultSpawn } from "../src/InProcessDriver.js";

it("starts in its own directory and keeps capturing logs after readiness", async () => {
  const gameDir = mkdtempSync(join(tmpdir(), "mc-test-process-"));
  const logFile = join(gameDir, "client.log");
  const child = await defaultSpawn({ command: process.execPath, args: ["-e", "console.log('MCTP listening on :30001'); setTimeout(()=>console.log('AFTER_READY='+process.cwd()),20); setInterval(()=>{},1000)"], env: {} }, { gameDir, logFile });
  try {
    const deadline = Date.now() + 1000;
    while (!readFileSync(logFile, "utf8").includes("\nAFTER_READY=") && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    expect(readFileSync(logFile, "utf8")).toContain(`AFTER_READY=${resolve(gameDir)}`);
  } finally { await child.stop(); }
}, 10000);
