import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  type Artifact,
  type CappyError,
  type DerivativeSpec,
  type Result,
  type RunResult,
  type TimelineEvent,
  X264_PRESETS,
  cappyError,
  err,
  ok,
  runProcess,
} from "@uppercut-labs/cappy-internal-core";
import type { ManagedFile, ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { z } from "zod";
import {
  type DerivativeTime,
  type EventAnchor,
  derivativeTimeSchema,
  describeAnchor,
  eventAnchorSchema,
  findAnchorEvent,
  findAnchorEvents,
} from "./anchors.js";
import { isRecord } from "./guards.js";
import { type MediaInfo, probeMedia } from "./probe.js";

const encode = {
  crf: z.int().min(0).max(51).default(20),
  preset: z.enum(X264_PRESETS).default("medium"),
  audio: z.boolean().default(true),
};

/** Kind-specific derivative options, validated before any capture starts. */
const OPTION_SCHEMAS = {
  mp4: z.strictObject({ ...encode }),
  clip: z
    .strictObject({
      ...encode,
      /** Seconds from the start of the master, or an event anchor. */
      start: derivativeTimeSchema,
      /** Clip length in seconds; exactly one of `duration` and `end`. */
      duration: z.number().positive().optional(),
      /** Seconds from the start of the master, or an event anchor. */
      end: derivativeTimeSchema.optional(),
    })
    .refine((options): boolean => (options.duration === undefined) !== (options.end === undefined), {
      message: "set exactly one of duration or end",
      path: ["duration"],
    })
    .refine((options): boolean => typeof options.start !== "number" || typeof options.end !== "number" || options.end > options.start, {
      message: "must be after start",
      path: ["end"],
    })
    .refine((options): boolean => typeof options.end !== "object" || options.end.occurrence !== "every", {
      message: 'occurrence "every" is allowed only on start; each clip ends at the first qualifying event after its own start',
      path: ["end"],
    })
    .refine((options): boolean => !isEvery(options.start) || typeof options.end !== "number", {
      message: 'a clip with occurrence "every" needs an end anchor or a duration, not a fixed end time',
      path: ["end"],
    }),
  thumbnail: z.strictObject({ at: derivativeTimeSchema.default(0), width: z.int().positive().max(7680).default(640) }),
  still: z.strictObject({ at: derivativeTimeSchema.default(0) }),
} as const;

const EXTENSIONS = { mp4: ".mp4", clip: ".mp4", thumbnail: ".jpg", still: ".png" } as const;
const MEDIA_TYPES = { mp4: "video/mp4", clip: "video/mp4", thumbnail: "image/jpeg", still: "image/png" } as const;

type Options<K extends keyof typeof OPTION_SCHEMAS> = z.output<(typeof OPTION_SCHEMAS)[K]>;

/** At most this many outputs come from one `occurrence: "every"` derivative. */
export const MAX_EVERY_OUTPUTS = 100 as const;

function isEvery(time: unknown): boolean {
  return isRecord(time) && time["occurrence"] === "every";
}

/** The anchored time an `occurrence: "every"` derivative repeats over, if it has one. */
function everyKey(derivative: DerivativeSpec): "start" | "at" | undefined {
  const options: Readonly<Record<string, unknown>> = derivative.options;
  if (derivative.kind === "clip" && isEvery(options["start"])) {
    return "start";
  }
  if ((derivative.kind === "still" || derivative.kind === "thumbnail") && isEvery(options["at"])) {
    return "at";
  }
  return undefined;
}

/** Validate every derivative's options; reports all problems at once. */
export function validateDerivatives(derivatives: readonly DerivativeSpec[]): Result<true> {
  const problems: string[] = [];
  for (const derivative of derivatives) {
    const parsed = OPTION_SCHEMAS[derivative.kind].safeParse(derivative.options);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        problems.push(`${derivative.role}: ${issue.path.length === 0 ? "" : `${issue.path.join(".")}: `}${issue.message}`);
      }
    }
    if (everyKey(derivative) !== undefined) {
      const generated: RegExp = new RegExp(`^${derivative.role.replace(/[-]/g, "\\-")}-[0-9]+$`);
      for (const other of derivatives.filter((entry: DerivativeSpec): boolean => entry !== derivative && generated.test(entry.role))) {
        problems.push(`${other.role}: collides with the outputs of "${derivative.role}", which uses occurrence "every"`);
      }
    }
  }
  return problems.length === 0
    ? ok(true)
    : err(
        cappyError("DERIVATIVE_OPTIONS_INVALID", `invalid derivative options: ${problems.join("; ")}`, "media.derive", {
          details: { problems },
          retryable: false,
        }),
      );
}

