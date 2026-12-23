import { performance } from "node:perf_hooks";
import { type Artifact, type CappyError, type Result, err, newId, ok } from "@uppercut-labs/cappy-internal-core";
import type { MediaInfo } from "@uppercut-labs/cappy-internal-media";
import type { AdapterOperation, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
import type { WindowRecorder } from "@uppercut-labs/cappy-internal-window";
import {
  type CaptureRecording,
  type CompletedOperation,
  type RecordedMaster,
  type RecordingFailed,
  missingRecording,
  probeMaster,
  registerMaster,
} from "./capture-recording.js";
import type { RunningCapture } from "./capture-report.js";
import type { WindowCaptureRecorder } from "./capture-setup.js";
import type { Interrupts } from "./context.js";
import type { GameSession } from "./game.js";
import { discardScratch } from "./movie.js";
import { type PlacedTimeline, roundMs } from "./timeline-clock.js";
import { WINDOW_SCRATCH, collectWindowMaster, startWindowRecording, windowTimeline } from "./window-capture.js";

/** A capture of one application window, recorded in real time by the helper program. */
export class WindowCaptureRecording implements CaptureRecording {
  readonly exitGraceMs: undefined = undefined;
  /** The running recorder, until its file has been asked for. */
  private running: WindowRecorder | undefined;

  constructor(
    private readonly capture: RunningCapture,
    private readonly recorder: WindowCaptureRecorder,
  ) {}

  async prepareLaunch(): Promise<Result<undefined>> {
    return ok(undefined);
  }

  adapterProblem(): undefined {
    return undefined;
  }

  async start(operation: AdapterOperation, game: GameSession, interrupts: Interrupts): Promise<Result<void>> {
    const { setup, progress }: RunningCapture = this.capture;
    const started: Result<WindowRecorder> = await startWindowRecording(
      this.recorder.helper,
      this.recorder.config,
      setup.workspace,
      progress.directory,
      { gameGroup: game.process.pid, cancel: interrupts.cancel },
    );
    if (started.kind === "failed") {
      await operation.cancel("the window recorder did not start");
      return started;
    }
    this.running = started.value;
    progress.window = started.value.window;
    progress.checks.push({ name: "window.recording.started", passed: true });
    setup.log.record("recording.started", { window: started.value.window, uncertaintyMs: started.value.uncertaintyMs });
    return ok(undefined);
  }

  async shown(): Promise<void> {
    // Every frame of this recorder is the game's own.
  }

  announcement(take: number): string {
    return `Recording ${this.capture.progress.captureId} (take ${take}). Ctrl+C cancels.\n`;
  }

  failed(): Promise<RecordingFailed> {
    const interrupted: Promise<CappyError> = this.running?.interrupted ?? new Promise<never>((): void => undefined);
    return interrupted.then((error: CappyError): RecordingFailed => ({
      kind: "recording-failed",
      error,
      reason: "the window recording ended",
    }));
  }

  async judge(outcome: Result<OperationOutcome>): Promise<Result<OperationOutcome>> {
    return outcome;
  }

  async finish(operation: CompletedOperation): Promise<Result<RecordedMaster>> {
    const { context, command, setup, job, progress }: RunningCapture = this.capture;
    const recorder: WindowRecorder | undefined = this.running;
    if (recorder === undefined) {
      return err(missingRecording(command));
    }
    const recordingStopped: number = performance.now();
    this.running = undefined;
    const collected: Result<Artifact> = await collectWindowMaster(recorder, setup.workspace, progress.directory);
    if (collected.kind === "failed") {
      return collected;
    }
    const placed: PlacedTimeline = windowTimeline(
      progress.events,
      {
        firstFrameAt: recorder.firstFrameAt,
        operationStarted: operation.startedAt,
        operationEnded: operation.endedAt,
        recordingStopped,
      },
      operation.label,
      context.correlationId,
      (): string => newId("evt"),
    );
    progress.timeline = placed.timeline;
    progress.sync = {
      reference: "window_first_frame",
      adapterOffsetMs: placed.adapterOffsetMs,
      uncertaintyMs: roundMs(recorder.uncertaintyMs),
      fps: this.recorder.config.fps,
    };
    const { path, bytes, sha256 }: Artifact = collected.value;
    progress.checks.push({ name: "window.recording.stopped", passed: true });
    setup.log.record("master.published", { path, bytes, sha256 });

    job.to("processing");
    const probed: Result<MediaInfo> = await probeMaster(this.capture, collected.value);
    if (probed.kind === "failed") {
      return probed;
    }
    const { durationMs }: MediaInfo = probed.value;
    const master: Artifact = {
      ...collected.value,
      width: recorder.window.width,
      height: recorder.window.height,
      ...(durationMs === undefined ? {} : { durationMs }),
    };
    return ok(registerMaster(this.capture, master, probed.value));
  }

  /** What was recorded until now is a complete file; keep it for a person to look at. */
  async abandon(): Promise<void> {
    const { setup, progress }: RunningCapture = this.capture;
    if (this.running === undefined) {
      return;
    }
    const partial: Result<Artifact> = await collectWindowMaster(this.running, setup.workspace, progress.directory);
    this.running = undefined;
    if (partial.kind === "succeeded") {
      progress.artifacts.push(partial.value);
    }
    setup.log.record(
      "recording.ended",
      partial.kind === "succeeded" ? { path: partial.value.path, bytes: partial.value.bytes } : { code: partial.error.code },
    );
  }

  async close(): Promise<void> {
    await this.running?.stop();
    await discardScratch(this.capture.setup.workspace, `${this.capture.progress.directory}/${WINDOW_SCRATCH}`);
  }
}
