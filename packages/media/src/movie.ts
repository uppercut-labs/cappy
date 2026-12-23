import type { Stats } from "node:fs";
import { type FileHandle, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  type CappyError,
  type ErrorCode,
  type Result,
  type RunResult,
  cappyError,
  err,
  ok,
  runProcess,
} from "@uppercut-labs/cappy-internal-core";
import { type FfprobeReport, type FfprobeStream, parseFfprobeReport } from "./ffprobe.js";

/*
 * The movie recorder's media work (SPEC 12.1): a game renders every frame
 * offline into a numbered PNG sequence, and Cappy checks the frames of one
 * operation, hashes them, and encodes them into the master.
 */

/** The movie file name Cappy hands the game; frame n is `frame<n as 8 digits>.png` beside it. */
export const MOVIE_FILE_NAME = "frame.png" as const;
/** The audio a game may write beside its frames, sample-aligned with frame 0. */
export const MOVIE_AUDIO_NAME = "frame.wav" as const;

/** The file name of movie frame `index`. */
export function movieFrameName(index: number): string {
  return `frame${String(index).padStart(8, "0")}.png`;
}

/** An FFmpeg image-sequence input pattern for the frames in `directory`. `%` in the directory is escaped. */
function framePattern(directory: string): string {
  return path.join(directory.replaceAll("%", "%%"), "frame%08d.png");
}

/** A run of the game's movie frames: [start, start + count). */
export type FrameRange = {
  readonly directory: string;
  readonly start: number;
  readonly count: number;
};

const OPERATION = "media.movie" as const;
const PNG_SIGNATURE: Buffer<ArrayBuffer> = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function movieError(code: ErrorCode, message: string, details: Record<string, unknown> = {}): CappyError {
  return cappyError(code, message, OPERATION, { details, retryable: false });
}

