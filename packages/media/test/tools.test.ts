import { describe, expect, it } from "vitest";
import { isFfmpegTooOld } from "@uppercut-labs/cappy-internal-media";

describe("the oldest supported FFmpeg", () => {
  it.each([
    ["4.4.1", true],
    ["n4.4", true],
    ["5.0.3", true],
    ["5.1", false],
    ["6.0-essentials_build-www.gyan.dev", false],
    ["n7.1", false],
    ["10.0", false],
    ["N-118000-g1a2b3c4d5e", false],
    ["git-2024-01-01-abcdef", false],
  ])("reads %s as too old: %s", (version: string, expected: boolean): void => {
    expect(isFfmpegTooOld(version)).toBe(expected);
  });
});
