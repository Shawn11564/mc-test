/**
 * Film a rendered client by reading its Xvfb screen (commandcenter spec/53 P2).
 *
 * A managed Xvfb started with `-fbdir` keeps the screen in a memory-mapped XWD
 * file. The recorder samples that file at a fixed rate, encodes each new frame as
 * a PNG (zlib, no native dependency), and writes a timeline: `frames.json` (each
 * frame's wall-clock time) and `frames.ffconcat` (ffmpeg's concat list, with each
 * frame's real duration). It never touches the game: no MCTP round trip, no render
 * thread stall, and it films exactly what the screen shows — toasts, chat, GUIs.
 *
 * An identical frame isn't written twice: it extends the previous frame's
 * duration, so a static menu costs one file. `encode()` turns the list into an
 * MP4 with whatever ffmpeg it is given (the one in WSL, or the caller's on
 * Windows — the list's paths are relative, so either works).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

/** One decoded XWD screen: tightly packed RGB rows. */
export interface RgbFrame {
  width: number;
  height: number;
  /** width × height × 3 bytes, row-major, top row first. */
  rgb: Buffer;
}

/** Shift that brings a channel mask's low bit to bit 0 (mask 0xff0000 → 16). */
function shiftOf(mask: number): number {
  if (mask === 0) return 0;
  let shift = 0;
  while (((mask >>> shift) & 1) === 0) shift++;
  return shift;
}

/**
 * Decode an XWD file (what `Xvfb -fbdir` writes) into RGB. Handles the ZPixmap
 * TrueColor layouts Xvfb produces: 32 or 24 bits per pixel, either byte order,
 * any channel masks. Throws on anything else, rather than filming garbage.
 */
