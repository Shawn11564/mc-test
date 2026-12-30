/**
 * The frame recorder (commandcenter spec/53 P2): Xvfb's XWD screen file → PNG
 * frames on a real-time timeline. Synthetic XWD files with the layout Xvfb writes
 * (version 7, ZPixmap, 32 bpp TrueColor, LSBFirst) and a fake clock — no X server.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { crc32, decodeXwd, encodePng, ffconcatOf, ffmpegArgs, FrameRecorder } from "../src/launch/FrameRecorder.js";

/** An XWD file as `Xvfb -fbdir` writes it, filled by `color(x, y)` → [r, g, b]. */
function xwd(width: number, height: number, color: (x: number, y: number) => [number, number, number], byteOrder = 0): Buffer {
  const name = Buffer.from("Xvfb main window\0");
  const headerSize = 100 + name.length;
  const ncolors = 2;
  const bytesPerLine = width * 4;
  const buf = Buffer.alloc(headerSize + ncolors * 12 + bytesPerLine * height);
  const fields = [
    headerSize, 7, 2, 24, width, height, 0, byteOrder, 32, byteOrder, 32, 32, bytesPerLine, 4,
    0xff0000, 0x00ff00, 0x0000ff, 8, 256, ncolors, width, height, 0, 0, 0,
  ];
  fields.forEach((v, i) => buf.writeUInt32BE(v, i * 4));
  name.copy(buf, 100);
  const data = headerSize + ncolors * 12;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = color(x, y);
      const pixel = ((r << 16) | (g << 8) | b) >>> 0;
      const at = data + y * bytesPerLine + x * 4;
      if (byteOrder === 0) buf.writeUInt32LE(pixel, at);
      else buf.writeUInt32BE(pixel, at);
    }
  }
  return buf;
}

/** Decode the PNGs this module writes (8-bit RGB, filter 0) back to RGB. */
function readPng(png: Buffer): { width: number; height: number; rgb: Buffer } {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  let p = 8;
  let width = 0, height = 0;
  const idat: Buffer[] = [];
  while (p < png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString("latin1", p + 4, p + 8);
    const body = png.subarray(p + 8, p + 8 + len);
    expect(png.readUInt32BE(p + 8 + len)).toBe(crc32(png.subarray(p + 4, p + 8), body));
    if (type === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); }
    if (type === "IDAT") idat.push(body);
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width * 3 + 1)]).toBe(0);
    raw.copy(rgb, y * width * 3, y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1));
  }
  return { width, height, rgb };
}

describe("decodeXwd", () => {
  const gradient = (x: number, y: number): [number, number, number] => [x * 40, y * 60, 200];

  it("reads Xvfb's LSBFirst 32 bpp screen into RGB, top row first", () => {
    const f = decodeXwd(xwd(4, 3, gradient));
    expect([f.width, f.height]).toEqual([4, 3]);
    expect([...f.rgb.subarray(0, 3)]).toEqual([0, 0, 200]);
    const at = (2 * 4 + 3) * 3; // x=3, y=2
    expect([...f.rgb.subarray(at, at + 3)]).toEqual([120, 120, 200]);
  });

  it("reads MSBFirst files the same", () => {
    expect(decodeXwd(xwd(4, 3, gradient, 1)).rgb).toEqual(decodeXwd(xwd(4, 3, gradient, 0)).rgb);
  });

  it("refuses what it can't read instead of filming garbage", () => {
    expect(() => decodeXwd(Buffer.alloc(40))).toThrow(/too short/);
    const truncated = xwd(4, 3, gradient).subarray(0, 150);
    expect(() => decodeXwd(truncated)).toThrow(/shorter than its image/);
  });
});

describe("encodePng", () => {
  it("round-trips the pixels (valid chunks and CRCs)", () => {
    const frame = decodeXwd(xwd(5, 4, (x, y) => [x * 50, 255 - y * 50, (x + y) * 20]));
    const back = readPng(encodePng(frame));
    expect([back.width, back.height]).toEqual([5, 4]);
    expect(back.rgb).toEqual(frame.rgb);
  });
});

describe("FrameRecorder", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mctest-rec-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A recorder on a fake clock whose screen is whatever `screen` holds when sampled. */
  function rig(fps = 4) {
    let now = 1_000_000;
    let screen: Buffer | null = null;
    let pending: (() => void) | null = null;
    const rec = new FrameRecorder({
      source: "/fake/Xvfb_screen0",
      dir: join(dir, "video"),
      fps,
      read: () => {
        if (!screen) throw new Error("ENOENT");
        return screen;
      },
      now: () => now,
      schedule: (fn) => {
        pending = fn;
        return 1;
      },
      cancel: () => {
        pending = null;
      },
    });
    return {
      rec,
      show: (b: Buffer | null) => { screen = b; },
      /** Advance the clock to the next sample slot and take it. */
      step: (ms = 1000 / fps) => { now += ms; const fn = pending; pending = null; fn?.(); },
      at: () => now,
    };
  }

  it("writes a frame only when the screen changes, on the real timeline", () => {
    const red = xwd(2, 2, () => [255, 0, 0]);
    const blue = xwd(2, 2, () => [0, 0, 255]);
    const r = rig(4);
    r.show(red);
    r.rec.start();          // t=0: red
    r.step();               // t=250: red again (a repeat)
    r.step();               // t=500: red
    r.show(blue);
    r.step();               // t=750: blue
    r.step();               // t=1000: blue
    const rec = r.rec.stop();
    expect(rec.frames.map((f) => [f.file, f.t])).toEqual([["frame-00001.png", 0], ["frame-00002.png", 750]]);
    expect(rec.repeats).toBe(3);
    expect(readdirSync(join(dir, "video")).filter((f) => f.endsWith(".png"))).toHaveLength(2);
    expect(readPng(readFileSync(join(dir, "video", "frame-00002.png"))).rgb[2]).toBe(255);
    // The concat list shows red for 0.75 s and blue until the stop.
    const list = readFileSync(join(dir, "video", "frames.ffconcat"), "utf8");
    expect(list).toBe("ffconcat version 1.0\nfile 'frame-00001.png'\nduration 0.750\nfile 'frame-00002.png'\nduration 0.250\nfile 'frame-00002.png'\n");
    const json = JSON.parse(readFileSync(join(dir, "video", "frames.json"), "utf8"));
    expect(json.frames[1].at).toBe(json.startedAt + 750);
  });

  it("counts a sample it can't read as a miss and keeps going", () => {
    const r = rig(2);
    r.rec.start();          // no screen file yet
    r.show(xwd(2, 2, () => [9, 9, 9]));
    r.step();
    const rec = r.rec.stop();
    expect(rec.misses).toBe(1);
    expect(rec.frames).toHaveLength(1);
    expect(rec.frames[0]!.t).toBe(500);
  });
});

describe("ffconcatOf / ffmpegArgs", () => {
  it("an empty recording is an empty list", () => {
    expect(ffconcatOf([], 4, 0)).toBe("ffconcat version 1.0\n");
  });

  it("encodes to an H.264 MP4 a phone plays: even size, yuv420p, faststart", () => {
    const args = ffmpegArgs("frames.ffconcat", "video.mp4", 4);
    expect(args).toEqual(expect.arrayContaining(["-f", "concat", "-safe", "0", "-i", "frames.ffconcat", "-c:v", "libx264", "+faststart", "video.mp4"]));
    expect(args.join(" ")).toContain("format=yuv420p");
  });
});
