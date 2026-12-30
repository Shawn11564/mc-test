// Download once before the real rendered acceptance run; no display or desktop window is opened.
import { provisionClient } from "../packages/driver-inprocess/dist/launch/ClientProvisioner.js";
import { resolve } from "node:path";
const client = await provisionClient({
  mc: "1.21.1", loader: "neoforge", loaderVersion: "21.1.251", experimentalLoaders: ["neoforge"],
  mods: [resolve(process.env.MAPFACTIONS_ROOT ?? "../MapFactions", "build/libs/mapfactions-1.0.0.jar")],
  clientAgentJar: resolve("agents/client-neoforge/build/libs/agent-client-neoforge.jar"),
  gameDir: resolve(".mc-test/connected-factions/provision-only"), onLog: console.log,
});
console.log(`Client ready: ${client.gameDir}`);
