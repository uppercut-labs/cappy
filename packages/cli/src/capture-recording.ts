import { type Artifact, type CappyError, type MovieLaunch, type Result, cappyError } from "@uppercut-labs/cappy-internal-core";
import { type MediaInfo, probeMedia } from "@uppercut-labs/cappy-internal-media";
import type { AdapterConnection, AdapterOperation, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
import type { CapturePlan, RunningCapture } from "./capture-report.js";
import type { Interrupts } from "./context.js";
import type { GameSession } from "./game.js";

/** An operation that completed, with its start and end on Cappy's monotonic clock. */
export type CompletedOperation = {
  readonly label: CapturePlan["label"];
  readonly startedAt: number;
  readonly endedAt: number;
  /** The operation's frames, as a frame_exact adapter reports them. */
  readonly startedFrame: number | undefined;
  readonly completedFrame: number | undefined;
};

/** The recording ended on its own, so the operation can no longer be captured. */
export type RecordingFailed = {
  readonly kind: "recording-failed";
  readonly error: CappyError;
  /** What the adapter is told when the operation is cancelled for it. */
  readonly reason: string;
};

/** The registered master, before anything is made from it. */
export type RecordedMaster = {
  readonly artifact: Artifact;
  readonly durationMs: number | undefined;
};

/**
 * One capture's recording, whichever recorder makes it. The capture job calls
 * these in the order they stand here. Each adds what it learned to the
 * capture's progress, warnings and log.
 */
export interface CaptureRecording {
  /** How long the game may take to quit once Cappy disconnects; undefined is the default. */
  readonly exitGraceMs: number | undefined;
  /** Before the game launches: make ready what the game itself writes into. */
  prepareLaunch(): Promise<Result<MovieLaunch | undefined>>;
  /** Why this recorder cannot work with the connected adapter. */
  adapterProblem(connection: AdapterConnection): CappyError | undefined;
  /** Start recording a prepared operation. When that fails, the operation is cancelled. */
  start(operation: AdapterOperation, game: GameSession, interrupts: Interrupts): Promise<Result<void>>;
  /** Resolves once the operation may start: the video then shows the game. Never, when the recording fails first. */
  shown(): Promise<void>;
  /** The progress message that says a take is being recorded. */
  announcement(take: number): string;
  /** Resolves when the recording ends without being asked to; never, when it does not. */
  failed(): Promise<RecordingFailed>;
  /** Hold the operation's outcome against what the recorder saw while it ran. */
  judge(outcome: Result<OperationOutcome>): Promise<Result<OperationOutcome>>;
  /** Stop recording, put the timeline on the master's clock, and register the verified master. */
  finish(operation: CompletedOperation, closeGame: () => Promise<void>): Promise<Result<RecordedMaster>>;
  /** The capture failed or was cancelled: end a recording that still runs. Runs before the job's outcome is recorded. */
  abandon(): Promise<void>;
  /** Release the recorder and its scratch files. Runs on every exit path, after the game has closed. */
  close(): Promise<void>;
}

/** A recording asked to finish that never started: a programming error. */
export function missingRecording(command: string): CappyError {
  return cappyError("INTERNAL_ERROR", "the capture has no recorder", command);
}

/** Probe a published master. One that ffprobe refuses stays in the failed capture. */
export async function probeMaster(capture: RunningCapture, published: Artifact): Promise<Result<MediaInfo>> {
  const { setup, progress }: RunningCapture = capture;
  const file: string = setup.workspace.managed(published.path)?.hostPath ?? "";
  const probed: Result<MediaInfo> = await probeMedia(setup.tools.ffprobe.path, file, { timeoutMs: setup.config.timeouts.processMs });
  if (probed.kind === "failed") {
    progress.artifacts.push(published);
  }
  return probed;
}

/** Register a probed master with the capture. */
export function registerMaster(capture: RunningCapture, artifact: Artifact, media: MediaInfo): RecordedMaster {
  capture.progress.artifacts.push(artifact);
  capture.progress.checks.push({
    name: "master.probe",
    passed: true,
    detail: `${media.formatName}, ${media.videoCodec ?? "unknown codec"}`,
  });
  return { artifact, durationMs: media.durationMs };
}
