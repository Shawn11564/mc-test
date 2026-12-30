/**
 * Capability-keyed driver selection. The engine NEVER hard-codes "use headless";
 * it asks the registry for the cheapest driver whose advertised capabilities
 * satisfy the test's requirements (or learns nothing satisfies → skip).
 *
 * The actual driver implementation (Mineflayer) is imported lazily in
 * `create()`, so selecting/registering does not pull the heavy dependency.
 */
import { matchCapabilities, type Capabilities, type RequiredCapabilities } from "@mc-test/protocol";
import { HEADLESS_CAPABILITIES } from "@mc-test/driver-headless/capabilities";
import { INPROCESS_CAPABILITIES } from "@mc-test/driver-inprocess/capabilities";
import { PIXEL_CAPABILITIES } from "@mc-test/driver-pixel/capabilities";

/** A started driver: its MCTP endpoint URL and a teardown hook. */
export interface DriverHandle {
  url: string;
  stop: () => Promise<void>;
  /** The client's screen as a file the runner can film (`--video`), when the driver has one. */
  framebuffer?: () => string | undefined;
  /** The process id of the client the driver launched, when it launched one. */
  pid?: () => number | undefined;
  /** That client's log file. */
  logPath?: () => string | undefined;
}

/**
 * Launch context for drivers that spawn an external process (M4). The in-process
 * driver uses it to launch the rendered client: which MC/loader, the display
 * backend (Xvfb in CI / desktop locally), the SUT mods + the client-agent jar to
 * inject. Drivers that need no launch (e.g. headless) ignore it.
 */
export interface DriverLaunchContext {
  username?: string;
  workDir?: string;
  cacheDir?: string;
  mc?: string;
  loader?: string;
  /** Pinned loader version (Forge/NeoForge need it for the modular launch). */
  loaderVersion?: string;
  display?: "xvfb" | "desktop";
  mods?: string[];
  clientAgentJar?: string;
  windowSize?: string;
  /** Start the client on a display it can be filmed from (`--video`, commandcenter spec/53). */
  filmable?: boolean;
  /** Extra options for the client's JVM (a dev session's hot-swap agent). */
  jvmArgs?: string[];
  /**
   * `java` executable to launch the rendered client with. The client's LWJGL build is MC-version
   * specific (e.g. LWJGL 3.3.1 in MC ≤1.20.x SIGSEGVs on Java 21 — "Unsupported JNI version"), so the
   * runner resolves a JDK matching the target's MC version and threads it here. Absent → `"java"`.
   */
  javaPath?: string;
}

/** A registered driver candidate. */
export interface DriverDescriptor {
  id: string;
  kind: string;
  /** Cost order (cheapest first): server < headless < inprocess < pixel. */
  cost: number;
  advertised: Capabilities;
  /**
   * Start the driver, returning its MCTP endpoint + teardown. `ctx` carries the
   * launch context for process-spawning drivers (M4 in-process); back-compat
   * drivers (headless) take no argument and ignore it.
   */
  create: (ctx?: DriverLaunchContext) => Promise<DriverHandle>;
}

export interface SelectionResult {
  driver?: DriverDescriptor;
  unmet: string[];
}

/** Holds the configured drivers and selects among them by capability. */
export class DriverRegistry {
  private readonly drivers: DriverDescriptor[] = [];

  register(descriptor: DriverDescriptor): void {
    this.drivers.push(descriptor);
  }

  list(): readonly DriverDescriptor[] {
    return this.drivers;
  }

  /**
   * Pick the cheapest driver satisfying `required`. With a `pin`, only that
   * driver id is considered. Returns the aggregate `unmet[]` of the most-capable
   * candidate when nothing fits.
   */
  select(required: RequiredCapabilities, pin?: string): SelectionResult {
    const candidates = (pin ? this.drivers.filter((d) => d.id === pin) : this.drivers)
      .slice()
      .sort((a, b) => a.cost - b.cost);
    let bestUnmet: string[] = [];
    let fewest = Number.POSITIVE_INFINITY;
    for (const driver of candidates) {
      const match = matchCapabilities(required, driver.advertised);
      if (match.ok) return { driver, unmet: [] };
      if (match.unmet.length < fewest) {
        fewest = match.unmet.length;
        bestUnmet = match.unmet;
      }
    }
    return { unmet: bestUnmet };
  }
}

const SERVER_COST = 1; // server(1) < headless(2) < inprocess(3) < pixel(4)
const HEADLESS_COST = 2;
const INPROCESS_COST = 3;
const PIXEL_COST = 4;

