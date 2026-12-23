import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type CapabilitySet, capabilitySetSchema } from "./capabilities.js";
import { type TimelineDiffEntry, timelineDiffEntrySchema } from "./timeline.js";

/*
 * Engine-neutral domain contracts. Vocabulary follows Context.md: Project,
 * Scenario, Session, Replay, Capture Job, Take, Timeline Event, Master,
 * Derivative, Artifact Manifest, and Managed Artifact.
 */

const nonEmpty: z.ZodString = z.string().min(1);
const isoTimestamp: z.ZodISODateTime = z.iso.datetime({ offset: true });
export const sha256Schema: z.ZodString = z.string().regex(/^[a-f0-9]{64}$/, "expected a lowercase hex SHA-256 digest");

export function newId(prefix: "ses" | "cap" | "cmp" | "evt" | "job"): string {
  return `${prefix}_${randomUUID()}`;
}

// ---------------------------------------------------------------------------
// Project and adapter identity

export type Project = {
  readonly id: string;
  readonly name: string;
  /** Absolute project directory containing `cappy.config.json`. */
  readonly rootDir: string;
};

export const adapterIdentitySchema = z.strictObject({
  name: nonEmpty,
  version: nonEmpty,
});
export type AdapterIdentity = z.output<typeof adapterIdentitySchema>;

// ---------------------------------------------------------------------------
// Scenario

export const PARAMETER_TYPES = ["string", "number", "integer", "boolean"] as const;

export const scenarioParameterSchema = z.strictObject({
  type: z.enum(PARAMETER_TYPES),
  description: z.string().optional(),
  required: z.boolean().default(false),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  enum: z
    .array(z.union([z.string(), z.number()]))
    .min(1)
    .optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});

export const scenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,127}$/, "scenario IDs are stable lowercase identifiers"),
  name: nonEmpty,
  parameters: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), scenarioParameterSchema).default({}),
  requiredCapabilities: capabilitySetSchema.default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Scenario = z.output<typeof scenarioSchema>;

export const scenarioParametersSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export type ScenarioParameters = z.output<typeof scenarioParametersSchema>;

// ---------------------------------------------------------------------------
// Timeline Event

export const timelineEventSchema = z.strictObject({
  id: nonEmpty,
  /** `cappy` for controller lifecycle events, `adapter` for game events. */
  source: z.enum(["cappy", "adapter"]),
  /** Receipt order assigned by Cappy. */
  seq: z.int().nonnegative(),
  /** Session-relative monotonic milliseconds. */
  t: z.number().nonnegative(),
  type: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/),
  durationMs: z.number().nonnegative().optional(),
  payload: z.unknown().optional(),
  /**
   * The video frame that first shows the event, when frames are exact: on a
   * capture's master, the master's frame index (movie recorder); in an
   * adapter's own events, the adapter's frame counter.
   */
  frame: z.int().nonnegative().optional(),
  correlationId: nonEmpty.optional(),
});
export type TimelineEvent = z.output<typeof timelineEventSchema>;

// ---------------------------------------------------------------------------
// Session and Replay

/** Cappy-owned envelope around an adapter-owned, opaque replay payload. */
export const replayEnvelopeSchema = z.strictObject({
  /** Payload location relative to the managed root. */
  path: nonEmpty,
  bytes: z.int().nonnegative(),
  sha256: sha256Schema,
  /** Adapter-declared format label; Cappy never interprets the payload. */
  format: nonEmpty.optional(),
  requiredCapabilities: capabilitySetSchema.default([]),
});
export type ReplayEnvelope = z.output<typeof replayEnvelopeSchema>;

export const SESSION_SCHEMA_VERSION = 2 as const;

/** An authored scenario, with the parameters it ran with. */
type ScenarioOrigin = { readonly kind: "scenario"; readonly id: string; readonly parameters: ScenarioParameters };
/** The developer played, with `cappy record`. */
type FreeformOrigin = { readonly kind: "freeform" };
export type SessionOrigin = ScenarioOrigin | FreeformOrigin;