/**
 * Turn a preset derivative into the concrete derivatives it produces: itself,
 * or for `occurrence: "every"` one per matching event (`<role>-1`, `<role>-2`,
 * ...), each pinned to its occurrence. At most MAX_EVERY_OUTPUTS are made.
 */
export function expandDerivative(
  derivative: DerivativeSpec,
  context: TimingContext,
): Result<{ derivatives: DerivativeSpec[]; warnings: string[] }> {
  const key: "start" | "at" | undefined = everyKey(derivative);
  if (key === undefined) {
    return ok({ derivatives: [derivative], warnings: [] });
  }
  const options: Readonly<Record<string, unknown>> = derivative.options;
  const written: unknown = options[key];
  const anchor: EventAnchor = eventAnchorOf(written);
  const matches: readonly TimelineEvent[] = findAnchorEvents(context.timeline, anchor);
  if (matches.length === 0) {
    return err(anchorError(derivative, key, anchor));
  }
  const count: number = Math.min(matches.length, MAX_EVERY_OUTPUTS);
  const warnings: string[] =
    matches.length > MAX_EVERY_OUTPUTS
      ? [
          `derivative "${derivative.role}" matched ${matches.length} events; only the first ${MAX_EVERY_OUTPUTS} were produced (${matches.length - MAX_EVERY_OUTPUTS} skipped)`,
        ]
      : [];
  const derivatives: DerivativeSpec[] = Array.from({ length: count }, (_: unknown, index: number): DerivativeSpec => ({
    ...derivative,
    role: `${derivative.role}-${index + 1}`,
    options: { ...options, [key]: { ...(isRecord(written) ? written : {}), occurrence: index + 1 } },
  }));
  return ok({ derivatives, warnings });
}

/**
 * A preset's anchor with its defaults filled in. The keys keep the order the
 * preset wrote them in, which is the order an unresolved anchor is reported in.
 */
function eventAnchorOf(value: unknown): EventAnchor {
  const parsed: EventAnchor = eventAnchorSchema.parse(value);
  return Object.assign({ offset: 0, occurrence: 1 }, isRecord(value) ? value : {}, parsed);
}

/** Where on the master a derivative comes from, once any anchors are resolved. */
export type ResolvedTiming = {
  /** A clip's window, in milliseconds from the start of the master. */
  readonly window?: { readonly startMs: number; readonly endMs: number; readonly startEventId?: string; readonly endEventId?: string };
  /** A still's or thumbnail's frame time, in milliseconds from the start of the master. */
  readonly at?: { readonly ms: number; readonly eventId?: string };
  readonly warnings: readonly string[];
};

export type TimingContext = {
  /** The capture's timeline on the master clock. */
  readonly timeline: readonly TimelineEvent[];
  readonly masterDurationMs?: number;
};

