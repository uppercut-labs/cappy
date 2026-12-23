import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import {
  type Artifact,
  type CappyConfig,
  type CappyError,
  type MovieLaunch,
  type MovieRecorderConfig,
  type MovieRecording,
  type Result,
  type TimelineEvent,
  cappyError,
  err,
  gameArguments,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import {
  type EncodedVideo,
  type FrameRange,
  MOVIE_FILE_NAME,
  type MovieAudio,
  type ToolInfo,
  checkFramesNotBlank,
  encodeFrames,
  findMovieAudio,
  hashFrames,
  inspectFrames,
  losslessArguments,
  masterArguments,
  probeEncodedVideo,
} from "@uppercut-labs/cappy-internal-media";
import type { ManagedFile, ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import type { VerificationCheck } from "./manifest.js";
import { roundMs } from "./timeline-clock.js";

/*
 * The movie recorder (SPEC 12.1, ADR-029): the game renders every frame
 * offline into a scratch directory inside the capture, the adapter reports
 * the operation's first and end frames, and Cappy turns exactly those frames
 * into a verified, hashed master.
 */

/** Scratch directory, inside the capture, that the game writes its frames to. */
export const MOVIE_SCRATCH = ".movie" as const;

/** How long a game launched for the movie recorder may take to quit, so its audio is finalized. */
export const MOVIE_EXIT_GRACE_MS = 30_000 as const;

/** A path in the managed workspace, and where it is on this computer. */
type ManagedTarget = {
  readonly path: string;
  readonly hostPath: string;
};

export type MovieCapture = {
  readonly config: MovieRecorderConfig;
  /** Host path of the scratch directory. */
  readonly hostDir: string;
  readonly launch: MovieLaunch;
};

function launchFor(config: MovieRecorderConfig, hostDir: string): MovieLaunch {
  return { movieFile: path.join(hostDir, MOVIE_FILE_NAME), movieDir: hostDir, fps: config.fps, launchArgs: config.launchArgs };
}

/** Check, before anything launches, that the game's arguments tell it where to write frames. */
export function checkMovieLaunch(game: CappyConfig["game"], config: MovieRecorderConfig): Result<void> {
  const checked: Result<string[]> = gameArguments(game, launchFor(config, path.resolve("movie")));
  return checked.kind === "succeeded" ? ok(undefined) : checked;
}

/** Create the capture's scratch directory and the launch that writes frames into it. */
export async function prepareMovieCapture(
  workspace: ManagedWorkspace,
  directory: string,
  config: MovieRecorderConfig,
): Promise<Result<MovieCapture>> {
  const created: Result<string> = await workspace.ensureDirectory(`${directory}/${MOVIE_SCRATCH}`);
  if (created.kind === "failed") {
    return created;
  }
  return ok({ config, hostDir: created.value, launch: launchFor(config, created.value) });
}

/**
 * Remove the scratch frames. Cappy created the directory for this job alone
 * and the game wrote into it at Cappy's direction; nothing in it is managed or
 * kept.
 */
export async function discardMovieFrames(workspace: ManagedWorkspace, directory: string): Promise<void> {
  await discardScratch(workspace, `${directory}/${MOVIE_SCRATCH}`);
}

/** Remove a scratch directory that Cappy created for one job. A directory reached through a link is left alone. */
export async function discardScratch(workspace: ManagedWorkspace, relative: string): Promise<void> {
  if ((await workspace.linkedDirectoryReason(relative)) !== undefined) {
    return;
  }
  const resolved: Result<ManagedTarget> = workspace.resolve(relative);
  if (resolved.kind === "succeeded") {
    await rm(resolved.value.hostPath, { recursive: true, force: true }).catch((): undefined => undefined);
  }
}

/** The frames an operation covered: [start, end), from the adapter's `started` and `completed`. */
export type OperationFrames = {
  readonly start: number;
  readonly end: number;
};

/** The frame report a movie capture needs from the adapter, or why it is unusable. */
export function operationFrames(started: number | undefined, completed: number | undefined, command: string): Result<OperationFrames> {
  if (started === undefined || completed === undefined) {
    return err(
      cappyError(
        "MOVIE_FRAMES_UNREPORTED",
        `the adapter did not report the operation's ${started === undefined ? "start" : "end"} frame`,
        command,
        {
          details: { started, completed, hint: "a frame_exact adapter sends frame in started and completed" },
          retryable: false,
        },
      ),
    );
  }
  if (completed <= started) {
    return err(
      cappyError("MOVIE_FRAMES_INVALID", `the operation covers no frames (start ${started}, end ${completed})`, command, {
        details: { started, completed },
        retryable: false,
      }),
    );
  }
  return ok({ start: started, end: completed });
}

export type MovieTimeline = {
  readonly timeline: TimelineEvent[];
  readonly endMs: number;
  readonly warnings: readonly string[];
};

/**
 * Put an operation's events on the master's frame clock: adapter times are
 * already milliseconds since the operation's first frame, which is the
 * master's first frame, and adapter frames become master frames. Returns a
 * warning when an event's time and frame disagree by a frame or more, which
 * means the game's clock does not follow the rendered frames.
 */
export function movieTimeline(
  events: readonly TimelineEvent[],
  frames: OperationFrames,
  fps: number,
  label: string,
  correlationId: string,
  newEventId: () => string,
): MovieTimeline {
  const count: number = frames.end - frames.start;
  const frameMs: number = 1000 / fps;
  const endMs: number = roundMs((count * 1000) / fps);
  const lifecycle = (type: string, t: number, frame?: number): TimelineEvent => ({
    id: newEventId(),
    source: "cappy",
    seq: 0,
    t,
    type,
    ...(frame === undefined ? {} : { frame }),
    correlationId,
  });
  const drifting: string[] = [];
  const adapter: readonly TimelineEvent[] = events.map((event: TimelineEvent): TimelineEvent => {
    if (event.frame === undefined) {
      return event;
    }
    const frame: number = event.frame - frames.start;
    if (Math.abs(event.t - frame * frameMs) >= frameMs) {
      drifting.push(`${event.type} at ${event.t} ms is on frame ${frame} (${roundMs(frame * frameMs)} ms)`);
    }
    return { ...event, frame };
  });
  const timeline: TimelineEvent[] = [
    lifecycle("RECORDING_STARTED", 0, 0),
    lifecycle(`${label}_STARTED`, 0, 0),
    ...adapter,
    lifecycle(`${label}_COMPLETED`, endMs),
    lifecycle("RECORDING_STOPPED", endMs),
  ].map((event: TimelineEvent, seq: number): TimelineEvent => ({ ...event, seq }));
  const warnings: string[] =
    drifting.length === 0
      ? []
      : [
          `${drifting.length} game event time(s) disagree with their rendered frame by a frame or more, so the game's clock may not follow the movie frames: ${drifting.slice(0, 5).join("; ")}`,
        ];
  return { timeline, endMs, warnings };
}

export type MovieMaster = {
  /** The master, then `sequence` when the preset keeps a lossless copy. */
  readonly artifacts: readonly Artifact[];
  readonly movie: MovieRecording;
  readonly checks: readonly VerificationCheck[];
  readonly warnings: readonly string[];
  readonly durationMs: number;
};

type FrameSize = {
  readonly width: number;
  readonly height: number;
};

/** The sampled frames that hold a flat picture. */
type BlankFrames = { readonly blank: readonly number[] };

type Tools = {
  readonly ffmpeg: ToolInfo;
  readonly ffprobe: ToolInfo;
};

function encodeFailure(message: string, details: Record<string, unknown>): CappyError {
  return cappyError("MOVIE_ENCODE_FAILED", message, "media.movie", { details, retryable: false });
}

/** Check an encoded master against the frames it was made from. */
function verifyMaster(video: EncodedVideo, range: FrameRange, size: FrameSize, fps: number): string[] {
  const problems: string[] = [];
  if (video.frames !== range.count) {
    problems.push(`${String(video.frames)} frames, expected ${range.count}`);
  }
  if (video.width !== size.width || video.height !== size.height) {
    problems.push(`${video.width}x${video.height}, expected ${size.width}x${size.height}`);
  }
  if (video.codec !== "h264" || video.pixelFormat !== "yuv420p") {
    problems.push(`${video.codec} ${video.pixelFormat}, expected h264 yuv420p`);
  }
  if (video.frameRate !== `${fps}/1`) {
    problems.push(`frame rate ${video.frameRate}, expected ${fps}/1`);
  }
  if (video.color.space !== "bt709" || video.color.primaries !== "bt709" || video.color.transfer !== "bt709") {
    problems.push(`color ${video.color.space ?? "?"}/${video.color.primaries ?? "?"}/${video.color.transfer ?? "?"}, expected bt709`);
  }
  return problems;
}

/**
 * Turn the operation's frames into the master: check they exist, share one
 * even size, and are not all blank; hash each frame's pixels; encode the
 * master (H.264, bt709, constant frame rate, the game's trimmed audio);
 * verify the encode frame for frame; and publish it, plus a lossless
 * `sequence.mkv` whose decoded frames must hash identically.
 */
export async function produceMovieMaster(
  capture: MovieCapture,
  frames: OperationFrames,
  workspace: ManagedWorkspace,
  directory: string,
  tools: Tools,
  timeoutMs: number,
): Promise<Result<MovieMaster>> {
  const { config }: MovieCapture = capture;
  const range: FrameRange = { directory: capture.hostDir, start: frames.start, count: frames.end - frames.start };
  const checks: VerificationCheck[] = [];
  const warnings: string[] = [];

  const size: Result<FrameSize> = await inspectFrames(range);
  if (size.kind === "failed") {
    return size;
  }
  checks.push({
    name: "movie.frames",
    passed: true,
    detail: `${range.count} frame(s) ${frames.start}-${frames.end - 1}, ${size.value.width}x${size.value.height}`,
  });
  const blank: Result<BlankFrames> = await checkFramesNotBlank(tools.ffmpeg.path, range, timeoutMs);
  if (blank.kind === "failed") {
    return blank;
  }
  checks.push({ name: "movie.not_blank", passed: true });
  for (const index of blank.value.blank.filter((frame: number): boolean => frame === frames.start || frame === frames.end - 1)) {
    warnings.push(`movie frame ${index} (the ${index === frames.start ? "first" : "last"} of the master) is blank`);
  }
  const hashes: Result<string[]> = await hashFrames(tools.ffmpeg.path, range, path.join(capture.hostDir, ".frames.sha256"), timeoutMs);
  if (hashes.kind === "failed") {
    return hashes;
  }

  let audio: MovieAudio | undefined;
  if (config.audio) {
    const found: Result<MovieAudio | undefined> = await findMovieAudio(tools.ffprobe.path, capture.hostDir, timeoutMs);
    if (found.kind === "succeeded") {
      audio = found.value;
    } else {
      warnings.push(`the master has no audio: ${found.error.message}`);
    }
  }

  const masterTarget: Result<ManagedTarget> = workspace.resolve(`${directory}/master.mp4`);
  if (masterTarget.kind === "failed") {
    return masterTarget;
  }
  const temp: string = path.join(path.dirname(masterTarget.value.hostPath), `.master.${randomUUID()}.partial.mp4`);
  const encoded: Result<void> = await encodeFrames(
    tools.ffmpeg.path,
    masterArguments(range, { fps: config.fps, crf: config.crf, preset: config.preset, ...(audio === undefined ? {} : { audio }) }, temp),
    temp,
    timeoutMs,
  );
  if (encoded.kind === "failed") {
    return encoded;
  }
  const video: Result<EncodedVideo> = await probeEncodedVideo(tools.ffprobe.path, temp, timeoutMs);
  const problems: string[] = video.kind === "succeeded" ? verifyMaster(video.value, range, size.value, config.fps) : [video.error.message];
  if (video.kind === "failed" || problems.length > 0) {
    await rm(temp, { force: true });
    return err(encodeFailure(`the encoded master does not match its frames: ${problems.join("; ")}`, { problems }));
  }
  checks.push({
    name: "master.encode",
    passed: true,
    detail: `${video.value.frames} frames, h264 yuv420p bt709, ${config.fps}/1${audio === undefined ? "" : ", aac"}`,
  });
  const published: Result<ManagedFile> = await workspace.publishFile(temp, masterTarget.value.path, { move: true, role: "master" });
  if (published.kind === "failed") {
    await rm(temp, { force: true });
    return published;
  }
  const durationMs: number = roundMs((range.count * 1000) / config.fps);
  const artifacts: Artifact[] = [
    {
      role: "master",
      path: published.value.path,
      ownership: "managed",
      mediaType: "video/mp4",
      bytes: published.value.entry.bytes,
      sha256: published.value.entry.sha256,
      source: { tool: "ffmpeg", version: tools.ffmpeg.version },
      durationMs,
      width: size.value.width,
      height: size.value.height,
    },
  ];

  if (config.lossless) {
    const sequence: Result<Artifact> = await produceLosslessSequence(
      range,
      config.fps,
      hashes.value,
      workspace,
      directory,
      tools,
      timeoutMs,
    );
    if (sequence.kind === "failed") {
      return sequence;
    }
    artifacts.push({ ...sequence.value, durationMs, width: size.value.width, height: size.value.height });
    checks.push({ name: "sequence.lossless", passed: true, detail: "every decoded frame matches its hash" });
  }

  return ok({
    artifacts,
    movie: {
      fps: config.fps,
      sourceFrames: { start: frames.start, end: frames.end },
      frameCount: range.count,
      width: size.value.width,
      height: size.value.height,
      audio: audio !== undefined,
      frameHashes: { algorithm: "sha256", pixelFormat: "rgba", frames: hashes.value },
    },
    checks,
    warnings,
    durationMs,
  });
}

async function produceLosslessSequence(
  range: FrameRange,
  fps: number,
  expected: readonly string[],
  workspace: ManagedWorkspace,
  directory: string,
  tools: Tools,
  timeoutMs: number,
): Promise<Result<Artifact>> {
  const target: Result<ManagedTarget> = workspace.resolve(`${directory}/sequence.mkv`);
  if (target.kind === "failed") {
    return target;
  }
  const temp: string = path.join(path.dirname(target.value.hostPath), `.sequence.${randomUUID()}.partial.mkv`);
  const encoded: Result<void> = await encodeFrames(tools.ffmpeg.path, losslessArguments(range, fps, temp), temp, timeoutMs);
  if (encoded.kind === "failed") {
    return encoded;
  }
  // Decode the sequence and hash it like the frames: lossless means identical pixels.
  const decoded: Result<string[]> = await hashFrames(tools.ffmpeg.path, { video: temp, count: range.count }, `${temp}.sha256`, timeoutMs);
  if (decoded.kind === "failed" || decoded.value.some((hash: string, index: number): boolean => hash !== expected[index])) {
    await rm(temp, { force: true });
    return err(encodeFailure("the lossless sequence does not decode to the original frames", { decoded: decoded.kind === "succeeded" }));
  }
  const published: Result<ManagedFile> = await workspace.publishFile(temp, target.value.path, { move: true, role: "sequence" });
  if (published.kind === "failed") {
    await rm(temp, { force: true });
    return published;
  }
  return ok({
    role: "sequence",
    path: published.value.path,
    ownership: "managed",
    mediaType: "video/x-matroska",
    bytes: published.value.entry.bytes,
    sha256: published.value.entry.sha256,
    source: { tool: "ffmpeg", version: tools.ffmpeg.version },
  });
}
