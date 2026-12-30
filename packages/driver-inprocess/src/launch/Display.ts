/**
 * Display-backend selection + lifecycle for the rendered client (ROADMAP §8.2).
 *
 * A rendered Minecraft client needs a GL context; CI is headless. On Linux we
 * default to **Xvfb + software GL** (Mesa/llvmpipe); on a desktop runner
 * (win32/darwin, or an explicit `desktop` pref) we render natively. An explicit
 * `pref` always wins.
 *
 * `selectDisplay` is PURE (unit-tested). `startDisplay` is the lifecycle: on the
 * Xvfb path it reuses an ambient `DISPLAY` when present (e.g. under `xvfb-run` or
 * a desktop X server) and otherwise spawns a managed `Xvfb`, learning the chosen
 * display from `-displayfd` (a real readiness signal, not a fixed sleep). The
 * spawner is injectable so the wiring is testable without an X server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { leasePort, type PortLease } from "@mc-test/port-lease";

/** The display backends a rendered client can run under. */
export type DisplayBackend = "xvfb" | "desktop";

/** A resolved display choice: the backend, an optional `:N` display id, and the
 *  environment overlay the client process should inherit. */
export interface DisplayChoice {
  backend: DisplayBackend;
  display?: string;
  env: Record<string, string>;
}

/** Default X display id for the Xvfb path. */
const DEFAULT_XVFB_DISPLAY = ":99";

/**
 * Select the display backend for a rendered client.
 *
 * - An explicit `pref` wins (`xvfb` or `desktop`).
 * - Otherwise: `desktop` on win32/darwin, `xvfb` on linux (the CI path).
 *
 * The Xvfb path sets `DISPLAY` (default `:99`, overridable via `display`) plus
 * `LIBGL_ALWAYS_SOFTWARE=1` so Mesa/llvmpipe is used for a deterministic, GPU-free
 * frame. The desktop path adds no env overlay.
 */
export function selectDisplay(opts: {
  platform: NodeJS.Platform;
  pref?: DisplayBackend;
  display?: string;
}): DisplayChoice {
  const backend: DisplayBackend =
    opts.pref ?? (opts.platform === "linux" ? "xvfb" : "desktop");

  if (backend === "xvfb") {
    const display = opts.display ?? DEFAULT_XVFB_DISPLAY;
    return {
      backend,
      display,
      env: { DISPLAY: display, LIBGL_ALWAYS_SOFTWARE: "1" },
    };
  }

  return { backend, env: {} };
}

/** Build the `Xvfb` argv for a managed virtual display. `-displayfd 1` makes
 *  Xvfb pick/confirm a free display and print its number to stdout when ready.
 *  `fbdir` makes Xvfb keep its screen in a memory-mapped file (`Xvfb_screen0`, XWD
 *  format) in that directory — what `FrameRecorder` reads to film the client. */
export function xvfbArgs(display: string | undefined, width: number, height: number, fbdir?: string): string[] {
  return [
    ...(display ? [display] : []),
    "-screen", "0", `${width}x${height}x24`,
    ...(fbdir ? ["-fbdir", fbdir] : []),
    "-nolisten", "tcp", "-displayfd", "1",
  ];
}

/**
 * Is this ambient display really the user's desktop under WSL? WSLg exports
 * `DISPLAY=:0` (and `WAYLAND_DISPLAY`) into every WSL shell, and a window opened on
 * it appears on the Windows desktop. The `xvfb` backend promises an off-screen
 * client, so a WSLg display must never be reused for it: a managed Xvfb is started
 * instead. Pure, so the rule is testable without WSL.
 */
export function isWslgDisplay(env: { WSL_DISTRO_NAME?: string; WAYLAND_DISPLAY?: string; DISPLAY?: string }, wslgMounted: boolean): boolean {
  if (!env.DISPLAY) return false;
  const underWsl = Boolean(env.WSL_DISTRO_NAME) || wslgMounted;
  return underWsl && (wslgMounted || Boolean(env.WAYLAND_DISPLAY));
}

/** A started display: the env overlay to merge into the client + a teardown. */
export interface DisplaySession {
  choice: DisplayChoice;
  env: Record<string, string>;
  stop: () => Promise<void>;
  /**
   * The screen's framebuffer file (XWD), when a managed Xvfb was started with
   * `fbdir`. Absent for a reused or desktop display: those can't be filmed.
   */
  framebufferFile?: string;
}

/** Spawner shape (injectable). Returns the child + a promise of its ready DISPLAY. */
export type XvfbSpawner = (args: string[]) => { child: ChildProcess; ready: Promise<string> };

/**
 * Start (or reuse) a display for the rendered client.
 *
 * - `desktop` → no-op session (use the ambient display; none on headless win/mac).
 * - `xvfb` with an ambient `DISPLAY` (xvfb-run / desktop X) → reuse it + software GL.
 * - `xvfb` with no ambient display → spawn a managed `Xvfb`, wait for `-displayfd`.
 */
