#!/usr/bin/env node
import assert from "node:assert/strict";
import { startDisplay } from "../../packages/driver-inprocess/dist/launch/Display.js";
if (process.platform !== "linux") throw new Error("This check requires Linux and Xvfb");
const displays = [];
try {
  for (let i = 0; i < 2; i++) displays.push(await startDisplay({ pref: "xvfb", platform: "linux", existingDisplay: "" }));
  assert(displays.every(display => display.choice.backend === "xvfb"), "A second managed client display fell back to the desktop");
  assert.equal(new Set(displays.map(display => display.env.DISPLAY)).size, 2, "Managed displays collided");
  console.log("PASS: independent managed Xvfb displays without desktop fallback");
} finally { await Promise.all(displays.map(display => display.stop())); }