/** Width and height from a PNG's IHDR chunk, or undefined when the file is not a PNG. */
async function pngSize(file: string): Promise<{ width: number; height: number } | undefined> {
  const handle: FileHandle = await open(file, "r");
  try {
    const header: Buffer<ArrayBuffer> = Buffer.alloc(24);
    const { bytesRead }: { bytesRead: number } = await handle.read(header, 0, 24, 0);
    if (bytesRead < 24 || !header.subarray(0, 8).equals(PNG_SIGNATURE) || header.toString("latin1", 12, 16) !== "IHDR") {
      return undefined;
    }
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

/**
 * Check that every frame in the range exists and is a PNG of one size, with
 * even dimensions so it can be encoded as 4:2:0 video.
 */
export async function inspectFrames(range: FrameRange): Promise<Result<{ width: number; height: number }>> {
  if (range.count <= 0) {
    return err(movieError("MOVIE_FRAMES_INVALID", "the operation covers no movie frames", { start: range.start, count: range.count }));
  }
  let size: { width: number; height: number } | undefined;
  for (let index: number = range.start; index < range.start + range.count; index += 1) {
    const file: string = path.join(range.directory, movieFrameName(index));
    let frame: { width: number; height: number } | undefined;
    try {
      frame = await pngSize(file);
    } catch {
      return err(
        movieError(
          "MOVIE_FRAMES_MISSING",
          `movie frame ${index} is missing; the operation needs frames ${range.start} to ${range.start + range.count - 1}`,
          {
            missing: movieFrameName(index),
            start: range.start,
            count: range.count,
          },
        ),
      );
    }
    if (frame === undefined) {
      return err(movieError("MOVIE_FRAMES_INVALID", `movie frame ${index} is not a PNG image`, { frame: movieFrameName(index) }));
    }
    if (size === undefined) {
      size = frame;
    } else if (frame.width !== size.width || frame.height !== size.height) {
      return err(
        movieError(
          "MOVIE_FRAMES_INVALID",
          `movie frame ${index} is ${frame.width}x${frame.height}; earlier frames are ${size.width}x${size.height}`,
          {
            frame: movieFrameName(index),
          },
        ),
      );
    }
  }
  if (size === undefined || size.width % 2 !== 0 || size.height % 2 !== 0) {
    return err(
      movieError(
        "MOVIE_FRAMES_INVALID",
        `movie frames are ${size?.width ?? 0}x${size?.height ?? 0}; the master needs an even width and height`,
        {
          width: size?.width,
          height: size?.height,
        },
      ),
    );
  }
  return ok(size);
}

/** How much of a frame's width and height the blank check looks at, around the middle: a thin border is no picture. */
const BLANK_AREA = 0.96 as const;
/** How many of the lightest and of the darkest pixels the blank check leaves out: a speck is no picture either. */
const STRAY_PIXELS = 16 as const;
/**
 * A frame is blank when the lightest and darkest of its other pixels, in grey, differ by less than this (0-255). An
 * average, or a smaller copy of the frame, would miss a character that is small in a flat picture.
 */
export const BLANK_SPREAD = 4 as const;
/** How many frames, spread evenly from first to last, the blank check samples. */
export const BLANK_SAMPLES = 5 as const;

/** Lightest minus darkest grey of a frame, without its edge and stray pixels, read through a scratch file. */
async function frameSpread(ffmpeg: string, file: string, scratchFile: string, timeoutMs: number): Promise<Result<number>> {
  const run: RunResult = await runProcess(
    ffmpeg,
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      file,
      "-vf",
      `crop=iw*${BLANK_AREA}:ih*${BLANK_AREA},format=gray`,
      "-f",
      "rawvideo",
      scratchFile,
    ],
    { timeoutMs },
  );
  try {
    const pixels: NonSharedBuffer | undefined =
      run.exitCode === 0 ? await readFile(scratchFile).catch((): undefined => undefined) : undefined;
    if (pixels === undefined || pixels.length === 0) {
      return err(
        movieError("MOVIE_ENCODE_FAILED", `FFmpeg could not read ${path.basename(file)}`, {
          stderr: run.stderr.slice(-500),
          timedOut: run.timedOut,
        }),
      );
    }
    pixels.sort();
    return ok((pixels.at(-1 - STRAY_PIXELS) ?? 0) - (pixels.at(STRAY_PIXELS) ?? 0));
  } finally {
    await unlink(scratchFile).catch((): undefined => undefined);
  }
}

/** Evenly spread frame indices across a range, first and last included. */
export function sampleFrames(start: number, count: number, samples: number = BLANK_SAMPLES): number[] {
  if (count <= 1) {
    return [start];
  }
  const picks: number[] = Array.from(
    { length: Math.min(samples, count) },
    (_: unknown, index: number): number => start + Math.round((index * (count - 1)) / (Math.min(samples, count) - 1)),
  );
  return [...new Set(picks)];
}

/**
 * Fail when every sampled frame is blank (a renderer that drew nothing), and
 * report a blank first or last frame, which is normal for fades but worth a
 * warning.
 */
export async function checkFramesNotBlank(ffmpeg: string, range: FrameRange, timeoutMs: number): Promise<Result<{ blank: number[] }>> {
  const blank: number[] = [];
  const sampled: number[] = sampleFrames(range.start, range.count);
  for (const index of sampled) {
    const spread: Result<number> = await frameSpread(
      ffmpeg,
      path.join(range.directory, movieFrameName(index)),
      path.join(range.directory, `.blank-${index}.gray`),
      timeoutMs,
    );
    if (spread.kind === "failed") {
      return spread;
    }
    if (spread.value < BLANK_SPREAD) {
      blank.push(index);
    }
  }
  if (blank.length === sampled.length) {
    return err(
      movieError("MOVIE_FRAMES_BLANK", `every sampled movie frame (${sampled.join(", ")}) is blank; the game may not have rendered`, {
        sampled,
      }),
    );
  }
  return ok({ blank });
}

/** An encoded video whose first `count` frames are hashed. */
export type VideoFrames = {
  readonly video: string;
  readonly count: number;
};

/**
 * SHA-256 of each frame's decoded pixels (8-bit RGBA), in order, from
 * FFmpeg's framehash muxer. Independent of PNG compression, so a lossless
 * copy of the frames hashes the same. The hashes go to `scratchFile`.
 */
export async function hashFrames(
  ffmpeg: string,
  range: FrameRange | VideoFrames,
  scratchFile: string,
  timeoutMs: number,
): Promise<Result<string[]>> {
  const input: string[] =
    "video" in range ? ["-i", range.video] : ["-start_number", String(range.start), "-i", framePattern(range.directory)];
  const run: RunResult = await runProcess(
    ffmpeg,
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-n",
      ...input,
      "-frames:v",
      String(range.count),
      "-map",
      "0:v",
      "-pix_fmt",
      "rgba",
      "-f",
      "framehash",
      "-hash",
      "sha256",
      scratchFile,
    ],
    { timeoutMs },
  );
  try {
    if (run.exitCode !== 0) {
      return err(
        movieError("MOVIE_ENCODE_FAILED", run.timedOut ? "FFmpeg timed out hashing the frames" : "FFmpeg could not hash the frames", {
          stderr: run.stderr.slice(-800),
        }),
      );
    }
    const text: string = await readFile(scratchFile, "utf8").catch((): string => "");
    const hashes: string[] = text
      .split(/\r?\n/)
      .filter((line: string): boolean => line.trim() !== "" && !line.startsWith("#"))
      .map((line: string): string => (line.split(",").at(-1) ?? "").trim().toLowerCase());
    if (hashes.length !== range.count || hashes.some((hash: string): boolean => !/^[a-f0-9]{64}$/.test(hash))) {
      return err(
        movieError("MOVIE_ENCODE_FAILED", `FFmpeg hashed ${hashes.length} frame(s); expected ${range.count}`, {
          hashed: hashes.length,
          expected: range.count,
        }),
      );
    }
    return ok(hashes);
  } finally {
    await unlink(scratchFile).catch((): undefined => undefined);
  }
}

