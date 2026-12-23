import {
  type CappyError,
  type CapturePreset,
  DEFAULT_FROZEN_MAX_MS,
  type ErrorCode,
  type Result,
  type RunResult,
  type VideoCheck,
  cappyError,
  err,
  ok,
  runProcess,
  stripAnsi,
} from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";

/*
 * The finished-video check (SPEC 30): one FFmpeg pass over a capture's master
 * that measures black picture, picture that stands still, and sound, and then
 * judges those measurements against the preset's `check`.
 */

const OPERATION = "media.check" as const;

/** blackdetect's pixel threshold: limited-range luma 24 or lower is black (16 is true black). */
const BLACK_PIXEL_THRESHOLD = 0.04 as const;
/** A sound track whose loudest sample is at or below this level, in dBFS, is silent. */
export const SILENT_PEAK_DB = -70 as const;
/** Still stretches shorter than this are not measured. */
const STILL_FLOOR_SECONDS = 0.1 as const;
/** The most FFmpeg log the check reads; a longer log fails the check instead of being read in part. */
const MAX_LOG_BYTES: number = 64 * 1024 * 1024;

/*
 * The picture chain. mpdecimate drops every frame that looks like the last one
 * it kept, comparing 8x8 blocks: a frame is new when one block changes by 16
 * levels a pixel on average, or many change by 7. That keeps a small moving
 * object and ignores the noise of a lossy encoder, which a whole-picture
 * average (freezedetect alone) cannot do. freezedetect with no noise tolerance
 * then reports the gaps between the frames that are left.
 *
 * Two frames are appended after the end. The first closes a still or black
 * stretch that lasts until the end. The second, black, always starts a last
 * black stretch, which tells how many frames the master has.
 */
const PICTURE_FILTER: string = [
  "scale=out_range=tv",
  "format=yuv420p",
  "tpad=stop=1:stop_mode=add:color=magenta",
  "tpad=stop=1:stop_mode=add:color=black",
  `blackdetect=d=0:pix_th=${BLACK_PIXEL_THRESHOLD}:pic_th=1`,
  "metadata=mode=print",
  "mpdecimate=hi=1024:lo=448:frac=0.5",
  `freezedetect=n=0:d=${STILL_FLOOR_SECONDS}`,
].join(",");

export type AudioLevel = {
  readonly peakDb: number;
  readonly meanDb: number;
};

export type VideoMeasurement = {
  /** How long the picture lasts. */
  readonly durationMs: number;
  /** How long the picture is black, in total. */
  readonly blackMs: number;
  /** Every frame is black. */
  readonly isAllBlack: boolean;
  /** The longest stretch without a change in the picture; 0 when none reached 100 ms. */
  readonly longestStillMs: number;
  readonly audioTracks: number;
  /** The loudest sound track; absent when there is none, or none holds a sample. */
  readonly loudest?: AudioLevel;
};

type LogLine = {
  /** The filter instance that logged the line. */
  readonly source: string;
  readonly text: string;
};

type BlackEdge = {
  readonly kind: "start" | "end";
  readonly frame: number;
  readonly seconds: number;
};

type Picture = {
  readonly durationSeconds: number;
  readonly blackSeconds: number;
  readonly isAllBlack: boolean;
};

const probeSchema = z.object({ streams: z.array(z.object({ codec_type: z.string().optional() })) });
type ProbedStream = z.output<typeof probeSchema>["streams"][number];

function logLines(log: string): readonly LogLine[] {
  return stripAnsi(log)
    .split(/\r?\n/)
    .flatMap((line: string): readonly LogLine[] => {
      const match: RegExpExecArray | null = /^\[(\S+) @ [^\]]+\] (.*)$/.exec(line);
      return match?.[1] === undefined || match[2] === undefined ? [] : [{ source: match[1], text: match[2].trim() }];
    });
}

