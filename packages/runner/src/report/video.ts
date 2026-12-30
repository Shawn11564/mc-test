/**
 * `--video [fps]` → how cases are filmed (commandcenter spec/53). A bare flag is
 * 4 fps; the encoder is `MC_TEST_FFMPEG`, else `ffmpeg` when it is on PATH, else
 * none (frames + `frames.ffconcat` only, for the caller to encode). Pure but for
 * the PATH probe, which is injected.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface VideoOption {
  fps: number;
  ffmpeg?: string;
}

export function videoOptionOf(
  flag: string | undefined,
  env: Record<string, string | undefined>,
  onPath: (exe: string) => boolean,
): VideoOption | undefined {
  if (flag === undefined || flag === "false" || flag === "off") return undefined;
  const fps = flag === "true" ? 4 : Number(flag);
  if (!Number.isFinite(fps) || fps < 1 || fps > 30) throw new Error(`--video takes a frame rate from 1 to 30 (got ${flag})`);
  const ffmpeg = env["MC_TEST_FFMPEG"] || (onPath("ffmpeg") ? "ffmpeg" : undefined);
  return { fps, ...(ffmpeg ? { ffmpeg } : {}) };
}

/** Is `exe` on PATH? */
export function onPath(exe: string): boolean {
  const dirs = (process.env["PATH"] ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const names = process.platform === "win32" ? [`${exe}.exe`, `${exe}.cmd`, exe] : [exe];
  return dirs.some((d) => names.some((n) => existsSync(join(d, n))));
}
