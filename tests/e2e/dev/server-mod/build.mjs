/** Compile and jar the fixture mod: node build.mjs <mod dir> <out jar>. Needs only a JDK and the agents' core jar. */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const [mod, jar] = process.argv.slice(2);
const home = process.env.JAVA_HOME;
const run = (tool, ...args) => {
  const r = spawnSync(home ? join(home, "bin", tool) : tool, args, { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
const classes = join(mod, "classes");
rmSync(classes, { recursive: true, force: true });
mkdirSync(classes, { recursive: true });
mkdirSync(dirname(jar), { recursive: true });
run("javac", "--release", "17", "-cp", "agents/core/build/libs/core-0.1.0.jar", "-d", classes, join(mod, "src/devfixture/DevFixture.java"));
run("jar", "--create", "--file", jar, "-C", classes, ".", "-C", join(mod, "resources"), ".");
