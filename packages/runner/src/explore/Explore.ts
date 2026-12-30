/**
 * `mc-test explore` (commandcenter spec/50 D3, D8, FM-G): a bench server's
 * hands and eyes, as MCP tools for an Explore session — and nothing else.
 *
 * D8 limits Explore to: running the project's macros (judged by the runner,
 * like any check), driving its actors, reading what players are told, and
 * reading menus. Its only write is `propose`: one new expectation in
 * features.yml, always `state: proposed` (Propose.ts refuses anything else).
 * Explore produces notes, never verdicts: `note` records what it saw against
 * an approved expectation ("matches 2.6 #4") or a question for the person, and
 * Command Center renders those — nothing here turns anything green or red.
 *
 * Told messages are read through the macro engine, the only place the agent
 * keeps them: `observe` writes a one-off macro to a scratch folder the agent
 * reads (boot mode adds it to MCTEST_MACROS), whose last line is a negated
 * check on a text nobody is ever told — so its window stays open for the
 * whole time asked, and holds everything the player was told.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ExpectationHow } from "@mc-test/protocol";
import type { Session } from "../engine/Session.js";
import { MacroStartError, runJudgedMacro, type JudgedMacroRun, type MacroRequest } from "../engine/BenchMacros.js";
import { addProposal } from "../features/Propose.js";
import type { McpTool } from "../mcp/StdioMcp.js";

export interface ExploreContext {
  /** The bench's session, once it's up (boot mode waits for the boot). */
  session: () => Promise<Session>;
  featuresPath: string;
  /** The project root, for repo-relative paths in answers. */
  root: string;
  /** The project's macro folders (absolute). */
  macroFolders: string[];
  /** A folder the agent reads macros from, for `observe`; absent when attached to a bench that doesn't. */
  scratchDir?: string;
  /** How long a tool waits for a booting bench before saying so (default 45 s). */
  bootWaitMs?: number;
  log?: (line: string) => void;
}

export interface MacroHeader {
  name: string;
  params: string;
  description: string[];
  checks: number;
  file: string;
  line: number;
}

/** Every macro in the folders, header and description only (docs/MACROS.md §2). */
export function listMacros(folders: string[], root: string): MacroHeader[] {
  const out: MacroHeader[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path, depth + 1);
      else if (name.toLowerCase().endsWith(".macro")) {
        let current: MacroHeader | null = null;
        let describing = false;
        readFileSync(path, "utf8")
          .split(/\r?\n/)
          .forEach((raw, i) => {
            const line = raw.trim();
            const header = /^macro\s+(\S+)\s*(.*)$/.exec(line);
            if (!current) {
              if (header) {
                current = { name: header[1]!, params: header[2]!.trim(), description: [], checks: 0, file: relative(root, path).replace(/\\/g, "/"), line: i + 1 };
                describing = true;
              }
              return;
            }
            const m: MacroHeader = current;
            if (/^end$/i.test(line)) {
              out.push(m);
              current = null;
            } else if (line.startsWith("#")) {
              if (describing) m.description.push(line.replace(/^#\s?/, ""));
            } else if (line) {
              describing = false;
              if (/^(expect|waitfor)\b/i.test(line)) m.checks++;
            }
          });
      }
    }
  };
  for (const f of folders) walk(f, 0);
  return out;
}

/** A judged run, as the model reads it: the verdict, then each step with what its check saw. */
export function describeRun(run: JudgedMacroRun): string {
  const lines = [`${run.verdict.toUpperCase()}: ${run.title} (as ${run.who}) — ${run.reason}`];
  for (const s of run.steps) {
    const pad = "  ".repeat(s.depth + 1);
    const status = s.agentStatus === "carriedOn" ? "failed, carried on" : s.status ?? "not ended";
    lines.push(`${pad}${s.seq} ${s.kind} ${s.text} · ${status}${s.detail && s.status !== "pass" ? ` — ${s.detail}` : ""}`);
    if (s.check) {
      lines.push(`${pad}  expected: ${s.expected}`);
      lines.push(`${pad}  actual:   ${s.actual}`);
    }
  }
  return lines.join("\n");
}

/** What the model is told when it connects (MCP `instructions`). */
export const EXPLORE_INSTRUCTIONS = [
  "You are exploring a Minecraft mod on a live bench server, through mc-test. You produce NOTES, never verdicts:",
  "only a person's Validate run says pass or fail.",
  "- macros: what the project's macros are (read it first). run_macro: run one; the runner judges its checks.",
  "- observe: run one command (as the console or an actor) and read everything a player was told after it.",
  "- act / menu / spawn: drive the actors (fake players the bench owns) and read the menus they have open.",
  "- note: what you saw — kind \"matches\" (it does what an approved expectation says: name its id) or",
  "  \"question\" (something only the person can decide).",
  "- propose: a new expectation, added to features.yml as proposed. It's your only way to write anything.",
  "Copy what players are told word for word. Prefer a macro check (an existing macro) for how a proposal is tested.",
].join("\n");