/**
 * The `server` driver has **no MCTP endpoint of its own** — its "connection" IS a
 * co-selected server agent (`server-bukkit`/`server-fabric`/`server-forge`/
 * `server-neoforge`). `create()` returns this sentinel URL; the Runner detects
 * `descriptor.id === "server"` and promotes the first co-selected agent to the
 * primary (driver) connection, so a server-truth-only test (e.g. `mod.loaded`)
 * runs with NO player join — the only way to assert on a Forge/NeoForge server,
 * whose FML handshake a headless bot cannot complete.
 */
export const SERVER_DRIVER_SENTINEL = "mctp+server-agent://primary";

/**
 * What the `server` driver advertises for **driver selection** (`registry.select`).
 * Deliberately ONLY the purely server-owned caps no UI driver has — so a
 * server-truth test (top-level `requires: { pluginState: true }` etc.) picks this
 * cost-1 driver, while UI tests (`command`/`containerGui`/`clientScreens`) never
 * match it and fall through to headless/inprocess. `loader`/`mcVersionRange` are
 * broad (the real per-step caps come from the promoted agent's live grant + the
 * `unionAdvertised()`); they only matter if a test explicitly requires them.
 */
export const SERVER_DRIVER_CAPABILITIES: Capabilities = {
  worldTruth: true,
  pluginState: true,
  fixtures: true,
  fakePlayers: true,
  // Saved macros run on the server agent (bench.runMacro): a server-owned surface, so a
  // macro-only test (`mc-test run --features`) picks this driver. An agent without it
  // refuses the session and the test skips with unmet [benchMacros].
  benchMacros: true,
  loader: ["spigot", "paper", "folia", "fabric", "forge", "neoforge", "quilt", "vanilla"],
  mcVersionRange: ">=1.8",
};

/**
 * The default registry (M2 + M4 + M5 + F5): the `server` truth-only driver (cost
 * 1), the headless driver (cost 2), the in-process rendered-client driver (cost
 * 3), and the pixel/OCR driver (cost 4 — the universal **last resort**).
 * Selection is by cost — a `pluginState`/`worldTruth`-only test (no UI) picks the
 * cheapest `server` driver; a `containerGui` test picks headless; a
 * `clientScreens` test pulls in the in-process driver; and pixel is chosen
 * **only** when nothing cheaper satisfies the test (or it is explicitly pinned via
 * `driver: pixel`). Every implementation is lazy-imported in `create()` so
 * registering pulls in no heavy dependency.
 */
export function defaultRegistry(): DriverRegistry {
  const registry = new DriverRegistry();
  // The `server` driver starts NO process — its primary connection is a
  // co-selected server agent, wired up by the Runner (see SERVER_DRIVER_SENTINEL).
  registry.register({
    id: "server",
    kind: "serverAgent",
    cost: SERVER_COST,
    advertised: SERVER_DRIVER_CAPABILITIES,
    create: async () => ({ url: SERVER_DRIVER_SENTINEL, stop: async () => {} }),
  });
  registry.register({
    id: "headless",
    kind: "headlessBot",
    cost: HEADLESS_COST,
    advertised: HEADLESS_CAPABILITIES,
    create: async () => {
      const { HeadlessDriver } = await import("@mc-test/driver-headless");
      const driver = new HeadlessDriver();
      const { url } = await driver.start();
      return { url, stop: () => driver.stop() };
    },
  });
  registry.register({
    id: "inprocess",
    kind: "clientMod",
    cost: INPROCESS_COST,
    advertised: INPROCESS_CAPABILITIES,
    create: async (ctx) => {
      const { InProcessDriver } = await import("@mc-test/driver-inprocess");
      const driver = new InProcessDriver({ ...(ctx ?? {}) });
      const { url } = await driver.start();
      return { url, stop: () => driver.stop(), framebuffer: () => driver.framebufferFile, pid: () => driver.pid, logPath: () => driver.logPath };
    },
  });
  registry.register({
    id: "pixel",
    kind: "pixelOcr",
    cost: PIXEL_COST,
    advertised: PIXEL_CAPABILITIES,
    create: async (ctx) => {
      const { PixelDriver } = await import("@mc-test/driver-pixel");
      const driver = new PixelDriver({
        ...(ctx?.mc ? { mc: ctx.mc } : {}),
        ...(ctx?.loader ? { loader: ctx.loader } : {}),
        ...(ctx?.display ? { display: ctx.display } : {}),
      });
      const { url } = await driver.start(); // honest failure: the stub backend is unimplemented
      return { url, stop: () => driver.stop() };
    },
  });
  return registry;
}
