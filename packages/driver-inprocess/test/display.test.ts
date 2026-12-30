/**
 * Display-backend selection (pure). win32/darwin render natively; linux defaults
 * to Xvfb + software GL; an explicit pref always wins.
 */
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { isWslgDisplay, selectDisplay, startDisplay, xvfbArgs, type XvfbSpawner } from "../src/launch/Display.js";

describe("selectDisplay", () => {
  it("renders natively (desktop) on win32 and darwin", () => {
    expect(selectDisplay({ platform: "win32" }).backend).toBe("desktop");
    expect(selectDisplay({ platform: "darwin" }).backend).toBe("desktop");
  });

  it("defaults to xvfb on linux (the CI path) with DISPLAY + software GL", () => {
    const choice = selectDisplay({ platform: "linux" });
    expect(choice.backend).toBe("xvfb");
    expect(choice.display).toBe(":99");
    expect(choice.env["DISPLAY"]).toBe(":99");
    expect(choice.env["LIBGL_ALWAYS_SOFTWARE"]).toBe("1");
  });

  it("honors an explicit display id on the xvfb path", () => {
    const choice = selectDisplay({ platform: "linux", display: ":42" });
    expect(choice.display).toBe(":42");
    expect(choice.env["DISPLAY"]).toBe(":42");
  });

  it("lets an explicit pref win over the platform default", () => {
    // Force Xvfb on a desktop OS…
    const forcedXvfb = selectDisplay({ platform: "win32", pref: "xvfb" });
    expect(forcedXvfb.backend).toBe("xvfb");
    expect(forcedXvfb.env["LIBGL_ALWAYS_SOFTWARE"]).toBe("1");
    // …and force desktop on linux (no env overlay).
    const forcedDesktop = selectDisplay({ platform: "linux", pref: "desktop" });
    expect(forcedDesktop.backend).toBe("desktop");
    expect(forcedDesktop.env).toEqual({});
  });
});

describe("xvfbArgs", () => {
  it("builds an Xvfb argv with software-friendly defaults + -displayfd readiness", () => {
    const args = xvfbArgs(":99", 1280, 720);
    expect(args).toEqual([":99", "-screen", "0", "1280x720x24", "-nolisten", "tcp", "-displayfd", "1"]);
  });

  it("keeps the screen in a file with -fbdir when asked (the recorder's source)", () => {
    expect(xvfbArgs(":40", 854, 480, "/tmp/s")).toEqual([":40", "-screen", "0", "854x480x24", "-fbdir", "/tmp/s", "-nolisten", "tcp", "-displayfd", "1"]);
  });
});

describe("isWslgDisplay", () => {
  it("is WSLg when WSL exports a Wayland socket or /mnt/wslg exists", () => {
    expect(isWslgDisplay({ DISPLAY: ":0", WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0" }, false)).toBe(true);
    expect(isWslgDisplay({ DISPLAY: ":0" }, true)).toBe(true);
  });

  it("is not WSLg on a plain Linux box, under xvfb-run, or with no DISPLAY", () => {
    expect(isWslgDisplay({ DISPLAY: ":99" }, false)).toBe(false);
    expect(isWslgDisplay({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }, false)).toBe(false); // a Linux desktop, not WSL
    expect(isWslgDisplay({ WSL_DISTRO_NAME: "Ubuntu" }, true)).toBe(false);
  });
});

/** A fake Xvfb child: `kill()` emits `exit` so `stop()` resolves. */
function fakeChild(): EventEmitter & { kill: () => void } {
  const ee = new EventEmitter() as EventEmitter & { kill: () => void; stdout?: unknown };
  ee.kill = () => {
    ee.emit("exit", 0);
  };
  return ee;
}

describe("startDisplay (lifecycle)", () => {
  it("desktop → no-op session with no env overlay", async () => {
    const session = await startDisplay({ platform: "win32" });
    expect(session.choice.backend).toBe("desktop");
    expect(session.env).toEqual({});
    await session.stop();
  });

  it("xvfb with an ambient DISPLAY → reuses it (xvfb-run / desktop X) + software GL", async () => {
    let spawned = false;
    const spawn: XvfbSpawner = () => {
      spawned = true;
      return { child: fakeChild() as never, ready: Promise.resolve("0") };
    };
    const session = await startDisplay({ platform: "linux", existingDisplay: ":7", wslg: false, spawn });
    expect(spawned).toBe(false); // ambient display reused, no Xvfb spawned
    expect(session.env["DISPLAY"]).toBe(":7");
    expect(session.env["LIBGL_ALWAYS_SOFTWARE"]).toBe("1");
    await session.stop();
  });

  it("xvfb with no ambient display → spawns a managed Xvfb and learns its display", async () => {
    let sawArgs: string[] | undefined;
    const spawn: XvfbSpawner = (args) => {
      sawArgs = args;
      return { child: fakeChild() as never, ready: Promise.resolve("88") };
    };
    const session = await startDisplay({ platform: "linux", existingDisplay: undefined, spawn });
    expect(sawArgs?.[0]).toMatch(/^:\d+$/); // a leased display number
    expect(session.env["DISPLAY"]).toBe(":88"); // learned from -displayfd
    expect(session.env["LIBGL_ALWAYS_SOFTWARE"]).toBe("1");
    await session.stop(); // kill() → exit → resolves
  });

  it("never reuses WSLg's display: that one shows the client on the Windows desktop (spec/53 P1)", async () => {
    let sawArgs: string[] | undefined;
    const spawn: XvfbSpawner = (args) => {
      sawArgs = args;
      return { child: fakeChild() as never, ready: Promise.resolve("31") };
    };
    const session = await startDisplay({ platform: "linux", existingDisplay: ":0", wslg: true, spawn });
    expect(sawArgs).toBeDefined(); // a private Xvfb was started instead
    expect(session.env["DISPLAY"]).toBe(":31");
    await session.stop();
  });

  it("a filmable display is always a managed Xvfb with its screen in a file", async () => {
    let sawArgs: string[] | undefined;
    const spawn: XvfbSpawner = (args) => {
      sawArgs = args;
      return { child: fakeChild() as never, ready: Promise.resolve("32") };
    };
    // Even with an ambient (non-WSLg) display: that one isn't ours to film.
    const session = await startDisplay({ platform: "linux", existingDisplay: ":7", wslg: false, fbdir: "/tmp/screen-x/", width: 854, height: 480, spawn });
    expect(sawArgs).toEqual(expect.arrayContaining(["-fbdir", "/tmp/screen-x/", "854x480x24"]));
    expect(session.framebufferFile).toBe("/tmp/screen-x/Xvfb_screen0");
    await session.stop();
  });

  it("xvfb requested but Xvfb is unavailable (no ambient display) → falls back to the desktop display", async () => {
    // Simulate a desktop OS with no Xvfb binary: the spawn fails (ENOENT). Rather than crashing the
    // boot with `spawn Xvfb ENOENT`, startDisplay renders on the native desktop display.
    const spawn: XvfbSpawner = () => ({
      child: fakeChild() as never,
      ready: Promise.reject(new Error("spawn Xvfb ENOENT")),
    });
    const session = await startDisplay({ platform: "win32", pref: "xvfb", existingDisplay: undefined, spawn });
    expect(session.choice.backend).toBe("desktop");
    expect(session.env).toEqual({});
    await session.stop();
  });
});
