import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exploreBreadthFirst, applicable, stateId, attachExplorationCoverage, type ExplorationRuntime } from "../src/explore/BreadthFirst.js";
import { validateExplorationProfile, expandActions, loadExplorationProfile, type ExplorationAction } from "../src/explore/Profile.js";
import { explorationExitCode, writeExplorationReport } from "../src/explore/ExplorationReporter.js";

const action = (id: string, when = {}) => ({ id, feature: id, when, steps: [{ verb: "command", args: id }] });
const profile = (extra = {}) => validateExplorationProfile({ version: 1, name: "test", players: ["Tester"], roots: ["f"], actions: [action("create"), action("claim", { "facts.faction": true })], discovery: { commands: false, menus: false }, ...extra });

describe("player exploration scheduling and reporting", () => {
  it("explores shallow transitions first, restores clean branches, and deduplicates states", async () => {
    const attempts: string[] = []; let opened = 0; let closed = 0;
    const p = profile({ actions: [action("create", { "facts.faction": false }), action("help"), action("claim", { "facts.faction": true })] });
    const r = await exploreBreadthFirst(p, { target: "test", open: async (): Promise<ExplorationRuntime> => {
      opened++; let faction = false; let claimed = false;
      return {
        observe: async () => ({ state: { facts: { faction, claimed } }, evidence: { faction, claimed }, actions: [], limitations: [] }),
        perform: async (a) => { attempts.push(a.id); if (a.id === "create") faction = true; if (a.id === "claim") claimed = true; return { status: "exercised", steps: [] }; },
        boundary: async () => {}, close: async () => { closed++; },
      };
    } });
    const executed = r.edges.filter((e) => e.status !== "unexplored");
    expect(executed.map((e) => e.depth)).toEqual(executed.map((e) => e.depth).sort());
    expect(executed.find((e) => e.action.id === "claim")!.path.map((a) => a.id)).toEqual(["create", "claim"]);
    expect(r.states).toBe(3);
    expect(opened).toBe(closed);
    expect(r.knownFeatures.every((f) => f.verified === 0)).toBe(true);
    expect(r.stopReason).toBe("frontier exhausted");
  });

  it("records exact budget limits, unseen prerequisites and unknown facts without false passes", async () => {
    const p = profile({ budget: { actions: 1 } });
    const r = await exploreBreadthFirst(p, { target: "test", open: async () => ({
      observe: async () => ({ state: { facts: { faction: false } }, evidence: {}, actions: [action("other") as ExplorationAction], limitations: [] }),
      perform: async () => ({ status: "exercised", steps: [] }), boundary: async () => {}, close: async () => {},
    }) });
    expect(r.attempts).toBe(1);
    expect(r.edges.some((e) => e.detail === "action budget")).toBe(true);
    expect(r.edges.some((e) => e.action.id === "claim" && e.detail === "prerequisites were not reached")).toBe(true);
    expect(applicable({ ...p.actions[0]!, when: { "facts.missing": null } }, { facts: {} })).toBe(false);
  });

  it("blocks divergent replay and always tears down", async () => {
    let opened = 0; let closed = 0;
    const r = await exploreBreadthFirst(profile(), { target: "test", open: async () => {
      const boot = opened++; let faction = false;
      return {
        observe: async () => ({ state: { facts: { faction }, broken: boot > 1 }, evidence: {}, actions: [], limitations: [] }),
        perform: async () => { faction = true; return { status: "exercised", steps: [] }; }, boundary: async () => {}, close: async () => { closed++; },
      };
    } });
    expect(r.edges.some((e) => e.status === "blocked" && e.detail?.includes("Replay diverged"))).toBe(true);
    expect(opened).toBe(closed);
    expect(explorationExitCode(r)).toBe(2);
  });

  it("does not turn failed checks or missing environments green", async () => {
    const r = await exploreBreadthFirst(profile(), { target: "test", open: async () => { throw new Error("No connected player driver"); } });
    expect(explorationExitCode(r)).toBe(2);
    expect(r.errors[0]).toContain("No connected player driver");
    const fail = await exploreBreadthFirst(profile(), { target: "test", open: async () => ({
      observe: async () => ({ state: {}, evidence: {}, actions: [], limitations: [] }),
      perform: async () => ({ status: "failed", steps: [], detail: "wrong state" }), boundary: async () => {}, close: async () => {},
    }) });
    expect(explorationExitCode(fail)).toBe(1);
  });

  it("unions only final transition coverage, excluding setup and replay hits", async () => {
    const r = await exploreBreadthFirst(profile(), { target: "test", open: async () => ({
      observe: async () => ({ state: {}, evidence: {}, actions: [], limitations: [] }),
      perform: async () => ({ status: "exercised", steps: [] }), boundary: async () => {}, close: async () => {},
    }) });
    const id = r.edges[0]!.id;
    attachExplorationCoverage(r, {
      target: { target: "test", tool: "jacoco", includes: ["example.*"], exec: "all.exec", classdump: [], lines: { total: 4, covered: 4 }, files: { "Example.java": { lines: [1, 2, 3, 4], covered: [1, 2, 3, 4] } }, na: [], mismatches: [] },
      cases: new Map([
        [id + ".setup", { exec: "setup.exec", lines: { "Example.java": [1, 2, 3, 4] } }],
        [id, { exec: "action.exec", lines: { "Example.java": [3, 4] } }],
      ]),
    });
    expect(r.codeCoverage?.explorationLines).toBe(2);
    expect(r.codeCoverage?.percent).toBe(50);
    expect(r.edges[0]!.newLines).toBe(2);
    attachExplorationCoverage(r, { target: { ...r.codeCoverage!.target, mismatches: ["example/Example"] }, cases: new Map() });
    expect(r.codeCoverage?.percent).toBeNull();
    expect(explorationExitCode(r)).toBe(2);
  });

  it("bounds parameters, rejects provisioning as play, and exports executable profiles with escaped HTML", async () => {
    expect(() => profile({ actions: [{ ...action("bad"), steps: [{ verb: "fixture", args: {} }] }] })).toThrow("not a player action");
    expect(() => profile({ typo: true })).toThrow("Invalid exploration profile");
    const p = profile({ name: "<script>alert(1)</script>", actions: [{ ...action("variation"), parameters: { n: [0, 1, 2] }, steps: [{ verb: "command", args: "f set ${n}" }] }] });
    expect(expandActions(p).map((a) => a.steps[0]!.args)).toEqual(["f set 0", "f set 1", "f set 2"]);
    const r = await exploreBreadthFirst(p, { target: "test", open: async () => ({ observe: async () => ({ state: {}, evidence: {}, actions: [], limitations: [] }), perform: async () => ({ status: "verified", steps: [] }), boundary: async () => {}, close: async () => {} }) });
    const dir = mkdtempSync(join(tmpdir(), "exploration-report-"));
    writeExplorationReport(dir, r);
    expect(readFileSync(join(dir, "exploration.html"), "utf8")).not.toContain(p.name);
    for (const f of readdirSync(join(dir, "replays"))) expect(loadExplorationProfile(join(dir, "replays", f)).actions).toHaveLength(1);
    expect(stateId({ state: { b: 2, a: 1 }, actions: [], evidence: "chat1", limitations: [] })).toBe(stateId({ state: { a: 1, b: 2 }, actions: [], evidence: "chat2", limitations: [] }));
  });
});