/** The audio of a range of frames: the game's WAV, cut to the frames' samples. */
export type MovieAudio = {
  readonly file: string;
  readonly sampleRate: number;
};

/** The game's audio, when it wrote a readable WAV beside its frames. */
export async function findMovieAudio(ffprobe: string, directory: string, timeoutMs: number): Promise<Result<MovieAudio | undefined>> {
  const file: string = path.join(directory, MOVIE_AUDIO_NAME);
  const stats: Stats | undefined = await stat(file).catch((): undefined => undefined);
  if (stats === undefined || !stats.isFile()) {
    return ok(undefined);
  }
  const run: RunResult = await runProcess(
    ffprobe,
    ["-v", "error", "-print_format", "json", "-show_streams", "-select_streams", "a:0", file],
    { timeoutMs },
  );
  const sampleRate: number = Number(parseFfprobeReport(run.stdout)?.streams?.[0]?.sample_rate);
  if (run.exitCode !== 0 || !Number.isInteger(sampleRate) || sampleRate <= 0) {
    return err(movieError("MOVIE_ENCODE_FAILED", `the game's audio ${MOVIE_AUDIO_NAME} is unreadable`, { stderr: run.stderr.slice(-500) }));
  }
  return ok({ file, sampleRate });
}

// scale converts to bt709 YUV, and setparams tags the frames bt709, so the PNGs' sRGB transfer is not carried into the stream.
const BT709_FILTER: string =
  "scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
const BT709_TAGS: string[] = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];

export type MasterEncoding = {
  readonly fps: number;
  readonly crf: number;
  readonly preset: string;
  readonly audio?: MovieAudio;
};

/**
 * FFmpeg arguments that encode a range of frames as the master: H.264 high
 * profile, 4:2:0, bt709-tagged, at a constant `fps`, with the frames' audio
 * samples (frame n starts at sample n * rate / fps) as AAC.
 */
export function masterArguments(range: FrameRange, encoding: MasterEncoding, output: string): string[] {
  const audio: MovieAudio | undefined = encoding.audio;
  const samples = (frame: number): number => Math.round((frame * (audio?.sampleRate ?? 0)) / encoding.fps);
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-n",
    "-framerate",
    String(encoding.fps),
    "-start_number",
    String(range.start),
    "-i",
    framePattern(range.directory),
    ...(audio === undefined ? [] : ["-i", audio.file]),
    "-map",
    "0:v",
    ...(audio === undefined ? [] : ["-map", "1:a"]),
    // A trim filter, not -frames:v, ends the video: -frames:v would also cut the audio short while it is still interleaving.
    "-vf",
    `trim=end_frame=${range.count},${BT709_FILTER}`,
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-preset",
    encoding.preset,
    "-crf",
    String(encoding.crf),
    "-pix_fmt",
    "yuv420p",
    ...BT709_TAGS,
    "-r",
    String(encoding.fps),
    "-fps_mode",
    "cfr",
    ...(audio === undefined
      ? ["-an"]
      : [
          "-af",
          `atrim=start_sample=${samples(range.start)}:end_sample=${samples(range.start + range.count)},asetpts=PTS-STARTPTS`,
          "-c:a",
          "aac",
          "-b:a",
          "192k",
        ]),
    "-movflags",
    "+faststart",
    "-fflags",
    "+bitexact",
    output,
  ];
}

