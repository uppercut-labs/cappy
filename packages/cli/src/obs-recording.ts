import { performance } from "node:perf_hooks";
import { type Artifact, type CappyError, type Result, err, newId, ok } from "@uppercut-labs/cappy-internal-core";
import type { MediaInfo } from "@uppercut-labs/cappy-internal-media";
import type { ObsRecorder, RecordingStarted } from "@uppercut-labs/cappy-internal-obs";
import type { AdapterOperation, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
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
import { type PartialMaster, collectMaster, endPartialRecording, isPictureError, publishMaster } from "./capture.js";
import { type PlacedTimeline, realTimeTimeline } from "./timeline-clock.js";

/** A capture recorded by OBS in real time, from a confirmed start to a confirmed stop. */
export class ObsCaptureRecording implements CaptureRecording {
  readonly exitGraceMs: undefined = undefined;
  private started: RecordingStarted | undefined;
  /** When OBS confirmed the start, on Cappy's monotonic clock: time zero of the master. */
  private confirmedAt: number = 0;

  constructor(
    private readonly capture: RunningCapture,
    private readonly obs: ObsRecorder,
  ) {}

  async prepareLaunch(): Promise<Result<undefined>> {
    return ok(undefined);
  }

  adapterProblem(): undefined {
    return undefined;
  }

  async start(operation: AdapterOperation): Promise<Result<void>> {
    const { setup, progress }: RunningCapture = this.capture;
    const started: Result<RecordingStarted> = await this.obs.start(this.timeoutMs);
    if (started.kind === "failed") {
      await operation.cancel("OBS did not start recording");
      return started;
    }
    this.started = started.value;
    progress.checks.push({ name: "obs.recording.started", passed: true });
    setup.log.record("recording.started", {
      requestedAt: started.value.requestedAt.toISOString(),
      confirmedAt: started.value.confirmedAt.toISOString(),
    });
    this.confirmedAt = performance.now();
    return ok(undefined);
  }

  shown(): Promise<void> {
    return this.obs.shown;
  }

  announcement(take: number): string {
    return `Recording ${this.capture.progress.captureId} (take ${take}). Ctrl+C cancels.\n`;
  }

  failed(): Promise<RecordingFailed> {
    return this.obs.failed.then((error: CappyError): RecordingFailed => ({
      kind: "recording-failed",
      error,
      reason: isPictureError(error) ? error.message : "OBS disconnected",
    }));
  }

  /** Fails a capture whose window never appeared. A recording with a wrong picture is kept to look at. */
  async judge(outcome: Result<OperationOutcome>): Promise<Result<OperationOutcome>> {
    const { setup, progress }: RunningCapture = this.capture;
    const missingWindow: CappyError | undefined = outcome.kind === "succeeded" ? this.obs.missingWindow() : undefined;
    const judged: Result<OperationOutcome> = missingWindow === undefined ? outcome : err(missingWindow);
    progress.checks.push(...this.obs.checks);
    if (judged.kind === "failed" && this.started !== undefined && isPictureError(judged.error)) {
      const kept: Result<Artifact> = await collectMaster(this.obs, this.started, setup.workspace, progress.directory, this.timeoutMs);
      if (kept.kind === "succeeded") {
        progress.artifacts.push(kept.value);
        setup.log.record("master.kept", { path: kept.value.path, code: judged.error.code });
      }
    }
    return judged;
  }

  async finish(operation: CompletedOperation): Promise<Result<RecordedMaster>> {
    const { context, command, setup, job, progress }: RunningCapture = this.capture;
    if (this.started === undefined) {
      return err(missingRecording(command));
    }
    const stopped: Result<string> = await this.obs.stop(this.timeoutMs);
    if (stopped.kind === "failed") {
      return stopped;
    }
    setup.warnings.push(...this.obs.takeWarnings());
    const recordingStopped: number = performance.now();
    setup.log.record("recording.stopped", { outputPath: stopped.value });

    const placed: PlacedTimeline = realTimeTimeline(
      progress.events,
      {
        masterStarted: this.confirmedAt,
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
      reference: "obs_recording_confirmed",
      adapterOffsetMs: placed.adapterOffsetMs,
      uncertaintyMs: Math.max(0, this.started.confirmedAt.getTime() - this.started.requestedAt.getTime()),
    };

    const published: Result<Artifact> = await publishMaster(
      stopped.value,
      this.started,
      this.obs.obsVersion,
      setup.workspace,
      progress.directory,
      this.timeoutMs,
    );
    if (published.kind === "failed") {
      return published;
    }
    const { path, bytes, sha256 }: Artifact = published.value;
    progress.checks.push({ name: "obs.recording.stopped", passed: true }, { name: "master.file", passed: true });
    setup.log.record("master.published", { path, bytes, sha256 });

    job.to("processing");
    const probed: Result<MediaInfo> = await probeMaster(this.capture, published.value);
    if (probed.kind === "failed") {
      return probed;
    }
    const { durationMs, width, height }: MediaInfo = probed.value;
    const master: Artifact = {
      ...published.value,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
    };
    return ok(registerMaster(this.capture, master, probed.value));
  }

  async abandon(): Promise<void> {
    const { setup, progress }: RunningCapture = this.capture;
    const { master, warnings }: PartialMaster = await endPartialRecording(this.obs, setup.workspace, progress.directory, this.timeoutMs);
    setup.warnings.push(...warnings);
    if (master !== undefined) {
      progress.artifacts.push(master);
      setup.log.record("recording.ended", { path: master.path, bytes: master.bytes });
    }
  }

  async close(): Promise<void> {
    await this.obs.close();
  }

  private get timeoutMs(): number {
    return this.capture.setup.config.timeouts.obsMs;
  }
}
