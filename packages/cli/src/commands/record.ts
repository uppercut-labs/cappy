import {
  type Artifact,
  type CappyError,
  type CommandResult,
  type LoadedConfig,
  type RecorderConfig,
  type ReplayEnvelope,
  type Result,
  type Session,
  SESSION_SCHEMA_VERSION,
  cappyError,
  commandFailure,
  commandSuccess,
  err,
  missingCapabilities,
  ok,
  recorderOf,
  assertNever,
} from "@uppercut-labs/cappy-internal-core";
import type { ObsRecorder, RecordingStarted } from "@uppercut-labs/cappy-internal-obs";
import type { AdapterOperation, NegotiatedAdapter, OperationOutcome, ReplayHandoff } from "@uppercut-labs/cappy-internal-protocol";
import { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import {
  type PartialMaster,
  type PreparedRecorder,
  type SelectedPreset,
  collectMaster,
  endPartialRecording,
  isPictureError,
  prepareRecorder,
  selectPreset,
} from "../capture.js";
import { type CommandContext, type CommandFlags, type Interrupts, textFlag } from "../context.js";
import { failureOrCancel, interruptible } from "../interrupts.js";
import { CommandLog, acquireRunLock, liveCorrelationIds } from "../log.js";
import { type GameSession, launchGame } from "../game.js";
import { SessionStore, newSessionId, reconcileOrphanedSessions, reconciledWarning, replayRequirements } from "../sessions.js";
import { loadCommandConfig } from "../project.js";

export type RecordReport = {
  readonly session: Session;
  readonly replayable: boolean;
  readonly events: number;
  readonly log: string;
  /** The verified OBS master when recorded with --capture. */
  readonly master?: Artifact;
};

function parseDuration(value: CommandFlags[string]): Result<number | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  const seconds: number = Number(value);
  if (typeof value !== "string" || !Number.isFinite(seconds) || seconds <= 0) {
    return err(cappyError("USAGE_INVALID", "--duration must be a positive number of seconds", "record"));
  }
  return ok(Math.round(seconds * 1000));
}

/** How a recording ended. Only a completed one can hold a replay. */
type RecordOutcome = { readonly kind: "completed"; readonly replay?: ReplayEnvelope } | { readonly kind: "failed" | "cancelled" };

const CANCELLED: string = "recording cancelled by the developer";

type StopRequested = { readonly kind: "stop" };
type CancelRequested = { readonly kind: "cancel" };
type ObsFailed = { readonly kind: "obs"; readonly error: CappyError };
type OperationSettled = { readonly kind: "settled"; readonly result: Result<OperationOutcome> };
type Ending = StopRequested | CancelRequested | ObsFailed | OperationSettled;

/** Wait for whatever ends the recording: the developer, the duration, OBS, or the adapter. */
async function waitForEnding(
  operation: AdapterOperation,
  interrupts: Interrupts,
  recorder: ObsRecorder | undefined,
  durationMs: number | undefined,
): Promise<Ending> {
  const timers: NodeJS.Timeout[] = [];
  const ending: Ending = await Promise.race<Ending>([
    interrupts.stop.then((): StopRequested => ({ kind: "stop" })),
    interrupts.cancel.then((): CancelRequested => ({ kind: "cancel" })),
    operation.completion.then((result: Result<OperationOutcome>): OperationSettled => ({ kind: "settled", result })),
    ...(recorder === undefined ? [] : [recorder.failed.then((error: CappyError): ObsFailed => ({ kind: "obs", error }))]),
    ...(durationMs === undefined
      ? []
      : [
          new Promise<StopRequested>((resolve: (stop: StopRequested) => void): void => {
            timers.push(setTimeout((): void => resolve({ kind: "stop" }), durationMs));
          }),
        ]),
  ]);
  timers.forEach(clearTimeout);
  return ending;
}

/** Ask the adapter to finish, and give it `timeoutMs` to hand over what it recorded. */
async function stopOperation(operation: AdapterOperation, interrupts: Interrupts, timeoutMs: number): Promise<Result<OperationOutcome>> {
  operation.stop();
  let timer: NodeJS.Timeout | undefined;
  const timeout: Promise<"timeout"> = new Promise<"timeout">((resolve: (expired: "timeout") => void): void => {
    timer = setTimeout((): void => resolve("timeout"), timeoutMs);
  });
  const settled: Result<OperationOutcome> | "cancel" | "timeout" = await Promise.race([
    operation.completion,
    interrupts.cancel.then((): "cancel" => "cancel"),
    timeout,
  ]);
  clearTimeout(timer);
  if (settled === "cancel") {
    return await operation.cancel(CANCELLED);
  }
  if (settled === "timeout") {
    await operation.cancel("adapter did not finish the recording");
    return err(cappyError("OPERATION_TIMEOUT", `adapter did not finish the recording within ${timeoutMs} ms`, "record"));
  }
  return settled;
}