/** The starts and ends of black stretches, as the metadata filter printed them on blackdetect's frames. */
function blackEdges(lines: readonly LogLine[]): readonly BlackEdge[] {
  const edges: BlackEdge[] = [];
  let frame: number = Number.NaN;
  let seconds: number = Number.NaN;
  for (const line of lines.filter((entry: LogLine): boolean => entry.source.includes("metadata"))) {
    const header: RegExpExecArray | null = /^frame:(\d+)\s+pts:\S+\s+pts_time:(\S+)$/.exec(line.text);
    if (header !== null) {
      frame = Number(header[1]);
      seconds = Number(header[2]);
      continue;
    }
    const key: string | undefined = /^lavfi\.black_(start|end)=/.exec(line.text)?.[1];
    if (key === "start" || key === "end") {
      edges.push({ kind: key, frame, seconds });
    }
  }
  return edges;
}

/** Undefined unless the stretches alternate and end with the one the appended black frame starts. */
function measurePicture(lines: readonly LogLine[]): Picture | undefined {
  const edges: readonly BlackEdge[] = blackEdges(lines);
  const last: BlackEdge | undefined = edges.at(-1);
  const isAlternating: boolean = edges.every(
    (edge: BlackEdge, index: number): boolean => edge.kind === (index % 2 === 0 ? "start" : "end") && Number.isFinite(edge.seconds),
  );
  // The appended black frame follows the master's frames and the appended magenta one.
  if (last === undefined || last.kind !== "start" || !isAlternating || last.frame < 2) {
    return undefined;
  }
  const frames: number = last.frame - 1;
  const durationSeconds: number = (last.seconds * frames) / last.frame;
  const closed: readonly BlackEdge[] = edges.slice(0, -1);
  const blackSeconds: number = closed.reduce((total: number, edge: BlackEdge, index: number): number => {
    const end: BlackEdge | undefined = closed[index + 1];
    return edge.kind === "start" && end !== undefined ? total + Math.max(0, Math.min(end.seconds, durationSeconds) - edge.seconds) : total;
  }, 0);
  const isAllBlack: boolean = closed.length === 2 && closed[0]?.frame === 0 && closed[1]?.frame === frames;
  return { durationSeconds, blackSeconds: isAllBlack ? durationSeconds : blackSeconds, isAllBlack };
}

/** The longest still stretch in seconds; undefined when freezedetect's starts and ends do not pair up. */
function longestStill(lines: readonly LogLine[], durationSeconds: number): number | undefined {
  let start: number | undefined;
  let longest: number = 0;
  for (const line of lines.filter((entry: LogLine): boolean => entry.source.includes("freezedetect"))) {
    const match: RegExpExecArray | null = /^lavfi\.freezedetect\.freeze_(start|end): (\S+)$/.exec(line.text);
    if (match === null) {
      continue;
    }
    const seconds: number = Number(match[2]);
    if (!Number.isFinite(seconds) || (match[1] === "start") !== (start === undefined)) {
      return undefined;
    }
    if (start === undefined) {
      start = seconds;
    } else {
      longest = Math.max(longest, Math.min(seconds, durationSeconds) - start);
      start = undefined;
    }
  }
  return start === undefined ? longest : undefined;
}

type TrackLevel = { readonly kind: "level"; readonly level: AudioLevel } | { readonly kind: "empty" } | { readonly kind: "unreported" };

