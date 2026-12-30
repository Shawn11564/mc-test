/** `--video [fps]` (commandcenter spec/53): what the flag means, and where the encoder comes from. */
import { describe, it, expect } from "vitest";
import { videoOptionOf } from "../src/report/video.js";

describe("videoOptionOf", () => {
  const none = () => false;
  const found = () => true;

  it("is off unless asked for", () => {
    expect(videoOptionOf(undefined, {}, found)).toBeUndefined();
    expect(videoOptionOf("off", {}, found)).toBeUndefined();
  });

  it("a bare --video is 4 fps; a number sets the rate", () => {
    expect(videoOptionOf("true", {}, none)).toEqual({ fps: 4 });
    expect(videoOptionOf("8", {}, none)).toEqual({ fps: 8 });
  });

  it("encodes with MC_TEST_FFMPEG, else ffmpeg on PATH, else leaves frames", () => {
    expect(videoOptionOf("4", { MC_TEST_FFMPEG: "/opt/ff/ffmpeg" }, found)).toEqual({ fps: 4, ffmpeg: "/opt/ff/ffmpeg" });
    expect(videoOptionOf("4", {}, found)).toEqual({ fps: 4, ffmpeg: "ffmpeg" });
    expect(videoOptionOf("4", {}, none)).toEqual({ fps: 4 });
  });

  it("refuses a rate it can't film at", () => {
    expect(() => videoOptionOf("0", {}, none)).toThrow(/1 to 30/);
    expect(() => videoOptionOf("walk.mctest.yml", {}, none)).toThrow(/1 to 30/);
  });
});
