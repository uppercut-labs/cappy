import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunResult, resolveExecutable, runProcess } from "@uppercut-labs/cappy-internal-core";
import { checkFramesNotBlank } from "@uppercut-labs/cappy-internal-media";

const ffmpeg = process.env["CAPPY_REAL_TOOLS"] === "1" ? await resolveExecutable("ffmpeg", { cwd: process.cwd() }) : undefined;

describe.runIf(ffmpeg !== undefined)("looking for blank frames with real FFmpeg", { timeout: 120_000 }, () => {
  const tool: string = ffmpeg ?? "ffmpeg";
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "cappy-blank-check-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  /** Check five 640x360 frames of one colour, with a filter drawing on them. */
  async function check(colour: string, filter: string) {
    const drawn: RunResult = await runProcess(tool, [
      ...["-v", "error", "-f", "lavfi", "-i", `color=c=${colour}:s=640x360:r=5:d=1,format=rgb24,${filter}`],
      ...["-start_number", "0", path.join(directory, "frame%08d.png")],
    ]);
    expect(drawn.exitCode, drawn.stderr).toBe(0);
    return checkFramesNotBlank(tool, { directory, start: 0, count: 5 }, 60_000);
  }

  it("sees a character that is small in a flat picture", async () => {
    // The size of a fighter in Melee's zoomed-out camera, on the flat green of a key.
    expect(await check("0x00FF00", "drawbox=x=300:y=170:w=10:h=16:c=0x805030:t=fill")).toEqual({ kind: "succeeded", value: { blank: [] } });
  });

  it.each(["black", "white", "0x00FF00"])("fails frames that are all %s", async (colour: string) => {
    expect(await check(colour, "null")).toMatchObject({ kind: "failed", error: { code: "MOVIE_FRAMES_BLANK" } });
  });

  it("names a flat first frame", async () => {
    const result = await check("black", "drawbox=x=300:y=170:w=10:h=16:c=white:t=fill:enable='gt(n,0)'");
    expect(result).toEqual({ kind: "succeeded", value: { blank: [0] } });
  });
});