function trackLevel(lines: readonly LogLine[], track: number): TrackLevel {
  // Each track's volumedetect is the instance "a<track>"; FFmpeg 6 logs that name alone, later versions "volumedetect@a<track>".
  const instance: RegExp = new RegExp(`(?:^|@)a${track}$`);
  const texts: readonly string[] = lines
    .filter((line: LogLine): boolean => instance.test(line.source))
    .map((line: LogLine): string => line.text);
  const decibels = (name: "max_volume" | "mean_volume"): number | undefined => {
    const pattern: RegExp = new RegExp(`^${name}: (-?\\d+(?:\\.\\d+)?) dB$`);
    const value: string | undefined = texts
      .map((text: string): string | undefined => pattern.exec(text)?.[1])
      .find((found: string | undefined): boolean => found !== undefined);
    return value === undefined ? undefined : Number(value);
  };
  const peakDb: number | undefined = decibels("max_volume");
  const meanDb: number | undefined = decibels("mean_volume");
  if (peakDb !== undefined && meanDb !== undefined) {
    return { kind: "level", level: { peakDb, meanDb } };
  }
  return texts.includes("n_samples: 0") ? { kind: "empty" } : { kind: "unreported" };
}

/**
 * Read the measurements from the log of the check's FFmpeg run. A log that
 * lacks any expected part is an error: an unread check never passes.
 */
export function parseVideoLog(log: string, audioTracks: number): Result<VideoMeasurement> {
  const unreadable = (part: string): Result<never> =>
    err(
      cappyError("VIDEO_CHECK_FAILED", `the finished video could not be checked: FFmpeg's ${part} output could not be read`, OPERATION, {
        details: { part, log: log.slice(-500) },
        retryable: false,
      }),
    );
  const lines: readonly LogLine[] = logLines(log);
  const picture: Picture | undefined = measurePicture(lines);
  if (picture === undefined) {
    return unreadable("blackdetect");
  }
  const still: number | undefined = longestStill(lines, picture.durationSeconds);
  if (still === undefined) {
    return unreadable("freezedetect");
  }
  const levels: readonly TrackLevel[] = Array.from({ length: audioTracks }, (_: unknown, track: number): TrackLevel =>
    trackLevel(lines, track),
  );
  if (levels.some((level: TrackLevel): boolean => level.kind === "unreported")) {
    return unreadable("volumedetect");
  }
  const loudest: AudioLevel | undefined = levels
    .flatMap((level: TrackLevel): readonly AudioLevel[] => (level.kind === "level" ? [level.level] : []))
    .sort((a: AudioLevel, b: AudioLevel): number => b.peakDb - a.peakDb)[0];
  return ok({
    durationMs: Math.round(picture.durationSeconds * 1000),
    blackMs: Math.round(picture.blackSeconds * 1000),
    isAllBlack: picture.isAllBlack,
    longestStillMs: Math.round(still * 1000),
    audioTracks,
    ...(loudest === undefined ? {} : { loudest }),
  });
}

export type VideoTools = {
  readonly ffmpeg: string;
  readonly ffprobe: string;
};

async function countAudioTracks(ffprobe: string, file: string, timeoutMs: number): Promise<Result<number>> {
  const run: RunResult = await runProcess(ffprobe, ["-v", "error", "-print_format", "json", "-show_streams", file], { timeoutMs });
  let raw: unknown;
  try {
    raw = JSON.parse(run.stdout);
  } catch {
    raw = undefined;
  }
  const parsed = probeSchema.safeParse(raw);
  if (run.exitCode !== 0 || !parsed.success) {
    return err(
      cappyError("VIDEO_CHECK_FAILED", "the finished video could not be checked: ffprobe could not list its streams", OPERATION, {
        details: { exitCode: run.exitCode, timedOut: run.timedOut, stderr: run.stderr.slice(-500) },
      }),
    );
  }
  return ok(parsed.data.streams.filter((stream: ProbedStream): boolean => stream.codec_type === "audio").length);
}