/** Never told to anyone: the text a negated check waits the whole window for (see the file comment). */
export const NOTHING = "mc-test explore watches this window";

/** The one-off macro `observe` runs: an optional command (carrying on if it's refused), then the open window. */
export function observeMacro(name: string, who: string, seconds: number, command?: string, as?: string): string {
  const cmd = command?.trim().replace(/^\//, "");
  const body = cmd ? [`  -/${as ? `actor ${as} cmd ${cmd}` : cmd}`] : [];
  return [`macro ${name}`, ...body, `  expect ${who} not told "${NOTHING}" within ${seconds}s`, "end", ""].join("\n");
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
};
const opt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The tools (spec/50 D8). */
export function exploreTools(ctx: ExploreContext): McpTool[] {
  let observed = 0;
  const startedAt = Date.now();
  const bench = ctx.session();
  bench.catch(() => undefined); // its failure is every tool's answer, not an unhandled rejection

  /**
   * The bench's session. A boot takes a minute or two: rather than hold a tool call past the client's patience,
   * say so and let the model call again.
   */
  const session = (): Promise<Session> =>
    Promise.race([
      bench,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`The bench server is still booting (${Math.round((Date.now() - startedAt) / 1000)} s so far). Call again in a minute.`)),
          ctx.bootWaitMs ?? 45_000,
        ),
      ),
    ]);

  const runMacro = async (req: MacroRequest): Promise<JudgedMacroRun> => {
    const s = await session();
    // A macro file written a moment ago may not be in the agent's library yet (it rescans every 500 ms).
    for (let attempt = 0; ; attempt++) {
      try {
        return await runJudgedMacro(s, req, { timeoutMs: 90_000 });
      } catch (err) {
        if (!(err instanceof MacroStartError) || !/no macro named/i.test(err.message) || attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  };

  return [
    {
      name: "macros",
      description:
        "The project's saved macros: name, parameters, what each does (its description) and how many checks it has. Read this before running one.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async () => {
        const all = listMacros(ctx.macroFolders, ctx.root);
        return all.length
          ? all
              .map((m) => `${m.name}${m.params ? ` ${m.params}` : ""}  (${m.file}:${m.line}${m.checks ? `, ${m.checks} check${m.checks === 1 ? "" : "s"}` : ""})${m.description.length ? `\n    ${m.description.join(" ")}` : ""}`)
              .join("\n")
          : "No macros in the project's macro folders.";
      },
    },
    {
      name: "run_macro",
      description:
        "Run one of the project's macros on the bench server, as the console or as an actor. The runner judges its checks from what the players were told; you get each step and what each check saw.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "The macro's name." },
          args: { type: "string", description: "Its values, as typed after /m <name> (e.g. \"Bob faction=North\")." },
          as: { type: "string", description: "Run as this actor ({me} in the macro); default the console." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      run: async (a) => {
        const req: MacroRequest = { name: str(a["name"], "name"), ...(opt(a["args"]) ? { args: opt(a["args"]) } : {}), ...(opt(a["as"]) ? { as: opt(a["as"]) } : {}) };
        return describeRun(await runMacro(req));
      },
    },
    {
      name: "observe",
      description:
        "What a player is told: optionally run one command (as the console, or as an actor), then watch for some seconds and return every message the player was told. A refused command is reported, and its red message is in what the actor was told.",
      inputSchema: {
        type: "object",
        properties: {
          who: { type: "string", description: "Whose messages to read (an actor or a player)." },
          command: { type: "string", description: "A command to run first, without the slash (e.g. \"faction ally South\")." },
          as: { type: "string", description: "Run the command as this actor; default the console." },
          seconds: { type: "number", description: "How long to watch. Default 2, at most 30." },
        },
        required: ["who"],
        additionalProperties: false,
      },
      run: async (a) => {
        if (!ctx.scratchDir) {
          throw new Error("observe needs a macro folder the bench reads: start `mc-test explore` with --matrix/--target (it boots the bench), or --scratch <a folder in the bench's MCTEST_MACROS>.");
        }
        const who = str(a["who"], "who");
        const seconds = Math.min(30, Math.max(1, typeof a["seconds"] === "number" ? Math.round(a["seconds"]) : 2));
        const name = `explore.observe${++observed}`;
        mkdirSync(ctx.scratchDir, { recursive: true });
        writeFileSync(join(ctx.scratchDir, `${name}.macro`), observeMacro(name, who, seconds, opt(a["command"]), opt(a["as"])));
        const run = await runMacro({ name });
        const cmd = run.steps.find((s) => s.kind === "command");
        const window = run.steps.find((s) => s.check)?.check;
        const told = window?.told ?? [];
        return [
          ...(cmd ? [`${cmd.text.replace(/^-/, "")}: ${cmd.agentStatus === "carriedOn" ? `refused — ${cmd.detail ?? "it failed"}` : "ran"}`] : []),
          told.length
            ? `${who} was told, in ${seconds} s:\n${told.map((t) => `  #${t.seq} ${t.text}`).join("\n")}`
            : `${who} was told nothing in ${seconds} s.`,
        ].join("\n");
      },
    },
    {
      name: "act",
      description:
        "Drive an actor (an agent-owned fake player): command, chat, clickMenuText, clickMenuSlot, interactBlock, teleport, give, hold, sneak, setGameMode … with the verb's own args. Returns the agent's one-line outcome; use observe or menu to see what it caused.",
      inputSchema: {
        type: "object",
        properties: {
          actor: { type: "string" },
          verb: { type: "string" },
          args: { type: "object", description: "The verb's parameters, e.g. { \"text\": \"Alliances\" } for clickMenuText." },
        },
        required: ["actor", "verb"],
        additionalProperties: false,
      },
      run: async (a) => {
        const s = await session();
        const r = await s.call<{ detail?: string }>("player.act", {
          name: str(a["actor"], "actor"),
          verb: str(a["verb"], "verb"),
          ...(a["args"] && typeof a["args"] === "object" ? { args: a["args"] } : {}),
        });
        return `${String(a["actor"])} ${String(a["verb"])}${r.detail ? ` → ${r.detail}` : ""}`;
      },
    },
    {
      name: "menu",
      description: "What the menu an actor has open shows: every occupied slot, its item, name and lore.",
      inputSchema: { type: "object", properties: { actor: { type: "string" } }, required: ["actor"], additionalProperties: false },
      run: async (a) => {
        const s = await session();
        const r = await s.call<{ open: boolean; title?: string; type?: string; slots?: Array<{ slot: number; item: string; name?: string; lore?: string[]; playerInventory?: boolean }> }>(
          "player.menu",
          { name: str(a["actor"], "actor") },
        );
        if (!r.open) return `${String(a["actor"])} has no menu open.`;
        const rows = (r.slots ?? [])
          .filter((s) => !s.playerInventory)
          .map((s) => `  [${s.slot}] ${s.name ?? s.item}${s.lore?.length ? ` — ${s.lore.join(" / ")}` : ""}`);
        return [`${r.title ?? r.type ?? "menu"}:`, ...rows].join("\n");
      },
    },
    {
      name: "spawn",
      description: "Bring an actor (a fake player the bench owns) into the world, if it isn't there yet.",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
      run: async (a) => {
        const s = await session();
        await s.call("player.spawnFake", { name: str(a["name"], "name"), persist: true });
        return `${String(a["name"])} is in the world.`;
      },
    },
    {
      name: "note",
      description:
        "Record what you saw, for the person: kind \"matches\" (it behaves as an approved expectation says: name its id), or \"question\" (something only the person can decide: is it a bug?). Notes are never verdicts.",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["matches", "question"] },
          text: { type: "string" },
          expectation: { type: "string", description: "The approved expectation's id, for a match." },
        },
        required: ["kind", "text"],
        additionalProperties: false,
      },
      run: async (a) => {
        str(a["text"], "text");
        if (a["kind"] !== "matches" && a["kind"] !== "question") throw new Error('kind is "matches" or "question"');
        return "Noted.";
      },
    },
    {
      name: "propose",
      description:
        "Propose a new expectation in mc-test/features.yml: what should happen, what the player is told (word for word from the lang file), and how to test it. It's added as proposed — a person approves it in Command Center. You can't edit or approve expectations, only propose new ones.",
      inputSchema: {
        type: "object",
        properties: {
          feature: { type: "string", description: "The feature's id (created if new, with section)." },
          section: { type: "string", description: "The guide section, for a new feature (e.g. \"2.6 Alliances\")." },
          id: { type: "string", description: "A new expectation id, under the feature's (e.g. org.alliances.ask-again)." },
          text: { type: "string", description: "What should happen, as a sentence a person can check." },
          told: { type: "string", description: "What the player is told, word for word." },
          how: {
            type: "object",
            description: "{ \"macro\": name, \"args\"?: values, \"as\"?: actor } or { \"hand\": what a person does and looks for }",
          },
          source: { type: "string", description: "Why: what you saw that says so." },
        },
        required: ["feature", "id", "text", "how", "source"],
        additionalProperties: false,
      },
      run: async (a) => {
        const text = readFileSync(ctx.featuresPath, "utf8");
        const how = a["how"] as ExpectationHow | undefined;
        if (!how || typeof how !== "object") throw new Error("how is required");
        const out = addProposal(text, {
          feature: str(a["feature"], "feature"),
          ...(opt(a["section"]) ? { section: opt(a["section"]) } : {}),
          id: str(a["id"], "id"),
          text: str(a["text"], "text"),
          ...(opt(a["told"]) ? { told: opt(a["told"]) } : {}),
          how,
          source: `Claude (Explore): ${str(a["source"], "source")}`,
        });
        writeFileSync(ctx.featuresPath, out);
        ctx.log?.(`proposed ${String(a["id"])}`);
        return `Proposed ${String(a["id"])} (state: proposed). A person reads and approves it in Command Center.`;
      },
    },
  ];
}
