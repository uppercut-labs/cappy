import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DerivativeSpec, Result } from "@uppercut-labs/cappy-internal-core";
import { type EncodedVideo, type MediaInfo, expandDerivative, probeEncodedVideo, probeMedia } from "@uppercut-labs/cappy-internal-media";

let dir: string;

beforeEach(async (): Promise<void> => {
  dir = await mkdtemp(path.join(tmpdir(), "cappy-media-"));
});

afterEach(async (): Promise<void> => {
  await rm(dir, { recursive: true, force: true });
});

/** A stand-in ffprobe that prints exactly `report`, whatever it is asked about. */
async function fakeFfprobe(report: string): Promise<string> {
  const script: string = path.join(dir, "ffprobe.cjs");
  await writeFile(script, `process.stdout.write(${JSON.stringify(report)});`);
  if (process.platform === "win32") {
    const launcher: string = path.join(dir, "ffprobe.cmd");
    await writeFile(launcher, `@"${process.execPath}" "${script}" %*\r\n`);
    return launcher;
  }
  const launcher: string = path.join(dir, "ffprobe");
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(launcher, 0o755);
  return launcher;
}

describe("ffprobe reports", () => {
  it("fails a report that is not an object instead of crashing", async (): Promise<void> => {
    const ffprobe: string = await fakeFfprobe("null");
    const probed: Result<MediaInfo> = await probeMedia(ffprobe, "master.mkv", { timeoutMs: 20_000 });
    expect(probed.kind === "failed" && probed.error.code).toBe("MEDIA_PROBE_FAILED");
    const encoded: Result<EncodedVideo> = await probeEncodedVideo(ffprobe, "master.mp4", 20_000);
    expect(encoded.kind === "failed" && encoded.error.code).toBe("MEDIA_PROBE_FAILED");
  });

  it("reads past an entry that is not a stream", async (): Promise<void> => {
    const ffprobe: string = await fakeFfprobe(JSON.stringify({ streams: [null, { codec_type: "video", width: 2, height: 4 }] }));
    const probed: Result<MediaInfo> = await probeMedia(ffprobe, "master.mkv", { timeoutMs: 20_000 });
    expect(probed).toEqual({ kind: "succeeded", value: { formatName: "unknown", width: 2, height: 4 } });
  });
});

describe("unresolved event anchors", () => {
  it("reports the anchor with its defaults first and the preset's keys in the order written", (): void => {
    const derivative: DerivativeSpec = {
      kind: "still",
      role: "coin",
      required: true,
      options: { at: { where: { wall: "none" }, occurrence: "every", event: "BOUNCE" } },
    };
    const expanded = expandDerivative(derivative, { timeline: [] });
    expect(expanded.kind === "failed" && JSON.stringify(expanded.error.details?.["at"])).toBe(
      '{"offset":0,"occurrence":"every","where":{"wall":"none"},"event":"BOUNCE"}',
    );
  });
});