/** End the operation the way its ending asks for. */
async function endOperation(
  operation: AdapterOperation,
  ending: Ending,
  interrupts: Interrupts,
  timeoutMs: number,
): Promise<Result<OperationOutcome>> {
  switch (ending.kind) {
    case "cancel":
      return await operation.cancel(CANCELLED);
    case "obs":
      await operation.cancel(isPictureError(ending.error) ? ending.error.message : "OBS disconnected");
      return err(ending.error);
    case "stop":
      return await stopOperation(operation, interrupts, timeoutMs);
    case "settled":
      return ending.result;
    default:
      return assertNever(ending);
  }
}

/**
 * Record a freeform session: the developer plays normally while the adapter
 * records its own replay data. Ends on stop (Enter or --duration), adapter
 * completion, cancellation (Ctrl+C), or failure.
 */
export function record(context: CommandContext): Promise<CommandResult<RecordReport>> {
  return interruptible(context, recordSession);
}

async function recordSession(context: CommandContext): Promise<CommandResult<RecordReport>> {
  const warnings: string[] = [];
  const options: { correlationId: string; warnings: string[] } = { correlationId: context.correlationId, warnings };
  const duration: Result<number | undefined> = parseDuration(context.flags["duration"]);
  if (duration.kind === "failed") {
    return commandFailure("record", duration.error, options);
  }
  const loaded: Result<LoadedConfig> = await loadCommandConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure("record", loaded.error, options);
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const workspace: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config });
  if (workspace.kind === "failed") {
    return commandFailure("record", workspace.error, options);
  }
  const store: SessionStore = new SessionStore(workspace.value);
  const log: CommandLog = new CommandLog(context.correlationId);
  log.record("command.started", { command: "record", capture: context.flags["capture"] === true });
  const reconciled: string[] = await reconcileOrphanedSessions(store, workspace.value, await liveCorrelationIds(workspace.value));
  if (reconciled.length > 0) {
    warnings.push(reconciledWarning(reconciled));
  }

  // Optional OBS master capture, preflighted before the game launches.
  let recorder: ObsRecorder | undefined;
  if (context.flags["capture"] === true) {
    const selected: Result<SelectedPreset> = selectPreset(config, textFlag(context, "preset"));
    if (selected.kind === "failed") {
      return commandFailure("record", selected.error, options);
    }
    const recorderKind: RecorderConfig["kind"] = recorderOf(selected.value.preset).kind;
    if (recorderKind !== "obs") {
      return commandFailure(
        "record",
        cappyError(
          "USAGE_INVALID",
          `record --capture records live play with OBS; preset "${selected.value.name}" uses the ${recorderKind} recorder, which captures run and replay`,
          "record",
          {
            retryable: false,
          },
        ),
        options,
      );
    }
    const prepared: Result<PreparedRecorder> = await prepareRecorder(config, selected.value.preset, context.env, context.signal);
    if (prepared.kind === "failed") {
      return commandFailure("record", prepared.error, options);
    }
    recorder = prepared.value.recorder;
  }

  const game: Result<GameSession> = await launchGame({
    config,
    projectDir,
    env: context.env,
    signal: context.signal,
    cancelReason: CANCELLED,
    onAddonWarning: (warning: string): void => {
      warnings.push(warning);
      log.record("addon.stale", { warning });
    },
  }).catch(async (cause: unknown): Promise<never> => {
    await recorder?.close();
    throw cause;
  });
  if (game.kind === "failed") {
    await recorder?.close();
    return commandFailure("record", game.error, options);
  }
  const { connection }: GameSession = game.value;
  const interrupts: Interrupts = context.listenForInterrupts();
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireRunLock(workspace.value, context.correlationId);
    const missing: string[] = missingCapabilities(connection.capabilities, ["freeform_recording"]);
    if (missing.length > 0) {
      return commandFailure(
        "record",
        cappyError("CAPABILITY_MISSING", "the adapter does not support freeform recording", "record", {
          details: { missing, advertised: connection.capabilities },
          retryable: false,
        }),
        options,
      );
    }

    const negotiated: NegotiatedAdapter = connection.negotiated;
    let session: Session = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: newSessionId(),
      projectId: config.project.id,
      origin: { kind: "freeform" },
      startedAt: new Date().toISOString(),
      state: { kind: "active" },
      adapter: negotiated.adapter,
      ...(negotiated.build === undefined ? {} : { gameBuild: negotiated.build }),
      capabilities: [...negotiated.capabilities],
      correlationId: context.correlationId,
    };
    const created: Result<Session> = await store.save(session);
    if (created.kind === "failed") {
      return commandFailure("record", created.error, options);
    }
    log.record("session.started", { session: session.id });

    const finish = async (outcome: RecordOutcome, operation?: AdapterOperation): Promise<Session> => {
      if (operation !== undefined && operation.events.length > 0) {
        await store.saveTimeline(session.id, operation.events);
      }
      session = { ...session, state: { ...outcome, endedAt: new Date().toISOString() } };
      await store.save(session);
      return session;
    };
    /** The adapter completed the recording. What fails after that is not a cancel. */
    let isRecorded: boolean = false;
    const fail = async (failure: CappyError, operation?: AdapterOperation, kept?: Artifact): Promise<CommandResult<RecordReport>> => {
      const error: CappyError = isRecorded ? failure : await failureOrCancel(failure, context.signal, CANCELLED);
      const partial: PartialMaster =
        recorder === undefined
          ? { warnings: [] }
          : await endPartialRecording(recorder, workspace.value, `sessions/${session.id}`, config.timeouts.obsMs);
      warnings.push(...partial.warnings);
      const master: Artifact | undefined = kept ?? partial.master;
      const status: "failed" | "cancelled" = error.code === "OPERATION_CANCELLED" ? "cancelled" : "failed";
      const saved: Session = await finish({ kind: status }, operation);
      log.record(`session.${status}`, { session: saved.id, code: error.code });
      return commandFailure("record", error, {
        ...options,
        warnings,
        data: {
          session: saved,
          replayable: false,
          events: operation?.events.length ?? 0,
          log: log.path,
          ...(master === undefined ? {} : { master }),
        },
      });
    };

    let recording: RecordingStarted | undefined;
    if (recorder !== undefined) {
      const confirmed: Result<RecordingStarted> = await recorder.start(config.timeouts.obsMs);
      if (confirmed.kind === "failed") {
        return await fail(confirmed.error);
      }
      recording = confirmed.value;
    }

    const started: Result<AdapterOperation> = await connection.startFreeform({
      correlationId: context.correlationId,
      startTimeoutMs: config.timeouts.readyMs,
    });
    if (started.kind === "failed") {
      return await fail(started.error);
    }
    const operation: AdapterOperation = started.value;
    context.progress(
      `Recording session ${session.id}${duration.value === undefined ? "" : ` for ${duration.value / 1000}s`}. Press Enter to stop, Ctrl+C to cancel.\n`,
    );

    const ending: Ending = await waitForEnding(operation, interrupts, recorder, duration.value);
    const ended: Result<OperationOutcome> = await endOperation(operation, ending, interrupts, config.timeouts.readyMs);
    const missingWindow: CappyError | undefined = ended.kind === "succeeded" ? recorder?.missingWindow() : undefined;
    const outcome: Result<OperationOutcome> = missingWindow === undefined ? ended : err(missingWindow);
    if (outcome.kind === "failed") {
      const kept: Result<Artifact> | undefined =
        recorder !== undefined && recording !== undefined && isPictureError(outcome.error)
          ? await collectMaster(recorder, recording, workspace.value, `sessions/${session.id}`, config.timeouts.obsMs)
          : undefined;
      return await fail(outcome.error, operation, kept?.kind === "succeeded" ? kept.value : undefined);
    }
    isRecorded = true;

    let master: Artifact | undefined;
    if (recorder !== undefined && recording !== undefined) {
      const collected: Result<Artifact> = await collectMaster(
        recorder,
        recording,
        workspace.value,
        `sessions/${session.id}`,
        config.timeouts.obsMs,
      );
      if (collected.kind === "failed") {
        return await fail(collected.error, operation);
      }
      master = collected.value;
      warnings.push(...recorder.takeWarnings());
    }
    const withMaster: Pick<RecordReport, "master"> = master === undefined ? {} : { master };

    const handoff: ReplayHandoff | undefined = outcome.value.replay;
    const advertisesReplay: boolean = connection.capabilities.includes("replay");
    if (handoff === undefined) {
      if (advertisesReplay) {
        return await fail(
          cappyError("REPLAY_PAYLOAD_MISSING", "the adapter advertises replay but returned no replay payload", "record", {
            retryable: false,
          }),
          operation,
        );
      }
      const saved: Session = await finish({ kind: "completed" }, operation);
      return commandSuccess(
        "record",
        { session: saved, replayable: false, events: operation.events.length, log: log.path, ...withMaster },
        { ...options, warnings: [...warnings, "the adapter does not support replay; this session cannot be replayed"] },
      );
    }
    const stored: Result<ReplayEnvelope> = await store.storeReplay(session.id, handoff, replayRequirements(connection.capabilities));
    if (stored.kind === "failed") {
      return await fail(stored.error, operation);
    }
    const saved: Session = await finish({ kind: "completed", replay: stored.value }, operation);
    log.record("session.completed", { session: saved.id, replay: stored.value.path });
    return commandSuccess(
      "record",
      { session: saved, replayable: true, events: operation.events.length, log: log.path, ...withMaster },
      { ...options, warnings },
    );
  } finally {
    try {
      await game.value.close();
    } finally {
      await recorder?.close();
    }
    interrupts.dispose();
    log.record("command.finished", {});
    await log.flush(workspace.value);
    await release?.();
  }
}
