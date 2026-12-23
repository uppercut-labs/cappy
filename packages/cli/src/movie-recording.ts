import {
  type Artifact,
  type CappyError,
  type MovieLaunch,
  type MovieRecorderConfig,
  type Result,
  cappyError,
  err,
  missingCapabilities,
  newId,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import type { AdapterConnection, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
import {
  type CaptureRecording,
  type CompletedOperation,
  type RecordedMaster,
  type RecordingFailed,
  missingRecording,
} from "./capture-recording.js";
import type { RunningCapture } from "./capture-report.js";
import { ffmpegOf } from "./capture-setup.js";
import {
  MOVIE_EXIT_GRACE_MS,
  type MovieCapture,
  type MovieMaster,
  type MovieTimeline,
  type OperationFrames,
  discardMovieFrames,
  movieTimeline,
  operationFrames,
  prepareMovieCapture,
  produceMovieMaster,
} from "./movie.js";

/**
 * A capture whose game renders its own frames offline. The game writes frames
 * from its launch, so there is no recording to start or stop: the master is
 * made afterwards from the frames the adapter reports.
 */
export class MovieCaptureRecording implements CaptureRecording {
  readonly exitGraceMs: number = MOVIE_EXIT_GRACE_MS;
  private movie: MovieCapture | undefined;

  constructor(
    private readonly capture: RunningCapture,
    private readonly config: MovieRecorderConfig,
  ) {}

  async prepareLaunch(): Promise<Result<MovieLaunch>> {
    const { setup, progress }: RunningCapture = this.capture;
    const prepared: Result<MovieCapture> = await prepareMovieCapture(setup.workspace, progress.directory, this.config);
    if (prepared.kind === "failed") {
      return prepared;
    }
    this.movie = prepared.value;
    return ok(prepared.value.launch);
  }

  /** The master is trimmed to the frames the adapter reports, so it needs a frame_exact adapter. */
  adapterProblem(connection: AdapterConnection): CappyError | undefined {
    if (missingCapabilities(connection.capabilities, ["frame_exact"]).length === 0) {
      return undefined;
    }
    return cappyError(
      "CAPABILITY_MISSING",
      "the movie recorder needs an adapter that reports frames (frame_exact); is the game rendering offline?",
      this.capture.command,
      {
        details: { missing: ["frame_exact"], advertised: connection.capabilities },
        retryable: false,
      },
    );
  }

  async start(): Promise<Result<void>> {
    return ok(undefined);
  }

  async shown(): Promise<void> {
    // Every frame of this recorder is the game's own.
  }

  announcement(take: number): string {
    return `Rendering ${this.capture.progress.captureId} (take ${take}) at ${this.config.fps} fps, offline. Ctrl+C cancels.\n`;
  }

  failed(): Promise<RecordingFailed> {
    return new Promise<never>((): void => undefined);
  }

  async judge(outcome: Result<OperationOutcome>): Promise<Result<OperationOutcome>> {
    return outcome;
  }

  async finish(operation: CompletedOperation, closeGame: () => Promise<void>): Promise<Result<RecordedMaster>> {
    const { context, command, setup, job, progress }: RunningCapture = this.capture;
    if (this.movie === undefined) {
      return err(missingRecording(command));
    }
    const frames: Result<OperationFrames> = operationFrames(operation.startedFrame, operation.completedFrame, command);
    if (frames.kind === "failed") {
      return frames;
    }
    // The game quits once Cappy disconnects; waiting lets it finish writing its frames and audio.
    await closeGame();
    const { fps }: MovieRecorderConfig = this.config;
    const placed: MovieTimeline = movieTimeline(progress.events, frames.value, fps, operation.label, context.correlationId, (): string =>
      newId("evt"),
    );
    progress.timeline = placed.timeline;
    setup.warnings.push(...placed.warnings);
    progress.sync = { reference: "movie_frames", adapterOffsetMs: 0, uncertaintyMs: 0, fps };
    setup.log.record("movie.frames", { start: frames.value.start, end: frames.value.end });

    job.to("processing");
    const produced: Result<MovieMaster> = await produceMovieMaster(
      this.movie,
      frames.value,
      setup.workspace,
      progress.directory,
      { ffmpeg: ffmpegOf(setup.tools), ffprobe: setup.tools.ffprobe },
      setup.config.timeouts.processMs,
    );
    if (produced.kind === "failed") {
      progress.checks.push({ name: "movie.master", passed: false, detail: produced.error.message });
      return produced;
    }
    const { artifacts, movie, checks, warnings, durationMs }: MovieMaster = produced.value;
    const master: Artifact | undefined = artifacts[0];
    if (master === undefined) {
      return err(cappyError("INTERNAL_ERROR", "the movie recorder produced no master", command));
    }
    progress.movie = movie;
    progress.artifacts.push(...artifacts);
    progress.checks.push(...checks);
    setup.warnings.push(...warnings);
    setup.log.record("master.published", { path: master.path, bytes: master.bytes, sha256: master.sha256, frames: movie.frameCount });
    return ok({ artifact: master, durationMs });
  }

  async abandon(): Promise<void> {
    // The game is the recorder, and it is closed on every exit path.
  }

  async close(): Promise<void> {
    if (this.movie !== undefined) {
      await discardMovieFrames(this.capture.setup.workspace, this.capture.progress.directory);
    }
  }
}
