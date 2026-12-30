import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { download } from "../src/launch/ClientProvisioner.js";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "mct-dl-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A `fetch` that gives each answer in turn: an error to throw, or a status. */
function fetchOf(...answers: Array<Error | number>): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    fetch: (async () => {
      const answer = answers[calls++]!;
      if (answer instanceof Error) throw answer;
      return new Response("bytes", { status: answer });
    }) as typeof fetch,
  };
}

it("tries again after a dropped connection and a server error", async () => {
  const f = fetchOf(new TypeError("fetch failed"), 503, 200);
  await download(f.fetch, "http://x/a.jar", join(dir, "a.jar"), 1);
  expect(readFileSync(join(dir, "a.jar"), "utf8")).toBe("bytes");
  expect(f.calls()).toBe(3);
});

it("doesn't ask again for a file that isn't there, and names it", async () => {
  const f = fetchOf(404);
  await expect(download(f.fetch, "http://x/a.jar", join(dir, "a.jar"), 1)).rejects.toThrow("HTTP 404 for http://x/a.jar");
  expect(f.calls()).toBe(1);
});

it("gives up in the end, naming the file", async () => {
  const f = fetchOf(...Array.from({ length: 4 }, () => new TypeError("fetch failed", { cause: new Error("ECONNRESET") })));
  await expect(download(f.fetch, "http://x/a.jar", join(dir, "a.jar"), 1)).rejects.toThrow(/fetch failed.*ECONNRESET.*a\.jar/);
  expect(f.calls()).toBe(4);
});