/** Decode a video once and measure its picture and every sound track. */
export async function measureVideo(tools: VideoTools, file: string, timeoutMs: number): Promise<Result<VideoMeasurement>> {
  const counted: Result<number> = await countAudioTracks(tools.ffprobe, file, timeoutMs);
  if (counted.kind === "failed") {
    return counted;
  }
  const tracks: readonly number[] = Array.from({ length: counted.value }, (_: unknown, track: number): number => track);
  const graph: string = [
    `[0:v:0]${PICTURE_FILTER}[v]`,
    ...tracks.map((track: number): string => `[0:a:${track}]volumedetect@a${track}[a${track}]`),
  ].join(";");
  const run: RunResult = await runProcess(
    tools.ffmpeg,
    [
      "-nostdin",
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "repeat+info",
      "-i",
      file,
      "-filter_complex",
      graph,
      "-map",
      "[v]",
      ...tracks.flatMap((track: number): readonly string[] => ["-map", `[a${track}]`]),
      "-f",
      "null",
      "-",
    ],
    { timeoutMs, maxOutputBytes: MAX_LOG_BYTES },
  );
  if (run.exitCode !== 0 || run.stderr.length >= MAX_LOG_BYTES) {
    const reason: string = run.timedOut
      ? `FFmpeg timed out after ${timeoutMs} ms (raise timeouts.processMs)`
      : run.spawnError !== undefined
        ? `FFmpeg could not be started (${run.spawnError})`
        : run.exitCode !== 0
          ? `FFmpeg exited with ${String(run.exitCode)}`
          : "FFmpeg's log was too long to read";
    return err(
      cappyError("VIDEO_CHECK_FAILED", `the finished video could not be checked: ${reason}`, OPERATION, {
        details: { exitCode: run.exitCode, timedOut: run.timedOut, stderr: run.stderr.slice(-500) },
      }),
    );
  }
  return parseVideoLog(run.stderr, counted.value);
}

type CheckMode = "fail" | "warn" | "off";

type CheckRules = {
  readonly black: "fail" | "off";
  readonly frozen: CheckMode;
  readonly frozenMaxMs: number;
  readonly sound: CheckMode;
};

/** A preset without `check` fails only a black master; with it, every check left on fails the capture. */
function rulesFor(check: CapturePreset["check"]): CheckRules {
  if (check === undefined) {
    return { black: "fail", frozen: "warn", frozenMaxMs: DEFAULT_FROZEN_MAX_MS, sound: "warn" };
  }
  return {
    black: check.black ? "fail" : "off",
    frozen: check.frozen === false ? "off" : "fail",
    frozenMaxMs: check.frozen === false ? DEFAULT_FROZEN_MAX_MS : check.frozen.maxMs,
    sound: check.sound ? "fail" : "off",
  };
}

/** Whether a preset leaves any check on, and so needs FFmpeg for its master. */
export function isVideoCheckOn(check: CapturePreset["check"]): boolean {
  const rules: CheckRules = rulesFor(check);
  return rules.black !== "off" || rules.frozen !== "off" || rules.sound !== "off";
}

type Problem = {
  readonly name: "black" | "frozen" | "sound";
  readonly mode: "fail" | "warn";
  readonly code: ErrorCode;
  readonly message: string;
};

export type VideoJudgement = {
  /** The manifest's `videoCheck` entry. */
  readonly report: VideoCheck;
  /** Manifest verification checks for the checks that passed or failed. */
  readonly checks: readonly { readonly name: string; readonly passed: boolean; readonly detail?: string }[];
  readonly warnings: readonly string[];
  /** Set when the capture must fail. */
  readonly failure?: CappyError;
};

