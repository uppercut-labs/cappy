import { performance } from "node:perf_hooks";
import {
  type ArtifactManifest,
  type CappyError,
  type CaptureSource,
  type CommandResult,
  type MovieLaunch,
  type Result,
  type StoppedProcess,
  cappyError,
  commandFailure,
  commandSuccess,
  err,
  ok,
  assertNever,
} from "@uppercut-labs/cappy-internal-core";
import type { AdapterConnection, AdapterOperation, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
import type { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { checkFinishedVideo, produceDerivatives } from "./capture-outputs.js";
import type { CaptureRecording, CompletedOperation, RecordedMaster, RecordingFailed } from "./capture-recording.js";
import {
  type CapturePlan,
  type CaptureProgress,
  type CaptureReport,
  type RunningCapture,
  captureManifest,
  captureReport,
  newProgress,
} from "./capture-report.js";
import type { CaptureRecorder, CaptureSetup, JobState } from "./capture-setup.js";
import type { CommandContext, Interrupts } from "./context.js";
import { type GameSession, launchGame } from "./game.js";
import { failureOrCancel } from "./interrupts.js";
import { nextTake, sourceKey, successfulManifests, writeManifest } from "./manifest.js";
import { MovieCaptureRecording } from "./movie-recording.js";
import { ObsCaptureRecording } from "./obs-recording.js";
import { WindowCaptureRecording } from "./window-recording.js";

/*
 * The capture job as the commands use it: `preflightCapture`, then
 * `executeCapture`. What differs between the recorders is in
 * obs-recording.ts, movie-recording.ts and window-recording.ts.
 */
export { type CapturePlan, type CaptureReport, type CaptureSync, type SessionEnding } from "./capture-report.js";
export { type CapturePrecheck, type CaptureRecorder, type CaptureSetup, JobState, preflightCapture } from "./capture-setup.js";

/** The operation settled by itself: the adapter completed or failed it, or disconnected. */
type OperationSettled = { readonly kind: "settled"; readonly result: Result<OperationOutcome> };
type CancelRequested = { readonly kind: "cancel" };
type StopRequested = { readonly kind: "stop" };
type OperationEnding = OperationSettled | CancelRequested | StopRequested | RecordingFailed;

const CANCELLED: string = "capture cancelled by the developer";

function parseTake(value: unknown): Result<number | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  const take: number = Number(value);
  if (typeof value !== "string" || !Number.isInteger(take) || take < 1) {
    return err(cappyError("USAGE_INVALID", "--take must be a positive integer", "capture"));
  }
  return ok(take);
}

function openRecording(capture: RunningCapture): CaptureRecording {
  const recorder: CaptureRecorder = capture.setup.recorder;
  switch (recorder.kind) {
    case "obs":
      return new ObsCaptureRecording(capture, recorder.obs);
    case "movie":
      return new MovieCaptureRecording(capture, recorder.config);
    case "window":
      return new WindowCaptureRecording(capture, recorder);
    default:
      return assertNever(recorder);
  }
}

/**
 * The capture's take number. An explicit take must be unused and never
 * retired; otherwise it is one past the highest successful or retired take.
 */
async function allocateTake(
  workspace: ManagedWorkspace,
  source: CaptureSource,
  requested: number | undefined,
  command: string,
): Promise<Result<number>> {
  if (requested === undefined) {
    return ok(await nextTake(workspace, source));
  }
  const key: string = sourceKey(source);
  const isUsed: boolean = (await successfulManifests(workspace)).some(
    (existing: ArtifactManifest): boolean => sourceKey(existing.identity.source) === key && existing.identity.take === requested,
  );
  const isRetired: boolean = (await workspace.retiredTakes(key)).includes(requested);
  if (!isUsed && !isRetired) {
    return ok(requested);
  }
  const message: string = isRetired
    ? `take ${requested} was retired by cleanup; take numbers are never reissued`
    : `take ${requested} already has a successful capture; takes are never overwritten`;
  return err(cappyError("TAKE_EXISTS", message, command, { details: { take: requested, retired: isRetired }, retryable: false }));
}

/** Wait for a started operation to settle, or for the developer or the recording to end it first. */
function waitForEnding(operation: AdapterOperation, interrupts: Interrupts, recording: CaptureRecording): Promise<OperationEnding> {
  return Promise.race<OperationEnding>([
    operation.completion.then((result: Result<OperationOutcome>): OperationSettled => ({ kind: "settled", result })),
    interrupts.cancel.then((): CancelRequested => ({ kind: "cancel" })),
    interrupts.stop.then((): StopRequested => ({ kind: "stop" })),
    recording.failed(),
  ]);
}

/** Wait until the video shows the game, so that it has the whole start of the operation. Returns what ended the capture first, if anything did. */
function waitForPicture(
  operation: AdapterOperation,
  interrupts: Interrupts,
  recording: CaptureRecording,
): Promise<OperationEnding | undefined> {
  return Promise.race<OperationEnding | undefined>([
    recording.failed(),
    interrupts.cancel.then((): CancelRequested => ({ kind: "cancel" })),
    operation.completion.then((result: Result<OperationOutcome>): OperationSettled => ({ kind: "settled", result })),
    recording.shown().then((): undefined => undefined),
  ]);
}

/** End the operation the way its ending asks for. */
async function endOperation(operation: AdapterOperation, ending: OperationEnding): Promise<Result<OperationOutcome>> {
  switch (ending.kind) {
    case "settled":
      return ending.result;
    case "cancel":
      return await operation.cancel(CANCELLED);
    case "stop":
      operation.stop();
      return await operation.completion;
    case "recording-failed":
      // The operation cannot be captured any more; report why, not that it was cancelled.
      await operation.cancel(ending.reason);
      return err(ending.error);
    default:
      return assertNever(ending);
  }
}

/** Run a prepared operation from its start to its end, recorded and judged. */
async function runOperation(
  capture: RunningCapture,
  recording: CaptureRecording,
  operation: AdapterOperation,
  interrupts: Interrupts,
  label: CapturePlan["label"],
): Promise<Result<CompletedOperation>> {
  const { command, setup, progress }: RunningCapture = capture;
  const early: OperationEnding | undefined = await waitForPicture(operation, interrupts, recording);
  if (early !== undefined) {
    const judged: Result<OperationOutcome> = await recording.judge(await endOperation(operation, early));
    return judged.kind === "failed" ? judged : err(cappyError("INTERNAL_ERROR", "the operation completed before it started", command));
  }
  const started: Result<void> = await operation.start(setup.config.timeouts.readyMs);
  if (started.kind === "failed") {
    return started;
  }
  const startedAt: number = performance.now();
  const { startedFrame }: AdapterOperation = operation;
  setup.log.record("operation.started", { op: operation.id, ...(startedFrame === undefined ? {} : { frame: startedFrame }) });

  const ending: OperationEnding = await waitForEnding(operation, interrupts, recording);
  const ended: Result<OperationOutcome> = await endOperation(operation, ending);
  const endedAt: number = performance.now();
  progress.events = operation.events;
  const outcome: Result<OperationOutcome> = await recording.judge(ended);
  if (outcome.kind === "failed") {
    return outcome;
  }
  const { completedFrame }: OperationOutcome = outcome.value;
  progress.checks.push({ name: `${label.toLowerCase()}.completed`, passed: true });
  setup.log.record("operation.completed", {
    op: operation.id,
    events: progress.events.length,
    ...(completedFrame === undefined ? {} : { frame: completedFrame }),
  });
  return ok({ label, startedAt, endedAt, startedFrame, completedFrame });
}

/** End a failed or cancelled capture: stop its recording, and record the outcome once a session is known. */
async function failCapture(
  capture: RunningCapture,
  recording: CaptureRecording,
  failure: CappyError,
): Promise<CommandResult<CaptureReport>> {
  const { context, command, setup, job, progress }: RunningCapture = capture;
  // Once the operation is recorded the job runs to its end, so nothing cancels it any more.
  const isRecorded: boolean = job.state === "finalizing" || job.state === "processing";
  const error: CappyError = isRecorded ? failure : await failureOrCancel(failure, context.signal, CANCELLED);
  const { log, warnings }: CaptureSetup = setup;
  await recording.abandon();
  const status: "cancelled" | "failed" = error.code === "OPERATION_CANCELLED" ? "cancelled" : "failed";
  job.to(status);
  log.record(`job.${status}`, { code: error.code, message: error.message });
  const { plan, negotiated }: CaptureProgress = progress;
  if (plan !== undefined && negotiated !== undefined) {
    await plan.finish?.(status);
    const written: Result<ArtifactManifest> = await writeManifest(
      setup.workspace,
      progress.directory,
      captureManifest(capture, status, plan, negotiated, error),
      setup.secrets,
    );
    if (written.kind === "succeeded") {
      progress.manifestPath = `${progress.directory}/manifest.json`;
      log.record("manifest.written", { path: progress.manifestPath, status: written.value.status });
    }
  }
  return commandFailure(command, error, { correlationId: context.correlationId, warnings, data: captureReport(capture) });
}

/**
 * Launch the game and run one capture job end to end: plan, take, ready,
 * the recording (a confirmed OBS start and stop, the movie recorder's
 * offline frames, or the application's window), operation, verified master,
 * probe, derivatives, and manifest. Every exit path stops the recording Cappy
 * started, writes a diagnostic manifest once a session is known, closes the
 * game, removes scratch frames, and flushes the log. The context is
 * `interruptible`, so that a cancel reaches every step from the launch on.
 */
export async function executeCapture(
  context: CommandContext,
  command: string,
  setup: CaptureSetup,
  job: JobState,
  planCapture: (connection: AdapterConnection) => Promise<Result<CapturePlan>>,
): Promise<CommandResult<CaptureReport>> {
  const { config, workspace, log, warnings }: CaptureSetup = setup;
  const progress: CaptureProgress = newProgress();
  const capture: RunningCapture = { context, command, setup, job, progress };
  const recording: CaptureRecording = openRecording(capture);
  let game: GameSession | undefined;
  let isGameClosed: boolean = false;
  const interrupts: Interrupts = context.listenForInterrupts();

  const fail = (error: CappyError): Promise<CommandResult<CaptureReport>> => failCapture(capture, recording, error);
  const closeGame = async (): Promise<void> => {
    if (game !== undefined && !isGameClosed) {
      isGameClosed = true;
      const { exitCode, signal, cleanupError }: StoppedProcess = await game.close(recording.exitGraceMs);
      log.record("game.closed", { exitCode, signal, ...(cleanupError === undefined ? {} : { cleanupError }) });
    }
  };

  try {
    const requestedTake: Result<number | undefined> = parseTake(context.flags["take"]);
    if (requestedTake.kind === "failed") {
      return await fail(requestedTake.error);
    }
    job.to("preparing_game");
    const movie: Result<MovieLaunch | undefined> = await recording.prepareLaunch();
    if (movie.kind === "failed") {
      return await fail(movie.error);
    }
    const launched: Result<GameSession> = await launchGame({
      config,
      projectDir: setup.projectDir,
      env: context.env,
      signal: context.signal,
      cancelReason: CANCELLED,
      onAddonWarning: (warning: string): void => {
        warnings.push(warning);
        log.record("addon.stale", { warning });
      },
      ...(movie.value === undefined ? {} : { movie: movie.value }),
    });
    if (launched.kind === "failed") {
      return await fail(launched.error);
    }
    game = launched.value;
    const { connection }: GameSession = game;
    const { negotiated }: AdapterConnection = connection;
    progress.negotiated = negotiated;
    log.record("game.connected", {
      adapter: negotiated.adapter,
      protocol: negotiated.protocolVersion,
      capabilities: negotiated.capabilities,
    });

    const problem: CappyError | undefined = recording.adapterProblem(connection);
    if (problem !== undefined) {
      return await fail(problem);
    }
    const planned: Result<CapturePlan> = await planCapture(connection);
    if (planned.kind === "failed") {
      return await fail(planned.error);
    }
    const plan: CapturePlan = planned.value;
    progress.plan = plan;
    const allocated: Result<number> = await allocateTake(workspace, plan.source, requestedTake.value, command);
    if (allocated.kind === "failed") {
      return await fail(allocated.error);
    }
    const take: number = allocated.value;
    progress.take = take;
    log.record("take.allocated", { captureId: progress.captureId, take, source: plan.source, sessionId: plan.sessionId });

    const prepared: Result<AdapterOperation> = await plan.prepare();
    if (prepared.kind === "failed") {
      return await fail(prepared.error);
    }
    const operation: AdapterOperation = prepared.value;
    job.to("ready");
    log.record("operation.ready", { op: operation.id, kind: operation.kind });

    const recordingStarted: Result<void> = await recording.start(operation, game, interrupts);
    if (recordingStarted.kind === "failed") {
      return await fail(recordingStarted.error);
    }
    job.to("recording");
    context.progress(recording.announcement(take));
    const completed: Result<CompletedOperation> = await runOperation(capture, recording, operation, interrupts, plan.label);
    if (completed.kind === "failed") {
      return await fail(completed.error);
    }

    // Finishing the recording takes the job on to "processing" once the master exists.
    job.to("finalizing");
    const master: Result<RecordedMaster> = await recording.finish(completed.value, closeGame);
    if (master.kind === "failed") {
      return await fail(master.error);
    }
    const checked: Result<void> = await checkFinishedVideo(capture, master.value);
    if (checked.kind === "failed") {
      return await fail(checked.error);
    }
    const derived: Result<void> = await produceDerivatives(capture, master.value);
    if (derived.kind === "failed") {
      return await fail(derived.error);
    }

    await plan.finish?.("completed");
    const written: Result<ArtifactManifest> = await writeManifest(
      workspace,
      progress.directory,
      captureManifest(capture, "succeeded", plan, negotiated),
      setup.secrets,
    );
    if (written.kind === "failed") {
      return await fail(written.error);
    }
    progress.manifestPath = `${progress.directory}/manifest.json`;
    job.to("succeeded");
    log.record("job.succeeded", { captureId: progress.captureId, manifest: progress.manifestPath });
    return commandSuccess(command, captureReport(capture), { correlationId: context.correlationId, warnings });
  } finally {
    // The order matters: the game goes before its recorder, and both before the scratch files and the run lock.
    try {
      await closeGame();
    } finally {
      // Whatever happens to the game, a portable OBS is closed.
      await recording.close();
    }
    interrupts.dispose();
    log.record("command.finished", { state: job.state });
    await log.flush(workspace);
    await setup.release();
  }
}
