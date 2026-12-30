/**
 * A stand-in for a Minecraft server process, for `devSession.test.ts`: real stdio, real
 * MCTP socket, and plugin state that survives a restart unless its files are restored.
 *
 *   node fakeServer.mjs <agentPort>      (cwd = the server dir)
 *
 * Console: `stop`, `list`, `kill …`, `execute if entity …`, plus `region <name>`, `entity [sticky]`, `far-entity`, `players <n>`
 * and `crash`, which stand in for what a check does to the world. A `plugins/sut.jar`
 * containing "broken" logs a plugin load error; one containing "fatal" never boots, and
 * one containing "crystals" has an End with its ten crystals.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";

const port = Number(process.argv[2]);
const DATA = "plugins/regions.json";
const jar = existsSync("plugins/sut.jar") ? readFileSync("plugins/sut.jar", "utf8") : "";
if (jar.includes("fatal")) process.exit(3);
mkdirSync("world/playerdata", { recursive: true });
const regions = existsSync(DATA) ? JSON.parse(readFileSync(DATA, "utf8")) : ["Spawn"];
let entities = [];
/** The End's own crystals. Like a real server's, they load after it reports that it is ready. */
let end = [];
if (jar.includes("crystals")) setTimeout(() => (end = Array(10).fill("minecraft:end_crystal")), 300);
let players = 0;
let reads = 0;

/** The `type=` and `type=!` parts of a selector. */
const selected = (line) => (entity) =>
  [...line.matchAll(/type=(!?)(\w+)/g)].every(([, not, type]) => (entity === `minecraft:${type}`) !== (not === "!"));

const answers = {
  // Like a real agent, it undoes a fixture when the session closes; this one's undo does nothing.
  "fixture.set": ({ fixture }) => {
    if (fixture !== "regions.clean") return undefined;
    regions.length = 1;
    writeFileSync(DATA, JSON.stringify(regions));
    return { ok: true, fixture, applied: true, handle: "fx1" };
  },
  "session.create": () => ({ ok: true, sessionId: "s1", grantedCapabilities: ["worldTruth", "pluginState"] }),
  "session.close": () => ({ ok: true }),
  // `always.new` never reads the same twice: state no fixture can clean.
  "truth.assertPluginState": ({ query }) => ({ ok: true, value: query === "always.new" ? ++reads : regions.length }),
  "truth.getWorldBlock": () => ({ ok: true, block: { type: "minecraft:stone" } }),
};
const wss = new WebSocketServer({ host: "127.0.0.1", port, handleProtocols: () => "mctp.v1" });
wss.on("connection", (ws) =>
  ws.on("message", (raw) => {
    const { id, method, params } = JSON.parse(raw.toString());
    const result = answers[method]?.(params ?? {});
    const failed = method === "fixture.set" && !result;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, ...(failed ? { error: { code: -32005, message: `Unknown fixture: ${params.fixture}` } } : { result: result ?? {} }) }));
  }),
);
wss.on("listening", () => {
  if (jar.includes("broken")) console.log("[ERROR] Error occurred while enabling Sut v1 (Is it up to date?)");
  console.log(`MCTP listening on :${port}`);
  console.log('Done (0.1s)! For help, type "help"');
});

createInterface({ input: process.stdin }).on("line", (line) => {
  const [verb, arg] = line.split(" ");
  if (verb === "stop") process.exit(0);
  if (verb === "crash") process.exit(7);
  if (verb === "list") console.log(`There are ${players} of a max of 20 players online:`);
  if (verb === "execute" && line.includes("if entity")) {
    const found = (line.includes("in minecraft:the_end") ? end : [...entities, ...end]).filter(selected(line)).length;
    console.log(found ? `Test passed, count: ${found}` : "Test failed");
  }
  if (verb === "save-all") console.log("Saved the game");
  if (verb === "far-entity") {
    // What a real server leaves when a player walks away from an entity: a chunk location in a region file.
    mkdirSync("world/entities", { recursive: true });
    const region = Buffer.alloc(8192);
    region.writeUInt32BE(0x201, 40);
    writeFileSync("world/entities/r.5.5.mca", region);
  }
  if (verb === "kill") entities = entities.filter((e) => e === "minecraft:sticky" || !selected(line)(e));
  if (verb === "entity") entities.push(arg ? `minecraft:${arg}` : "minecraft:pig");
  if (verb === "players") players = Number(arg);
  if (verb === "region") {
    regions.push(arg);
    writeFileSync(DATA, JSON.stringify(regions));
  }
});
