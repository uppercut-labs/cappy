import { type Result, type RunResult, cappyError, err, ok, runProcess } from "@uppercut-labs/cappy-internal-core";
import { type FfprobeReport, type FfprobeStream, parseFfprobeReport } from "./ffprobe.js";

export type MediaInfo = {
  readonly formatName: string;
  /** Container duration; absent for still images. */
  readonly durationMs?: number;
  readonly width?: number;
  readonly height?: number;
  readonly videoCodec?: string;
  readonly audioCodec?: string;
  /** Frames per second of the video stream, when ffprobe reports one. */
  readonly frameRate?: number;
};

/** Parse ffprobe's `30000/1001`-style rate; `0/0` and malformed rates are unknown. */
function frameRateOf(rate: string | undefined): number | undefined {
  const [numerator, denominator]: readonly (number | undefined)[] = (rate ?? "").split("/").map(Number);
  const value: number | undefined = denominator === undefined ? numerator : (numerator ?? Number.NaN) / denominator;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Inspect a media file with ffprobe. Fails unless ffprobe exits cleanly and
 * reports at least one video stream.
 */
export async function probeMedia(ffprobe: string, file: string, options: { timeoutMs: number }): Promise<Result<MediaInfo>> {
  const run: RunResult = await runProcess(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], {
    timeoutMs: options.timeoutMs,
  });
  const fail = (reason: string): Result<never> =>
    err(
      cappyError("MEDIA_PROBE_FAILED", `ffprobe could not validate ${file}: ${reason}`, "media.probe", {
        details: { file, exitCode: run.exitCode, timedOut: run.timedOut, stderr: run.stderr.slice(-500) },
      }),
    );
  if (run.exitCode !== 0) {
    return fail(run.timedOut ? "timed out" : `exit code ${String(run.exitCode)}`);
  }
  const parsed: FfprobeReport | undefined = parseFfprobeReport(run.stdout);
  if (parsed === undefined) {
    return fail("unparseable output");
  }
  const video: FfprobeStream | undefined = parsed.streams?.find((stream: FfprobeStream): boolean => stream.codec_type === "video");
  if (video === undefined) {
    return fail("no video stream");
  }
  const audio: FfprobeStream | undefined = parsed.streams?.find((stream: FfprobeStream): boolean => stream.codec_type === "audio");
  const seconds: number = Number(parsed.format?.duration);
  const frameRate: number | undefined = frameRateOf(video.avg_frame_rate) ?? frameRateOf(video.r_frame_rate);
  return ok({
    formatName: parsed.format?.format_name ?? "unknown",
    ...(Number.isFinite(seconds) && seconds > 0 ? { durationMs: Math.round(seconds * 1000) } : {}),
    ...(video.width === undefined ? {} : { width: video.width }),
    ...(video.height === undefined ? {} : { height: video.height }),
    ...(video.codec_name === undefined ? {} : { videoCodec: video.codec_name }),
    ...(audio?.codec_name === undefined ? {} : { audioCodec: audio.codec_name }),
    ...(frameRate === undefined ? {} : { frameRate }),
  });
}