/** Its command is still running, or was interrupted before it could record how the session ended. */
type ActiveState = { readonly kind: "active" };
/** Only a completed session can hold a replay. A scenario session, or one from an adapter without replay, has none. */
type CompletedState = { readonly kind: "completed"; readonly endedAt: string; readonly replay?: ReplayEnvelope };
type FailedState = { readonly kind: "failed"; readonly endedAt: string };
type CancelledState = { readonly kind: "cancelled"; readonly endedAt: string };
export type SessionState = ActiveState | CompletedState | FailedState | CancelledState;

/** One gameplay execution under Cappy, as `session.json` stores it. */
export type Session = {
  readonly schemaVersion: typeof SESSION_SCHEMA_VERSION;
  readonly id: string;
  readonly projectId: string;
  readonly origin: SessionOrigin;
  readonly startedAt: string;
  readonly state: SessionState;
  readonly adapter: AdapterIdentity;
  readonly gameBuild?: string;
  readonly capabilities: CapabilitySet;
  readonly correlationId: string;
};

const sessionOriginSchema: z.ZodType<SessionOrigin> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("scenario"), id: nonEmpty, parameters: scenarioParametersSchema }),
  z.strictObject({ kind: z.literal("freeform") }),
]);

const sessionStateSchema: z.ZodType<SessionState> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("active") }),
  z.strictObject({ kind: z.literal("completed"), endedAt: isoTimestamp, replay: replayEnvelopeSchema.exactOptional() }),
  z.strictObject({ kind: z.literal("failed"), endedAt: isoTimestamp }),
  z.strictObject({ kind: z.literal("cancelled"), endedAt: isoTimestamp }),
]);

/** The session Cappy writes. `parseStoredSession` also reads the version 1 files of Cappy 1.x. */
export const sessionSchema: z.ZodType<Session> = z.strictObject({
  schemaVersion: z.literal(SESSION_SCHEMA_VERSION),
  id: nonEmpty,
  projectId: nonEmpty,
  origin: sessionOriginSchema,
  startedAt: isoTimestamp,
  state: sessionStateSchema,
  adapter: adapterIdentitySchema,
  gameBuild: nonEmpty.exactOptional(),
  capabilities: capabilitySetSchema,
  correlationId: nonEmpty,
});

// ---------------------------------------------------------------------------
// Capture Job

export const CAPTURE_JOB_STATES = [
  "created",
  "preflighting",
  "preparing_game",
  "ready",
  "recording",
  "finalizing",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type CaptureJobState = (typeof CAPTURE_JOB_STATES)[number];

const FORWARD: Readonly<Partial<Record<CaptureJobState, CaptureJobState>>> = {
  created: "preflighting",
  preflighting: "preparing_game",
  preparing_game: "ready",
  ready: "recording",
  recording: "finalizing",
  finalizing: "processing",
  processing: "succeeded",
};

export const TERMINAL_JOB_STATES: readonly CaptureJobState[] = ["succeeded", "failed", "cancelled"];

/**
 * States a user may cancel from. Once recording has stopped (`finalizing`,
 * `processing`) the job runs to success or failure so a verified master is
 * never abandoned half-processed.
 */
export const CANCELLABLE_JOB_STATES: readonly CaptureJobState[] = ["created", "preflighting", "preparing_game", "ready", "recording"];

export function isTerminalJobState(state: CaptureJobState): boolean {
  return TERMINAL_JOB_STATES.includes(state);
}

export function canTransition(from: CaptureJobState, to: CaptureJobState): boolean {
  if (isTerminalJobState(from)) {
    return false;
  }
  if (to === "failed") {
    return true;
  }
  if (to === "cancelled") {
    return CANCELLABLE_JOB_STATES.includes(from);
  }
  return FORWARD[from] === to;
}

export const captureSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("scenario"), scenarioId: nonEmpty, parameters: scenarioParametersSchema.default({}) }),
  z.strictObject({ kind: z.literal("replay"), sessionId: nonEmpty }),
]);
export type CaptureSource = z.output<typeof captureSourceSchema>;