function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`;
}

/** Judge measurements against a preset's `check`. */
export function judgeVideo(measured: VideoMeasurement, check: CapturePreset["check"]): VideoJudgement {
  const rules: CheckRules = rulesFor(check);
  const problems: Problem[] = [];

  const isBlack: boolean = rules.black !== "off" && measured.isAllBlack;
  if (isBlack) {
    problems.push({ name: "black", mode: "fail", code: "VIDEO_BLACK", message: "the finished video is black from start to end" });
  }
  // A black picture that does not change is reported as black only.
  if (rules.frozen !== "off" && !isBlack && measured.longestStillMs > rules.frozenMaxMs) {
    problems.push({
      name: "frozen",
      mode: rules.frozen,
      code: "VIDEO_FROZEN",
      message: `the picture stood still for ${seconds(measured.longestStillMs)}; the limit is ${seconds(rules.frozenMaxMs)}`,
    });
  }
  const isSilent: boolean = measured.loudest === undefined || measured.loudest.peakDb <= SILENT_PEAK_DB;
  if (rules.sound !== "off" && isSilent) {
    const heard: string =
      measured.audioTracks === 0
        ? "it has no audio stream"
        : measured.loudest === undefined
          ? "its audio holds no samples"
          : `its loudest sample is ${measured.loudest.peakDb} dBFS`;
    problems.push({ name: "sound", mode: rules.sound, code: "VIDEO_SILENT", message: `the finished video has no sound: ${heard}` });
  }

  const problemFor = (name: Problem["name"]): Problem | undefined => problems.find((problem: Problem): boolean => problem.name === name);
  const verdict = (name: Problem["name"], mode: CheckMode): "passed" | "failed" | "warning" | "off" => {
    const problem: Problem | undefined = problemFor(name);
    if (mode === "off") {
      return "off";
    }
    return problem === undefined ? "passed" : problem.mode === "fail" ? "failed" : "warning";
  };
  const blackVerdict: "passed" | "failed" | "off" = rules.black === "off" ? "off" : isBlack ? "failed" : "passed";
  const report: VideoCheck = {
    black: { verdict: blackVerdict, blackMs: measured.blackMs, durationMs: measured.durationMs },
    frozen: {
      verdict: rules.frozen !== "off" && isBlack ? "skipped" : verdict("frozen", rules.frozen),
      longestMs: measured.longestStillMs,
      ...(rules.frozen === "off" ? {} : { maxMs: rules.frozenMaxMs }),
    },
    sound: {
      verdict: verdict("sound", rules.sound),
      tracks: measured.audioTracks,
      ...(measured.loudest === undefined ? {} : { peakDb: measured.loudest.peakDb, meanDb: measured.loudest.meanDb }),
      silentAtDb: SILENT_PEAK_DB,
    },
  };

  const checks: VideoJudgement["checks"] = (["black", "frozen", "sound"] as const).flatMap(
    (name: Problem["name"]): VideoJudgement["checks"] => {
      const outcome: VideoCheck["frozen"]["verdict"] = report[name].verdict;
      if (outcome === "passed") {
        return [{ name: `video.${name}`, passed: true }];
      }
      const problem: Problem | undefined = problemFor(name);
      return outcome === "failed" && problem !== undefined ? [{ name: `video.${name}`, passed: false, detail: problem.message }] : [];
    },
  );
  const warnings: readonly string[] = problems
    .filter((problem: Problem): boolean => problem.mode === "warn")
    .map((problem: Problem): string => problem.message);
  const failed: readonly Problem[] = problems.filter((problem: Problem): boolean => problem.mode === "fail");
  const first: Problem | undefined = failed[0];
  return {
    report,
    checks,
    warnings,
    ...(first === undefined
      ? {}
      : {
          failure: cappyError(first.code, failed.map((problem: Problem): string => problem.message).join("; "), OPERATION, {
            details: { failed: failed.map((problem: Problem): ErrorCode => problem.code), measured: report },
            retryable: false,
          }),
        }),
  };
}

/** Measure and judge a capture's master; undefined when the preset turns every check off. */
export async function checkVideo(
  check: CapturePreset["check"],
  tools: VideoTools,
  file: string,
  timeoutMs: number,
): Promise<Result<VideoJudgement | undefined>> {
  if (!isVideoCheckOn(check)) {
    return ok(undefined);
  }
  const measured: Result<VideoMeasurement> = await measureVideo(tools, file, timeoutMs);
  return measured.kind === "succeeded" ? ok(judgeVideo(measured.value, check)) : measured;
}