export function decodeXwd(buf: Buffer): RgbFrame {
  if (buf.length < 100) throw new Error("XWD: file too short for a header");
  const u32 = (i: number) => buf.readUInt32BE(i * 4);
  const headerSize = u32(0);
  const version = u32(1);
  const format = u32(2);
  const width = u32(4);
  const height = u32(5);
  const byteOrder = u32(7); // 0 = LSBFirst, 1 = MSBFirst
  const bitsPerPixel = u32(11);
  const bytesPerLine = u32(12);
  const redMask = u32(14);
  const greenMask = u32(15);
  const blueMask = u32(16);
  const ncolors = u32(19);
  if (version !== 7) throw new Error(`XWD: unsupported version ${version}`);
  if (format !== 2) throw new Error(`XWD: only ZPixmap is supported (format ${format})`);
  if (bitsPerPixel !== 32 && bitsPerPixel !== 24) throw new Error(`XWD: unsupported ${bitsPerPixel} bits per pixel`);
  const dataStart = headerSize + ncolors * 12;
  if (buf.length < dataStart + bytesPerLine * height) throw new Error("XWD: file shorter than its image");
  const rs = shiftOf(redMask), gs = shiftOf(greenMask), bs = shiftOf(blueMask);
  const bpp = bitsPerPixel / 8;
  const rgb = Buffer.allocUnsafe(width * height * 3);
  let o = 0;
  for (let y = 0; y < height; y++) {
    let p = dataStart + y * bytesPerLine;
    for (let x = 0; x < width; x++, p += bpp) {
      let pixel: number;
      if (bpp === 4) pixel = byteOrder === 0 ? buf.readUInt32LE(p) : buf.readUInt32BE(p);
      else pixel = byteOrder === 0 ? buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) : (buf[p]! << 16) | (buf[p + 1]! << 8) | buf[p + 2]!;
      rgb[o++] = (pixel & redMask) >>> rs;
      rgb[o++] = (pixel & greenMask) >>> gs;
      rgb[o++] = (pixel & blueMask) >>> bs;
    }
  }
  return { width, height, rgb };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 as PNG uses it (zlib's `crc32` is Node 22+; the runner still runs on 18 in WSL). */
export function crc32(...parts: Buffer[]): number {
  let c = 0xffffffff;
  for (const part of parts) for (let i = 0; i < part.length; i++) c = CRC_TABLE[(c ^ part[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(head.subarray(4), data), 0);
  return Buffer.concat([head, data, crc]);
}

/** Encode RGB rows as a PNG (8-bit truecolour, no filter, zlib level 1: speed over size). */
export function encodePng(frame: RgbFrame): Buffer {
  const { width, height, rgb } = frame;
  const stride = width * 3;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** One written frame on the timeline. */
export interface FrameEntry {
  file: string;
  /** Milliseconds since the recording started. */
  t: number;
  /** Wall-clock epoch ms (the same clock as the runner's `--events` timestamps). */
  at: number;
}

/** What a finished recording left in its directory. */
export interface Recording {
  dir: string;
  fps: number;
  width: number;
  height: number;
  startedAt: number;
  stoppedAt: number;
  frames: FrameEntry[];
  /** Samples that read the same screen as the frame before (not written again). */
  repeats: number;
  /** Samples that failed to read or decode (a torn read, the file not there yet). */
  misses: number;
  /** `video.mp4` when `encode()` ran and ffmpeg succeeded. */
  video?: string;
}

export interface RecorderOptions {
  /** The XWD framebuffer file (`DisplaySession.framebufferFile`). */
  source: string;
  /** Where frames and the timeline go (created). */
  dir: string;
  /** Samples per second (default 4). */
  fps?: number;
  /** Test seams. */
  read?: (path: string) => Buffer;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

/**
 * The ffconcat list for a timeline: each frame shown for its real duration, the
 * last one for one sample interval (and listed twice, as the concat demuxer
 * needs for the final duration to count).
 */
export function ffconcatOf(frames: FrameEntry[], fps: number, stoppedT: number): string {
  if (frames.length === 0) return "ffconcat version 1.0\n";
  const lines = ["ffconcat version 1.0"];
  frames.forEach((f, i) => {
    const next = frames[i + 1]?.t ?? Math.max(stoppedT, f.t + 1000 / fps);
    lines.push(`file '${f.file}'`, `duration ${((next - f.t) / 1000).toFixed(3)}`);
  });
  lines.push(`file '${frames[frames.length - 1]!.file}'`);
  return lines.join("\n") + "\n";
}

/** ffmpeg's arguments to turn a recording's list into an H.264 MP4 a phone plays. */
export function ffmpegArgs(listFile: string, out: string, fps: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "concat", "-safe", "0", "-i", listFile,
    // Even dimensions for yuv420p; a constant frame rate the players like.
    "-vf", `fps=${Math.max(1, Math.round(fps))},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart",
    out,
  ];
}

export class FrameRecorder {
  private readonly fps: number;
  private readonly read: (path: string) => Buffer;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;
  private timer: unknown = null;
  private running = false;
  private startedAt = 0;
  private tick = 0;
  private lastHash = "";
  private width = 0;
  private height = 0;
  private repeats = 0;
  private misses = 0;
  private readonly frames: FrameEntry[] = [];

  constructor(private readonly opts: RecorderOptions) {
    this.fps = Math.min(30, Math.max(1, opts.fps ?? 4));
    this.read = opts.read ?? ((p) => readFileSync(p));
    this.now = opts.now ?? Date.now;
    this.schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.cancel = opts.cancel ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  start(): void {
    if (this.running) return;
    mkdirSync(this.opts.dir, { recursive: true });
    this.running = true;
    this.startedAt = this.now();
    this.sample();
  }

  /** Take one sample now (the timer calls this; exposed for tests). */
  sample(): void {
    if (!this.running) return;
    const at = this.now();
    try {
      const frame = decodeXwd(this.read(this.opts.source));
      const hash = createHash("sha1").update(frame.rgb).digest("hex");
      if (hash === this.lastHash) {
        this.repeats++;
      } else {
        this.lastHash = hash;
        this.width = frame.width;
        this.height = frame.height;
        const file = `frame-${String(this.frames.length + 1).padStart(5, "0")}.png`;
        writeFileSync(join(this.opts.dir, file), encodePng(frame));
        this.frames.push({ file, t: at - this.startedAt, at });
      }
    } catch {
      this.misses++;
    }
    // Aim each sample at its slot on a fixed grid, so slow encodes don't drift the clock.
    this.tick++;
    const due = this.startedAt + (this.tick * 1000) / this.fps;
    this.timer = this.schedule(() => this.sample(), Math.max(0, due - this.now()));
  }

  /** Stop sampling and write the timeline. */
  stop(): Recording {
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    const stoppedAt = this.now();
    this.running = false;
    const recording: Recording = {
      dir: this.opts.dir,
      fps: this.fps,
      width: this.width,
      height: this.height,
      startedAt: this.startedAt,
      stoppedAt,
      frames: [...this.frames],
      repeats: this.repeats,
      misses: this.misses,
    };
    writeFileSync(join(this.opts.dir, "frames.ffconcat"), ffconcatOf(recording.frames, this.fps, stoppedAt - this.startedAt));
    writeFileSync(join(this.opts.dir, "frames.json"), JSON.stringify(recording, null, 2));
    return recording;
  }
}

/**
 * Encode a stopped recording into `video.mp4` with `ffmpeg` (a path, or a name on
 * PATH). Best effort: a missing ffmpeg leaves the frames for the caller to encode,
 * and never fails the case. Resolves with the video path, or null.
 */
export async function encodeRecording(rec: Recording, ffmpeg: string): Promise<string | null> {
  if (rec.frames.length === 0) return null;
  const { spawn } = await import("node:child_process");
  const out = join(rec.dir, "video.mp4");
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, ffmpegArgs("frames.ffconcat", "video.mp4", rec.fps), { cwd: rec.dir, stdio: "ignore" });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => {
      if (code !== 0) return resolve(null);
      rec.video = out;
      writeFileSync(join(rec.dir, "frames.json"), JSON.stringify(rec, null, 2));
      resolve(out);
    });
  });
}
