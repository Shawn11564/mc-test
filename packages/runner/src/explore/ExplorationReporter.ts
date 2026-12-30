import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { updateFeatureSummary, type ExplorationReport } from "./BreadthFirst.js";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Standalone report, searchable evidence, draft guide, and profiles executable through the same CLI. */
export function writeExplorationReport(dir: string, report: ExplorationReport): void {
  mkdirSync(dir, { recursive: true });
  updateFeatureSummary(report);
  writeFileSync(join(dir, "exploration.json"), JSON.stringify(report, null, 2) + "\n");
  const exercised = report.edges.filter((e) => ["exercised", "verified", "failed"].includes(e.status)).length;
  const verified = report.edges.filter((e) => e.status === "verified").length;
  const rows = report.edges.map((e) => `<tr data-status="${e.status}"><td>${esc(e.action.feature)}</td><td>${esc(e.action.id)}</td><td>${esc(e.status)}</td><td>${e.depth}</td><td>${e.newLines ?? "—"}</td><td><details><summary>${esc(e.detail ?? "Evidence and replay")}</summary><p>${esc(e.id)}</p><pre>${esc(JSON.stringify({ path: e.path, steps: e.steps, before: e.before, after: e.after, replayDivergence: e.replayDivergence, coverage: e.coverage }, null, 2))}</pre></details></td></tr>`).join("\n");
  writeFileSync(join(dir, "exploration.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(report.name)} — player exploration</title>
<style>body{font:15px system-ui;margin:2rem;color:#e8edf7;background:#111827}a{color:#93c5fd}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.7rem;border-bottom:1px solid #374151;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-width:55vw;font-size:12px}input,select{font:inherit;padding:.6rem;margin:.5rem;background:#1f2937;color:inherit;border:1px solid #6b7280}summary{cursor:pointer}li{margin:.4rem}</style>
<h1>${esc(report.name)}</h1><p>${esc(report.target)} · Seed ${esc(report.seed)} · ${report.states} states · ${report.attempts} attempted transitions · ${report.replayedActions} replay actions</p>
<p><strong>${exercised} exercised; ${verified} verified; ${report.edges.length} discovered state/action transitions.</strong> Stop: ${esc(report.stopReason)}.</p>
<p>Discovery is an observed lower bound. Verified means an explicit check passed; exercised alone makes no correctness claim. Backend: ${esc(report.profile.backend ?? "connected")}. Provisioning and replay are separate. Native actor macros can include administrative assistance; inspect their recorded steps.</p>
${report.codeCoverage ? `<p>Server exploration code coverage: ${report.codeCoverage.explorationLines}/${report.codeCoverage.totalLines} lines (${report.codeCoverage.percent?.toFixed(1) ?? "n/a"}%). Startup/setup/replay excluded from player hits. Background server work may overlap each action window. Instrumentation: ${esc(report.codeCoverage.target.tool)}. Class mismatches: ${report.codeCoverage.target.mismatches.length}.</p>` : "<p>Code coverage unavailable or not requested.</p>"}
<h2>Known feature coverage</h2><table><tr><th>Feature</th><th>Known action variants</th><th>Exercised</th><th>Verified</th><th>Failed</th></tr>${report.knownFeatures.map((f) => `<tr><td>${esc(f.id)}</td><td>${f.actions}</td><td>${f.exercised}</td><td>${f.verified}</td><td>${f.failed}</td></tr>`).join("")}</table>
<h2>Limits and errors</h2><ul>${[...report.limitations, ...report.errors].map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
<h2>Transitions</h2><input id="search" aria-label="Search transitions" placeholder="Search feature or action"><select id="status" aria-label="Filter status"><option value="">All statuses</option>${["verified", "exercised", "failed", "blocked", "error", "unexplored"].map((s) => `<option>${s}</option>`).join("")}</select>
<table id="transitions"><thead><tr><th>Feature</th><th>Action</th><th>Status</th><th>Depth</th><th>New lines</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table>
<p><a href="exploration.json">JSON evidence</a> · <a href="GUIDE.md">Draft guide</a></p><script>const search=document.getElementById('search'),status=document.getElementById('status');function filter(){for(const row of document.querySelectorAll('#transitions tbody tr'))row.hidden=!!((status.value&&row.dataset.status!==status.value)||!row.textContent.toLowerCase().includes(search.value.toLowerCase()))}search.addEventListener('input',filter);status.addEventListener('change',filter)</script></html>`);
  if (!report.finishedAt) return;
  const replayDir = join(dir, "replays");
  mkdirSync(replayDir, { recursive: true });
  const guide = [`# ${report.name}: exploration draft`, "", `Target: ${report.target}. Seed: ${report.seed}.`, "", "Generated from recorded player actions. Review before publishing as a wiki. Exercised behavior has no correctness verdict; only explicit checks are verified.", ""];
  for (const note of report.limitations) guide.push(`- Limitation/assistance: ${note}`);
  guide.push("");
  for (const edge of report.edges) {
    if (!["verified", "exercised"].includes(edge.status)) continue;
    const previous = edge.path.slice(0, -1).flatMap((a) => [...a.steps, ...(a.checks ?? [])].map((s) => ({ ...s, player: s.player ?? a.player ?? report.profile.players[0]! })));
    const { when: _, ...last } = edge.action;
    const replay = { ...report.profile, name: `${report.name}: ${edge.id}`, setup: [...report.profile.setup ?? [], ...previous], actions: [last], discovery: { commands: false, menus: false }, budget: { ...report.profile.budget, depth: 1, actions: 1 } };
    // source is report metadata, not an authored key.
    delete replay.actions[0]!.source;
    writeFileSync(join(replayDir, `${edge.id}.explore.yml`), stringify(replay));
    guide.push(`## ${edge.action.feature}: ${edge.action.id}`, "", `Status: **${edge.status}**. Evidence: ${edge.id} in exploration.json.`, "");
    for (const a of edge.path) for (const s of a.steps) guide.push(`- ${s.player ?? a.player ?? report.profile.players[0]}: ${s.verb} ${JSON.stringify(s.args)}`);
    for (const s of edge.steps.filter((s) => s.phase === "check")) guide.push(`- Verified for ${s.player}: ${s.detail ?? JSON.stringify(s.args)}`);
    guide.push("", `Replay: mc-test crawl replays/${edge.id}.explore.yml --matrix <matrix> --target ${report.target}`, "");
  }
  writeFileSync(join(dir, "GUIDE.md"), guide.join("\n"));
}

export function explorationExitCode(report: ExplorationReport): number {
  if (report.codeCoverage?.target.mismatches.length) return 2;
  if (report.errors.length || report.edges.some((e) => e.status === "error")) return 2;
  if (report.edges.some((e) => e.status === "failed")) return 1;
  if (!report.attempts || report.edges.some((e) => e.status === "blocked")) return 2;
  return 0;
}