function round(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

/** FFmpeg's seconds for a millisecond time, to the microsecond and without float noise. */
function seconds(ms: number): string {
  return String(Math.round(ms * 1000) / 1_000_000);
}

/** How far before a frame time FFmpeg starts reading, to find the frame at or before it. */
export const FRAME_LOOKBEHIND_MS = 1000 as const;

/**
 * Input options that read the stretch of video ending at `ms`. With the
 * image muxer's `-update 1`, the output keeps the last frame read: the frame
 * at or before `ms`. Unlike seeking to `ms` itself, this still finds a frame
 * when `ms` falls after a master's last decodable frame but within its
 * reported duration, which recorders commonly leave a frame or two apart.
 */
export function frameAtOrBefore(ms: number): string[] {
  const start: number = Math.max(0, ms - FRAME_LOOKBEHIND_MS);
  return ["-ss", seconds(start), "-t", seconds(ms - start + 1)];
}

function anchorError(derivative: DerivativeSpec, which: string, anchor: EventAnchor): CappyError {
  return cappyError(
    "DERIVATIVE_ANCHOR_UNRESOLVED",
    `derivative "${derivative.role}": no ${describeAnchor(anchor)} event on the timeline for its ${which}`,
    "media.derive",
    { details: { role: derivative.role, kind: derivative.kind, [which]: anchor }, retryable: false },
  );
}

/** One end of a derivative's span. An event anchor also reports the event it resolved to. */
type ResolvedTime = {
  readonly ms: number;
  readonly eventId?: string;
  /** The event's own time, before the anchor's offset. */
  readonly anchorMs?: number;
};

/**
 * Resolve a derivative's times against the capture's timeline (SPEC 13).
 * Anchored times that fall outside the master are clamped with a warning;
 * times given only in seconds behave exactly as written.
 */
export function resolveTiming(derivative: DerivativeSpec, context: TimingContext): Result<ResolvedTiming> {
  const at = (time: DerivativeTime, which: string, notBeforeMs: number = 0): Result<ResolvedTime> => {
    if (typeof time === "number") {
      return ok({ ms: time * 1000 });
    }
    const event: TimelineEvent | undefined = findAnchorEvent(context.timeline, time, notBeforeMs);
    return event === undefined
      ? err(anchorError(derivative, which, time))
      : ok({ ms: event.t + time.offset * 1000, eventId: event.id, anchorMs: event.t });
  };
  switch (derivative.kind) {
    case "mp4":
      return ok({ warnings: [] });
    case "clip": {
      const options: Options<"clip"> = OPTION_SCHEMAS.clip.parse(derivative.options);
      const start: Result<ResolvedTime> = at(options.start, "start");
      if (!start.ok) {
        return start;
      }
      let end: Result<ResolvedTime>;
      if (options.end === undefined) {
        end = ok({ ms: start.value.ms + (options.duration ?? 0) * 1000 });
      } else {
        end = at(options.end, "end", start.value.anchorMs ?? start.value.ms);
      }
      if (!end.ok) {
        return end;
      }
      const anchored: boolean = typeof options.start !== "number" || (options.end !== undefined && typeof options.end !== "number");
      let startMs: number = round(start.value.ms);
      let endMs: number = round(end.value.ms);
      const warnings: string[] = [];
      if (anchored) {
        const clampedStart: number = Math.max(0, startMs);
        const clampedEnd: number = context.masterDurationMs === undefined ? endMs : Math.min(context.masterDurationMs, endMs);
        if (clampedStart !== startMs || clampedEnd !== endMs) {
          warnings.push(
            `clip "${derivative.role}" window ${startMs}-${endMs} ms was clamped to the master (${clampedStart}-${clampedEnd} ms)`,
          );
        }
        [startMs, endMs] = [clampedStart, clampedEnd];
        if (endMs <= startMs) {
          return err(
            cappyError(
              "DERIVATIVE_WINDOW_EMPTY",
              `derivative "${derivative.role}": its window is empty once clamped to the master`,
              "media.derive",
              {
                details: { role: derivative.role, startMs, endMs, masterDurationMs: context.masterDurationMs },
                retryable: false,
              },
            ),
          );
        }
      }
      return ok({
        window: {
          startMs,
          endMs,
          ...(start.value.eventId === undefined ? {} : { startEventId: start.value.eventId }),
          ...(end.value.eventId === undefined ? {} : { endEventId: end.value.eventId }),
        },
        warnings,
      });
    }
    case "thumbnail":
    case "still": {
      const options: Options<"thumbnail"> | Options<"still"> = OPTION_SCHEMAS[derivative.kind].parse(derivative.options);
      const frame: Result<ResolvedTime> = at(options.at, "at");
      if (!frame.ok) {
        return frame;
      }
      let ms: number = round(frame.value.ms);
      const warnings: string[] = [];
      if (typeof options.at !== "number") {
        // The frame at or before the master's end is its last frame.
        const clamped: number = Math.min(Math.max(0, ms), context.masterDurationMs ?? Number.POSITIVE_INFINITY);
        if (clamped !== ms) {
          warnings.push(`${derivative.kind} "${derivative.role}" time ${ms} ms was clamped to the master (${clamped} ms)`);
          ms = clamped;
        }
      }
      return ok({ at: { ms, ...(frame.value.eventId === undefined ? {} : { eventId: frame.value.eventId }) }, warnings });
    }
    default:
      return assertNever(derivative.kind);
  }
}

/** FFmpeg arguments for one derivative. Inputs and outputs are never interpolated into a shell. */
export function ffmpegArguments(
  derivative: DerivativeSpec,
  input: string,
  output: string,
  timing: ResolvedTiming = numericTiming(derivative),
): string[] {
  const base: readonly string[] = ["-nostdin", "-hide_banner", "-loglevel", "error", "-n"];
  const h264 = (options: Options<"mp4">): string[] => [
    "-c:v",
    "libx264",
    "-preset",
    options.preset,
    "-crf",
    String(options.crf),
    "-pix_fmt",
    "yuv420p",
    ...(options.audio ? ["-c:a", "aac"] : ["-an"]),
    "-movflags",
    "+faststart",
  ];
  switch (derivative.kind) {
    case "mp4": {
      const options: Options<"mp4"> = OPTION_SCHEMAS.mp4.parse(derivative.options);
      return [...base, "-i", input, ...h264(options), output];
    }
    case "clip": {
      const options: Options<"clip"> = OPTION_SCHEMAS.clip.parse(derivative.options);
      const window: { readonly startMs: number; readonly endMs: number } = timing.window ?? { startMs: 0, endMs: 0 };
      return [...base, "-ss", seconds(window.startMs), "-i", input, "-t", seconds(window.endMs - window.startMs), ...h264(options), output];
    }
    case "thumbnail": {
      const options: Options<"thumbnail"> = OPTION_SCHEMAS.thumbnail.parse(derivative.options);
      return [
        ...base,
        ...frameAtOrBefore(timing.at?.ms ?? 0),
        "-i",
        input,
        "-vf",
        `scale=${options.width}:-2`,
        "-q:v",
        "3",
        "-update",
        "1",
        output,
      ];
    }
    case "still": {
      return [...base, ...frameAtOrBefore(timing.at?.ms ?? 0), "-i", input, "-update", "1", output];
    }
    default:
      return assertNever(derivative.kind);
  }
}

/** A derivative kind that no case handles. Adding a kind fails the type check at each call. */
function assertNever(_value: never): never {
  throw new Error("Unexpected union variant");
}

/** Timing for a derivative whose times are all given in seconds. */
function numericTiming(derivative: DerivativeSpec): ResolvedTiming {
  const resolved: Result<ResolvedTiming> = resolveTiming(derivative, { timeline: [] });
  if (!resolved.ok) {
    throw new Error(`derivative "${derivative.role}" has event anchors; resolve its timing against the timeline first`);
  }
  return resolved.value;
}

export type DeriveOptions = {
  readonly ffmpeg: { readonly path: string; readonly version: string };
  readonly ffprobe: string;
  readonly timeoutMs: number;
  /** The capture's timeline and master facts that event anchors resolve against. */
  readonly timing?: TimingContext;
};

function derivativeError(derivative: DerivativeSpec, reason: string, details: Record<string, unknown> = {}): CappyError {
  return cappyError("DERIVATIVE_FAILED", `derivative "${derivative.role}" failed: ${reason}`, "media.derive", {
    details: { role: derivative.role, kind: derivative.kind, ...details },
  });
}

/**
 * Produce one derivative atomically: FFmpeg writes a uniquely named temp file
 * beside the final path, the output is validated (non-zero exit, missing
 * output, empty output, and failed probes all fail), and only then is it
 * published as a managed file. The master is only ever read.
 */
export async function produceDerivative(
  derivative: DerivativeSpec,
  master: { readonly hostPath: string },
  workspace: ManagedWorkspace,
  directory: string,
  options: DeriveOptions,
): Promise<Result<Artifact & { readonly media: MediaInfo; readonly warnings: readonly string[] }>> {
  const timing: Result<ResolvedTiming> = resolveTiming(derivative, options.timing ?? { timeline: [] });
  if (!timing.ok) {
    return timing;
  }
  const extension: ".mp4" | ".jpg" | ".png" = EXTENSIONS[derivative.kind];
  const target: Result<{ path: string; hostPath: string }> = workspace.resolve(`${directory}/${derivative.role}${extension}`);
  if (!target.ok) {
    return target;
  }
  const temp: string = path.join(path.dirname(target.value.hostPath), `.${derivative.role}.${randomUUID()}.partial${extension}`);
  const discard = (): Promise<void> => unlink(temp).catch((): undefined => undefined);

  // The resolved times (and any clamping) explain most failures, so every failure carries them.
  const resolved: Readonly<Record<string, unknown>> = {
    ...(timing.value.window === undefined ? {} : { window: timing.value.window }),
    ...(timing.value.at === undefined ? {} : { at: timing.value.at }),
    ...(timing.value.warnings.length === 0 ? {} : { timingWarnings: timing.value.warnings }),
  };
  const run: RunResult = await runProcess(options.ffmpeg.path, ffmpegArguments(derivative, master.hostPath, temp, timing.value), {
    timeoutMs: options.timeoutMs,
  });
  if (run.exitCode !== 0) {
    await discard();
    return err(
      derivativeError(derivative, run.timedOut ? "FFmpeg timed out" : `FFmpeg exited with ${String(run.exitCode)}`, {
        stderr: run.stderr.slice(-800),
        ...resolved,
      }),
    );
  }
  const produced: Stats | undefined = await stat(temp).catch((): undefined => undefined);
  if (produced === undefined || produced.size === 0) {
    await discard();
    return err(
      derivativeError(derivative, produced === undefined ? "FFmpeg produced no output" : "FFmpeg produced an empty file", resolved),
    );
  }
  const media: Result<MediaInfo> = await probeMedia(options.ffprobe, temp, { timeoutMs: options.timeoutMs });
  if (!media.ok) {
    await discard();
    return err(derivativeError(derivative, "the output is not valid media", { probe: media.error.message, ...resolved }));
  }
  const published: Result<ManagedFile> = await workspace.publishFile(temp, target.value.path, { move: true, role: derivative.role });
  if (!published.ok) {
    await discard();
    return published;
  }
  return ok({
    role: derivative.role,
    path: published.value.path,
    ownership: "managed",
    mediaType: MEDIA_TYPES[derivative.kind],
    bytes: published.value.entry.bytes,
    sha256: published.value.entry.sha256,
    source: { tool: "ffmpeg", version: options.ffmpeg.version },
    ...(media.value.durationMs === undefined || derivative.kind === "thumbnail" || derivative.kind === "still"
      ? {}
      : { durationMs: media.value.durationMs }),
    ...(media.value.width === undefined ? {} : { width: media.value.width }),
    ...(media.value.height === undefined ? {} : { height: media.value.height }),
    ...(timing.value.window === undefined ? {} : { window: timing.value.window }),
    ...(timing.value.at === undefined ? {} : { at: timing.value.at }),
    media: media.value,
    warnings: timing.value.warnings,
  });
}