export const captureJobSchema = z.strictObject({
  id: nonEmpty,
  correlationId: nonEmpty,
  projectId: nonEmpty,
  source: captureSourceSchema,
  preset: nonEmpty,
  take: z.int().positive(),
  state: z.enum(CAPTURE_JOB_STATES),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type CaptureJob = z.output<typeof captureJobSchema>;

// ---------------------------------------------------------------------------
// Artifact

export const OWNERSHIP_CLASSES = ["managed", "imported", "external"] as const;
export type Ownership = (typeof OWNERSHIP_CLASSES)[number];

export const artifactSchema = z.strictObject({
  /** For example `master`, `replay`, `timeline`, or a derivative role. */
  role: nonEmpty,
  /** Relative to the managed root where possible. */
  path: nonEmpty,
  ownership: z.enum(OWNERSHIP_CLASSES),
  mediaType: nonEmpty,
  bytes: z.int().nonnegative(),
  sha256: sha256Schema,
  source: z.strictObject({ tool: nonEmpty, version: nonEmpty.optional() }),
  durationMs: z.number().nonnegative().optional(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  /** A clip's resolved window on the master, with the anchoring events' IDs. */
  window: z
    .strictObject({
      startMs: z.number().nonnegative(),
      endMs: z.number().nonnegative(),
      startEventId: nonEmpty.optional(),
      endEventId: nonEmpty.optional(),
    })
    .optional(),
  /** A still's or thumbnail's resolved frame time on the master, with the anchoring event's ID. */
  at: z.strictObject({ ms: z.number().nonnegative(), eventId: nonEmpty.optional() }).optional(),
});
export type Artifact = z.output<typeof artifactSchema>;

// ---------------------------------------------------------------------------
// Artifact Manifest

export const MANIFEST_SCHEMA_VERSION = 1 as const;

/**
 * How timeline times map onto the master. With OBS (`obs_recording_confirmed`),
 * times are milliseconds from the moment OBS confirmed recording; adapter
 * events are shifted by `adapterOffsetMs`, and the true start lies up to
 * `uncertaintyMs` earlier. With the movie recorder (`movie_frames`), the
 * master's first frame is the operation's time zero and frame n starts at
 * n * 1000 / fps ms, so the offset and uncertainty are 0. With the window
 * recorder (`window_first_frame`), times are milliseconds from the master's
 * first frame, and the true time lies within `uncertaintyMs` either way.
 */
export const captureSyncSchema = z.strictObject({
  reference: z.enum(["obs_recording_confirmed", "movie_frames", "window_first_frame"]),
  adapterOffsetMs: z.number().nonnegative(),
  uncertaintyMs: z.number().nonnegative(),
  /** movie_frames and window_first_frame: the master's frame rate. */
  fps: z.number().positive().optional(),
});

/**
 * A movie-recorder master (SPEC 12.1): which of the game's frames it holds,
 * and the SHA-256 of each frame's decoded pixels, so two renders can be
 * compared frame by frame.
 */
export const movieRecordingSchema = z.strictObject({
  fps: z.int().positive(),
  /** The game's movie frames in the master: [start, end), from the adapter's started and completed. */
  sourceFrames: z.strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() }),
  frameCount: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive(),
  /** Whether the master carries the game's trimmed audio. */
  audio: z.boolean(),
  frameHashes: z.strictObject({
    algorithm: z.literal("sha256"),
    /** The hashed bytes: each frame decoded to 8-bit RGBA, row by row. */
    pixelFormat: z.literal("rgba"),
    frames: z.array(sha256Schema),
  }),
});
export type MovieRecording = z.output<typeof movieRecordingSchema>;

/**
 * The finished-video check of a capture's master (SPEC 30): each check's
 * verdict with what was measured, so a reader sees how close it came.
 * `warning` is a problem that did not fail the capture; `skipped` is the frozen
 * check of a master already failed as black.
 */
export const videoCheckSchema = z.strictObject({
  black: z.strictObject({
    verdict: z.enum(["passed", "failed", "off"]),
    /** How long the picture is black, in total. */
    blackMs: z.number().nonnegative(),
    /** How long the picture lasts. */
    durationMs: z.number().nonnegative(),
    /** How long the picture stays black once the scenario or replay has started; absent when it was not black by then. */
    blackAtStartMs: z.number().positive().optional(),
  }),
  frozen: z.strictObject({
    verdict: z.enum(["passed", "failed", "warning", "skipped", "off"]),
    /** The longest stretch without a change in the picture; 0 when none reached 100 ms. */
    longestMs: z.number().nonnegative(),
    maxMs: z.int().positive().optional(),
  }),
  sound: z.strictObject({
    verdict: z.enum(["passed", "failed", "warning", "off"]),
    tracks: z.int().nonnegative(),
    /** The loudest track's peak and mean, in dBFS; absent without any audio sample. */
    peakDb: z.number().optional(),
    meanDb: z.number().optional(),
    /** A peak at or below this is silence. */
    silentAtDb: z.number(),
  }),
});
export type VideoCheck = z.output<typeof videoCheckSchema>;

const toolVersionSchema = z.strictObject({ version: nonEmpty }).catchall(z.unknown());

export const verificationCheckSchema = z.strictObject({
  name: nonEmpty,
  passed: z.boolean(),
  detail: z.string().optional(),
});
type VerificationCheck = z.output<typeof verificationCheckSchema>;

const manifestFieldsSchema = z.strictObject({
  manifestVersion: z.literal(MANIFEST_SCHEMA_VERSION),
  status: z.enum(["succeeded", "failed", "cancelled"]),
  identity: z.strictObject({
    captureId: nonEmpty,
    sessionId: nonEmpty,
    take: z.int().positive(),
    project: z.strictObject({ id: nonEmpty, name: nonEmpty }),
    source: captureSourceSchema,
    correlationId: nonEmpty,
    /** The presentation requested from the adapter (speed, camera), when the preset set one. */
    presentation: z.record(z.string(), z.unknown()).optional(),
  }),
  build: z.strictObject({
    cappyVersion: nonEmpty,
    /** The configured build launched with `--build`, when one was named. */
    name: nonEmpty.optional(),
    adapter: adapterIdentitySchema,
    gameBuild: nonEmpty.optional(),
    protocolVersion: nonEmpty,
    capabilities: capabilitySetSchema,
  }),
  timing: z.strictObject({
    startedAt: isoTimestamp,
    endedAt: isoTimestamp,
    monotonic: z.strictObject({ startMs: z.number(), endMs: z.number() }).optional(),
    sync: captureSyncSchema.optional(),
    timeline: z.union([z.array(timelineEventSchema), z.strictObject({ path: nonEmpty, sha256: sha256Schema })]),
  }),
  tooling: z.strictObject({
    obs: toolVersionSchema.optional(),
    /** The window recorder, with the window it recorded. */
    window: toolVersionSchema.optional(),
    ffmpeg: toolVersionSchema.optional(),
    ffprobe: toolVersionSchema.optional(),
    preset: z.strictObject({ name: nonEmpty, fingerprint: sha256Schema }),
  }),
  artifacts: z.array(artifactSchema),
  /** Present when the movie recorder made the master. */
  movie: movieRecordingSchema.optional(),
  /** Present when the finished-video check ran on the master. */
  videoCheck: videoCheckSchema.optional(),
  result: z.strictObject({
    warnings: z.array(z.string()).default([]),
    checks: z.array(verificationCheckSchema),
    error: z.strictObject({ code: nonEmpty, message: nonEmpty }).optional(),
  }),
});
type ManifestFields = z.output<typeof manifestFieldsSchema>;

/** What a manifest must record, given its status. */
function refineManifest(manifest: ManifestFields, ctx: z.RefinementCtx<ManifestFields>): void {
  if (manifest.movie !== undefined && manifest.movie.frameHashes.frames.length !== manifest.movie.frameCount) {
    ctx.addIssue({ code: "custom", path: ["movie", "frameHashes"], message: "a movie master needs one frame hash per frame" });
  }
  if (manifest.status !== "succeeded") {
    if (manifest.result.error === undefined) {
      ctx.addIssue({ code: "custom", path: ["result", "error"], message: "non-successful manifests must record their error" });
    }
    return;
  }
  // A successful manifest must be unambiguous evidence.
  if (manifest.result.error !== undefined) {
    ctx.addIssue({ code: "custom", path: ["result", "error"], message: "successful manifests cannot carry an error" });
  }
  if (manifest.result.checks.length === 0 || manifest.result.checks.some((check: VerificationCheck): boolean => !check.passed)) {
    ctx.addIssue({ code: "custom", path: ["result", "checks"], message: "successful manifests require every check to pass" });
  }
  if (!manifest.artifacts.some((artifact: Artifact): boolean => artifact.role === "master")) {
    ctx.addIssue({ code: "custom", path: ["artifacts"], message: "successful manifests require a master artifact" });
  }
  if (
    manifest.videoCheck !== undefined &&
    Object.values(manifest.videoCheck).some((entry: VideoCheck[keyof VideoCheck]): boolean => entry.verdict === "failed")
  ) {
    ctx.addIssue({ code: "custom", path: ["videoCheck"], message: "successful manifests cannot carry a failed video check" });
  }
}

export const manifestSchema = manifestFieldsSchema.superRefine(refineManifest);
export type ArtifactManifest = z.output<typeof manifestSchema>;

// ---------------------------------------------------------------------------
// Comparison Manifest

/** Version 2 (post-V1) replaced the single `threshold` with `gates` and `failedGates`. */
export const COMPARISON_MANIFEST_VERSION = 2 as const;
export const COMPARISON_STATUSES = ["succeeded", "regressed", "failed"] as const;
export type ComparisonStatus = (typeof COMPARISON_STATUSES)[number];

/** Pass/fail conditions a comparison can be asked to meet (SPEC 11.8), in evaluation order. */
export const GATE_NAMES = ["minSsim", "minFrameSsim", "maxDriftMs", "requireSameEvents"] as const;
export type GateName = (typeof GATE_NAMES)[number];

export const comparisonGatesSchema = z.strictObject({
  /** The mean SSIM must be at least this. */
  minSsim: z.number().min(0).max(1).optional(),
  /** Every frame's SSIM must be at least this. */
  minFrameSsim: z.number().min(0).max(1).optional(),
  /** No matched adapter event may drift more than this many milliseconds either way. */
  maxDriftMs: z.number().nonnegative().optional(),
  /** Every adapter event type must occur equally often in A and B. */
  requireSameEvents: z.literal(true).optional(),
});
export type ComparisonGates = z.output<typeof comparisonGatesSchema>;

/** The scores the gates are judged on. */
type GatedScores = {
  readonly ssim: {
    readonly mean: number;
    readonly min: number;
  };
};

/** The gates a completed comparison fails, in GATE_NAMES order. */
export function evaluateGates(gates: ComparisonGates, scores: GatedScores, timelineDiff: readonly TimelineDiffEntry[]): GateName[] {
  const largestDrift: number = Math.max(0, ...timelineDiff.map((entry: TimelineDiffEntry): number => Math.abs(entry.maxDriftMs ?? 0)));
  const failed: Readonly<Record<GateName, boolean>> = {
    minSsim: gates.minSsim !== undefined && scores.ssim.mean < gates.minSsim,
    minFrameSsim: gates.minFrameSsim !== undefined && scores.ssim.min < gates.minFrameSsim,
    maxDriftMs: gates.maxDriftMs !== undefined && largestDrift > gates.maxDriftMs,
    requireSameEvents:
      gates.requireSameEvents === true && timelineDiff.some((entry: TimelineDiffEntry): boolean => entry.countA !== entry.countB),
  };
  return GATE_NAMES.filter((name: GateName): boolean => failed[name]);
}

const comparedCaptureSchema = z.strictObject({
  captureId: nonEmpty,
  take: z.int().positive(),
  gameBuild: nonEmpty.optional(),
  master: z.strictObject({ path: nonEmpty, sha256: sha256Schema }),
  /** The operation start event's time on this capture's master, in milliseconds. */
  alignedStartMs: z.number().nonnegative(),
});

const comparisonFieldsSchema = z.strictObject({
  comparisonVersion: z.literal(COMPARISON_MANIFEST_VERSION),
  status: z.enum(COMPARISON_STATUSES),
  identity: z.strictObject({
    comparisonId: nonEmpty,
    project: z.strictObject({ id: nonEmpty, name: nonEmpty }),
    /** The source both captures share. */
    source: captureSourceSchema,
    correlationId: nonEmpty,
  }),
  createdAt: isoTimestamp,
  /** The reference capture. */
  a: comparedCaptureSchema,
  /** The capture compared against the reference. */
  b: comparedCaptureSchema,
  alignment: z.strictObject({ event: nonEmpty, spanMs: z.number().positive() }),
  normalization: z
    .strictObject({ width: z.int().positive(), height: z.int().positive(), frameRate: z.number().positive(), scaledB: z.boolean() })
    .optional(),
  scores: z
    .strictObject({
      frames: z.int().positive(),
      ssim: z.strictObject({ mean: z.number().min(0).max(1), min: z.number().min(0).max(1), minAtMs: z.number().nonnegative() }),
      /** Over frames with a finite PSNR; null when every frame is identical. */
      psnr: z.strictObject({ mean: z.number().nullable(), min: z.number().nullable() }),
    })
    .optional(),
  /** The gates that were given; empty when the comparison is informational. */
  gates: comparisonGatesSchema.default({}),
  /** The gates a completed comparison failed; any makes it `regressed`. */
  failedGates: z.array(z.enum(GATE_NAMES)).optional(),
  /** The lowest-SSIM frames, at least a second apart, lowest first. */
  worstFrames: z
    .array(
      z.strictObject({
        rank: z.int().positive(),
        tMs: z.number().nonnegative(),
        ssim: z.number().min(0).max(1),
        a: nonEmpty,
        b: nonEmpty,
        diff: nonEmpty,
      }),
    )
    .optional(),
  /** Adapter events compared by type and occurrence. Informational only. */
  timelineDiff: z.array(timelineDiffEntrySchema).optional(),
  artifacts: z.array(artifactSchema),
  tooling: z.strictObject({ ffmpeg: toolVersionSchema, ffprobe: toolVersionSchema }),
  result: z.strictObject({
    warnings: z.array(z.string()).default([]),
    checks: z.array(verificationCheckSchema),
    error: z.strictObject({ code: nonEmpty, message: nonEmpty }).optional(),
  }),
});
type ComparisonFields = z.output<typeof comparisonFieldsSchema>;

/** What a comparison manifest must record, given its status. */
function refineComparison(manifest: ComparisonFields, ctx: z.RefinementCtx<ComparisonFields>): void {
  if (manifest.status === "failed") {
    if (manifest.result.error === undefined) {
      ctx.addIssue({ code: "custom", path: ["result", "error"], message: "failed comparisons must record their error" });
    }
    return;
  }
  // A completed comparison must be unambiguous evidence.
  if (manifest.result.error !== undefined) {
    ctx.addIssue({ code: "custom", path: ["result", "error"], message: "completed comparisons cannot carry an error" });
  }
  if (
    manifest.scores === undefined ||
    manifest.normalization === undefined ||
    manifest.worstFrames === undefined ||
    manifest.timelineDiff === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["scores"],
      message: "completed comparisons require scores, normalization, worst frames, and a timeline diff",
    });
    return;
  }
  if (manifest.result.checks.length === 0 || manifest.result.checks.some((check: VerificationCheck): boolean => !check.passed)) {
    ctx.addIssue({ code: "custom", path: ["result", "checks"], message: "completed comparisons require every check to pass" });
  }
  // The verdict must follow from the recorded gates, scores, and timeline diff.
  const failed: readonly GateName[] = evaluateGates(manifest.gates, manifest.scores, manifest.timelineDiff);
  if (JSON.stringify(failed) !== JSON.stringify(manifest.failedGates ?? [])) {
    ctx.addIssue({
      code: "custom",
      path: ["failedGates"],
      message: `the failed gates must be exactly those the recorded results fail (${failed.join(", ") || "none"})`,
    });
  }
  if (failed.length > 0 !== (manifest.status === "regressed")) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "a comparison is regressed exactly when it fails a gate" });
  }
}

export const comparisonManifestSchema = comparisonFieldsSchema.superRefine(refineComparison);
export type ComparisonManifest = z.output<typeof comparisonManifestSchema>;

// ---------------------------------------------------------------------------
// Timeline Export (SPEC 11.10)

export const TIMELINE_EXPORT_VERSION = 1 as const;

export const timelineExportSchema = z.strictObject({
  timelineExportVersion: z.literal(TIMELINE_EXPORT_VERSION),
  source: z.strictObject({ kind: z.enum(["capture", "session"]), id: nonEmpty }),
  /** `master`: milliseconds on the capture's video; `session`: milliseconds since the session's operation started. */
  clock: z.enum(["master", "session"]),
  sync: captureSyncSchema.optional(),
  events: z.array(timelineEventSchema),
});
export type TimelineExport = z.output<typeof timelineExportSchema>;
