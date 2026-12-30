/**
 * Talks to `agents/hotswap`, the -javaagent of a JVM the dev session started. Like the server's
 * console this manages a process, so it is outside MCTP: no driver has it and no test can use it.
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { sameBehavior, type SwapPlan } from "./SwapPlan.js";

const TIMEOUT_MS = 30_000;

/** One JVM's agent: the folder it writes its address to, which `reset()` empties before each start. */
export class SwapAgent {
  private readonly dir: string;

  constructor(
    dir: string,
    private readonly jar: string,
  ) {
    this.dir = resolve(dir);
    this.reset();
  }

  /** The JVM option that loads the agent. */
  get jvmArg(): string {
    return `-javaagent:${this.jar}=${this.dir}`;
  }

  /** Forget the last process, so its address is never taken for the next one's. */
  reset(): void {
    mkdirSync(this.dir, { recursive: true });
    rmSync(join(this.dir, "agent"), { force: true });
  }

  private async ask(command: "read" | "redefine", plan: SwapPlan, bytes: (c: SwapPlan["classes"][number]) => Buffer): Promise<void> {
    let address: string;
    try {
      address = readFileSync(join(this.dir, "agent"), "utf8");
    } catch {
      throw new Error("this process runs without the hot-swap agent");
    }
    const [port, token] = address.trim().split(" ");
    const lines = [token, command, ...plan.siblings.map((name) => `sibling ${name}`), ...plan.classes.map((c) => `class ${c.name} ${bytes(c).toString("base64")}`), "end", ""];
    const answer = await new Promise<string>((res, reject) => {
      const socket = connect(Number(port), "127.0.0.1", () => socket.end(lines.join("\n")));
      let text = "";
      socket.setEncoding("utf8");
      socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error("the hot-swap agent does not answer")));
      socket.on("data", (chunk: string) => (text += chunk));
      socket.on("error", reject);
      socket.on("close", () => res(text));
    });
    const replies = answer.trimEnd().split("\n");
    const last = replies.pop() ?? "";
    if (last !== "ok") throw new Error(last.startsWith("error ") ? last.slice(6) : "the hot-swap agent did not finish its answer");
    if (replies.length !== plan.classes.length) throw new Error("the hot-swap agent left out a class");
    for (const line of replies) {
      const [, name, loaded, prepared] = line.split(" ");
      if (!sameBehavior(Buffer.from(loaded!, "base64"), Buffer.from(prepared!, "base64"))) {
        throw new Error(command === "read" ? `something changed ${name} while it loaded, so the jar doesn't say what runs` : `the JVM still runs another ${name}`);
      }
    }
  }

  /** Throws unless the JVM runs exactly the build the plan starts from. */
  check(plan: SwapPlan): Promise<void> {
    return this.ask("read", plan, (c) => c.before);
  }

  /** Load the new build, and make sure that is what runs. Throws when it doesn't; the process then needs a restart. */
  swap(plan: SwapPlan): Promise<void> {
    return this.ask("redefine", plan, (c) => c.after);
  }
}
