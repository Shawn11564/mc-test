#!/usr/bin/env node
/**
 * Fills every `hash: "sha256:0000000000000000"` placeholder in a features file with the expectation's real pin
 * (`expectationHash`), in order — how the fixtures' approvals were pinned. A deliberately wrong pin (any other value)
 * is left alone. Needs the runner built.
 *
 *   node tests/fixtures/features-project/pin.mjs tests/fixtures/features-project/mc-test/features.yml [...]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { allExpectations, expectationHash, loadFeatures } from "../../../packages/runner/dist/index.js";

const PLACEHOLDER = '"sha256:0000000000000000"';
for (const path of process.argv.slice(2)) {
  const loaded = loadFeatures(path);
  let text = readFileSync(path, "utf8");
  let filled = 0;
  for (const { expectation } of allExpectations(loaded.file)) {
    if (expectation.approved?.hash !== "sha256:0000000000000000") continue;
    const at = text.indexOf(PLACEHOLDER);
    if (at < 0) break;
    text = `${text.slice(0, at)}"${expectationHash(expectation)}"${text.slice(at + PLACEHOLDER.length)}`;
    filled++;
  }
  writeFileSync(path, text);
  console.log(`${path}: ${filled} pin(s) filled`);
}