/** FFmpeg arguments that keep a range of frames losslessly, as FFV1 in Matroska. */
export function losslessArguments(range: FrameRange, fps: number, output: string): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-n",
    "-framerate",
    String(fps),
    "-start_number",
    String(range.start),
    "-i",
    framePattern(range.directory),
    "-frames:v",
    String(range.count),
    "-map",
    "0:v",
    "-fflags",
    "+bitexact",
    "-c:v",
    "ffv1",
    "-level",
    "3",
    "-g",
    "1",
    "-r",
    String(fps),
    "-an",
    output,
  ];
}

/** Run an FFmpeg encode of the movie frames and require a non-empty output. */
export async function encodeFrames(ffmpeg: string, args: readonly string[], output: string, timeoutMs: number): Promise<Result<void>> {
  const run: RunResult = await runProcess(ffmpeg, args, { timeoutMs });
  if (run.exitCode !== 0) {
    await unlink(output).catch((): undefined => undefined);
    return err(
      movieError(
        "MOVIE_ENCODE_FAILED",
        run.timedOut
          ? `FFmpeg timed out after ${timeoutMs} ms encoding the frames (raise timeouts.processMs)`
          : `FFmpeg exited with ${String(run.exitCode)} encoding the frames`,
        {
          stderr: run.stderr.slice(-800),
          timedOut: run.timedOut,
        },
      ),
    );
  }
  const produced: Stats | undefined = await stat(output).catch((): undefined => undefined);
  if (produced === undefined || produced.size === 0) {
    await unlink(output).catch((): undefined => undefined);
    return err(movieError("MOVIE_ENCODE_FAILED", "FFmpeg produced no output for the frames"));
  }
  return ok(undefined);
}

/** What ffprobe reads back from an encoded master, decoding every frame to count them. */
export type EncodedVideo = {
  readonly frames: number;
  readonly width: number;
  readonly height: number;
  readonly codec: string;
  readonly pixelFormat: string;
  readonly frameRate: string;
  readonly color: { readonly space?: string; readonly primaries?: string; readonly transfer?: string };
  readonly durationMs?: number;
  readonly formatName: string;
  readonly audioCodec?: string;
};

/** Probe an encoded master, counting its decodable frames. */
export async function probeEncodedVideo(ffprobe: string, file: string, timeoutMs: number): Promise<Result<EncodedVideo>> {
  const run: RunResult = await runProcess(
    ffprobe,
    ["-v", "error", "-count_frames", "-print_format", "json", "-show_format", "-show_streams", file],
    { timeoutMs },
  );
  const parsed: FfprobeReport = parseFfprobeReport(run.stdout) ?? {};
  const video: FfprobeStream | undefined = parsed.streams?.find((stream: FfprobeStream): boolean => stream.codec_type === "video");
  if (run.exitCode !== 0 || video === undefined) {
    return err(
      cappyError("MEDIA_PROBE_FAILED", `ffprobe could not validate ${file}`, OPERATION, {
        details: { file, exitCode: run.exitCode, timedOut: run.timedOut, stderr: run.stderr.slice(-500) },
      }),
    );
  }
  const seconds: number = Number(parsed.format?.duration);
  const audio: FfprobeStream | undefined = parsed.streams?.find((stream: FfprobeStream): boolean => stream.codec_type === "audio");
  return ok({
    frames: Number(video.nb_read_frames ?? Number.NaN),
    width: video.width ?? 0,
    height: video.height ?? 0,
    codec: video.codec_name ?? "unknown",
    pixelFormat: video.pix_fmt ?? "unknown",
    frameRate: video.r_frame_rate ?? "unknown",
    color: {
      ...(video.color_space === undefined ? {} : { space: video.color_space }),
      ...(video.color_primaries === undefined ? {} : { primaries: video.color_primaries }),
      ...(video.color_transfer === undefined ? {} : { transfer: video.color_transfer }),
    },
    ...(Number.isFinite(seconds) && seconds > 0 ? { durationMs: Math.round(seconds * 1000) } : {}),
    formatName: parsed.format?.format_name ?? "unknown",
    ...(audio?.codec_name === undefined ? {} : { audioCodec: audio.codec_name }),
  });
}