export async function startDisplay(opts: {
  platform: NodeJS.Platform;
  pref?: DisplayBackend;
  display?: string;
  width?: number;
  height?: number;
  /** Ambient display (defaults to `process.env.DISPLAY`); reused when set. */
  existingDisplay?: string | undefined;
  /**
   * Keep the managed Xvfb's screen in a file in this directory, so it can be
   * filmed (`DisplaySession.framebufferFile`). Forces a managed display: an
   * ambient one isn't ours to film.
   */
  fbdir?: string;
  /** Is the ambient display WSLg's? Defaults to probing `/mnt/wslg` and the env. */
  wslg?: boolean;
  /** Injected Xvfb spawner (defaults to a real `Xvfb` child). */
  spawn?: XvfbSpawner;
}): Promise<DisplaySession> {
  const choice = selectDisplay({
    platform: opts.platform,
    ...(opts.pref ? { pref: opts.pref } : {}),
    ...(opts.display ? { display: opts.display } : {}),
  });

  if (choice.backend !== "xvfb") {
    return { choice, env: choice.env, stop: async () => {} };
  }

  const ambient = opts.existingDisplay ?? process.env.DISPLAY;
  const wslg =
    opts.wslg ??
    (opts.platform === "linux" &&
      isWslgDisplay(
        { ...process.env, ...(ambient !== undefined ? { DISPLAY: ambient } : {}) },
        existsSync("/mnt/wslg"),
      ));
  if (ambient && wslg) {
    console.warn(`[mc-test] DISPLAY ${ambient} is WSLg's (it shows windows on the Windows desktop); starting a private Xvfb instead.`);
  }
  if (ambient && !wslg && !opts.fbdir) {
    // Reuse the display already provided (xvfb-run wraps us / a desktop X exists).
    const env = { DISPLAY: ambient, LIBGL_ALWAYS_SOFTWARE: "1" };
    return { choice: { ...choice, display: ambient, env }, env, stop: async () => {} };
  }

  const spawner = opts.spawn ?? defaultXvfbSpawner;
  // Reserve a number while Xvfb starts. Explicit numbers also avoid WSLg's socket
  // directory confusing Xvfb's automatic displayfd scan starting at display zero.
  let reservation: PortLease | undefined;
  let display = opts.display;
  if (!display) {
    let from = 30000;
    for (;;) {
      reservation = await leasePort({ from, to: 30999 });
      const number = reservation.port - 29900;
      if (!existsSync(`/tmp/.X${number}-lock`) && !existsSync(`/tmp/.X11-unix/X${number}`)) { display = `:${number}`; break; }
      from = reservation.port + 1; reservation.release();
    }
  }
  try {
    const { child, ready } = spawner(xvfbArgs(display, opts.width ?? 1280, opts.height ?? 720, opts.fbdir));
    const num = await ready;
    const resolved = num.startsWith(":") ? num : `:${num}`;
    const env = { DISPLAY: resolved, LIBGL_ALWAYS_SOFTWARE: "1" };
    return {
      choice: { ...choice, display: resolved, env },
      env,
      ...(opts.fbdir ? { framebufferFile: `${opts.fbdir.replace(/\/+$/, "")}/Xvfb_screen0` } : {}),
      stop: async () =>
        new Promise<void>((resolve) => {
          child.once("exit", () => { reservation?.release(); resolve(); });
          child.kill();
        }),
    };
  } catch (err) {
    reservation?.release();
    if (opts.platform === "linux") throw new Error(`Unable to start the virtual client display: ${String(err)}`);
    // Xvfb isn't available — e.g. a desktop OS that has no Xvfb binary (Windows/macOS), or a Linux
    // box that lacks it. Rather than failing the boot with `spawn Xvfb ENOENT`, fall back to rendering
    // on the native desktop display. (Selection still honors the explicit `xvfb` pref per its contract;
    // this is a runtime safety net so a `display: xvfb` matrix row also runs on a real desktop.)
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[mc-test] Xvfb unavailable (${reason}); falling back to the desktop display.`);
    const desktop: DisplayChoice = { backend: "desktop", env: {} };
    return { choice: desktop, env: desktop.env, stop: async () => {} };
  }
}

/** Real `Xvfb` spawner: reads the chosen display number from `-displayfd` (stdout). */
const defaultXvfbSpawner: XvfbSpawner = (args) => {
  const child = spawn("Xvfb", args, { stdio: ["ignore", "pipe", "pipe"] });
  const ready = new Promise<string>((resolve, reject) => {
    let buf = "";
    let errors = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Xvfb readiness timeout: ${errors}`)); }, 10000);
    child.stderr?.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-4000); });
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString();
      const m = /(\d+)/.exec(buf.trim());
      if (m && m[1]) {
        child.stdout?.off("data", onData);
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    child.stdout?.on("data", onData);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Xvfb exited before ready (code ${code ?? "?"}): ${errors}`)); });
  });
  return { child, ready };
};
