import { describe, expect, it } from "vitest";
import { InProcessDriver, type InProcessLaunchOptions } from "../src/InProcessDriver.js";
import type { ProvisionOptions } from "../src/launch/ClientProvisioner.js";
import { selectDisplay } from "../src/launch/Display.js";

describe("rendered client isolation", () => {
  it("gives two simultaneous clients distinct directories, identities and endpoints", async () => {
    const directories: string[] = [], names: string[] = [], ports: string[] = [];
    const make = (username: string) => new InProcessDriver({
      username,
      startDisplaySession: async () => ({ choice: selectDisplay({ platform: "linux" }), env: {}, stop: async () => {} }),
      provision: async (o: ProvisionOptions) => {
        directories.push(o.gameDir ?? "shared-loader-version-directory");
        return { mc: "1.21.1", loader: "neoforge", loaderVersion: "21.1.251", javaPath: "java", mainClass: "Client", classpath: [], nativesDir: "/natives", assetsDir: "/assets", assetIndex: "17", platform: "linux", gameDir: o.gameDir ?? "/shared" };
      },
      spawn: async (launch) => {
        names.push(launch.args[launch.args.indexOf("--username") + 1]!);
        ports.push(launch.env.MCTEST_AGENT_PORT!);
        return { url: `ws://127.0.0.1:${launch.env.MCTEST_AGENT_PORT}/mctp`, stop: async () => {} };
      },
    } as InProcessLaunchOptions);
    const a = make("Alice"), b = make("Bob");
    try {
      await Promise.all([a.start(), b.start()]);
      expect(new Set(directories).size).toBe(2);
      expect(names.sort()).toEqual(["Alice", "Bob"]);
      expect(new Set(ports).size).toBe(2);
    } finally { await a.stop(); await b.stop(); }
  });
});
