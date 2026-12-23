import {
  type CappyConfig,
  type CappyError,
  type CommandResult,
  type LoadedConfig,
  type ReplayEnvelope,
  type Result,
  type Session,
  type TimelineEvent,
  cappyError,
  commandFailure,
  commandSuccess,
  err,
  missingCapabilities,
  presentationCapabilities,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import type {
  AdapterConnection,
  AdapterOperation,
  NegotiatedAdapter,
  OperationOutcome,
  ReplayHandoff,
} from "@uppercut-labs/cappy-internal-protocol";
import { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import {
  type CapturePlan,
  type CapturePrecheck,
  type CaptureReport,
  type CaptureSetup,
  JobState,
  executeCapture,
  preflightCapture,
} from "../capture-job.js";
import type { CommandContext, Interrupts } from "../context.js";
import { type GameSession, launchGame } from "../game.js";
import { failureOrCancel, interruptible } from "../interrupts.js";
import { CommandLog } from "../log.js";
import { SessionStore } from "../sessions.js";
import { loadCommandConfig } from "../project.js";

export type PlaybackReport = {
  readonly sessionId: string;
  readonly captured: false;
  readonly events: readonly TimelineEvent[];
  readonly result?: Readonly<Record<string, unknown>>;
  readonly log: string;
};

const CANCELLED: string = "replay cancelled by the developer";

/** A captured replay. */
type ReplayCaptureReport = CaptureReport & { readonly captured: true };

export type ReplayReport = PlaybackReport | ReplayCaptureReport;

type Replayable = {
  /** The ID the command was given. */
  readonly sessionId: string;
  readonly session: Session;
  readonly replay: ReplayEnvelope;
  readonly handoff: ReplayHandoff;
};

/**
 * Load a stored session and verify it can be replayed: completed, owned by
 * this project, and with a payload that still matches its SHA-256. Runs
 * before the game launches.
 */
async function loadReplayable(store: SessionStore, sessionId: string, config: CappyConfig): Promise<Result<Replayable>> {
  const loaded: Result<Session> = await store.load(sessionId);
  if (loaded.kind === "failed") {
    return loaded;
  }
  const session: Session = loaded.value;
  const { state }: Session = session;
  if (state.kind !== "completed" || state.replay === undefined) {
    return err(
      cappyError("SESSION_NOT_REPLAYABLE", `session ${sessionId} is ${state.kind} and has no stored replay`, "replay", {
        details: { status: state.kind },
        retryable: false,
      }),
    );
  }
  if (session.projectId !== config.project.id) {
    return err(
      cappyError("REPLAY_INCOMPATIBLE", `session ${sessionId} belongs to project "${session.projectId}"`, "replay", {
        details: { recorded: session.projectId, current: config.project.id },
        retryable: false,
      }),
    );
  }
  const handoff: Result<ReplayHandoff> = await store.replayHandoff(state.replay);
  return handoff.kind === "succeeded" ? ok({ sessionId, session, replay: state.replay, handoff: handoff.value }) : handoff;
}

/** Check the connected adapter can replay the session; returns warnings. */
function checkCompatibility({ session: recorded, replay }: Replayable, connection: AdapterConnection): Result<string[]> {
  const current: NegotiatedAdapter = connection.negotiated;
  if (current.adapter.name !== recorded.adapter.name) {
    return err(
      cappyError(
        "REPLAY_INCOMPATIBLE",
        `session was recorded by adapter "${recorded.adapter.name}", not "${current.adapter.name}"`,
        "replay",
        {
          details: { recorded: recorded.adapter, current: current.adapter },
          retryable: false,
        },
      ),
    );
  }
  const missing: string[] = missingCapabilities(connection.capabilities, replay.requiredCapabilities);
  if (missing.length > 0) {
    return err(
      cappyError("CAPABILITY_MISSING", `the current adapter cannot replay this session: missing ${missing.join(", ")}`, "replay", {
        details: { missing, advertised: connection.capabilities },
        retryable: false,
      }),
    );
  }
  return ok(
    recorded.gameBuild !== undefined && current.build !== recorded.gameBuild
      ? [`session was recorded on build ${recorded.gameBuild}; replaying on ${current.build ?? "an unidentified build"}`]
      : [],
  );
}

/**
 * Replay a stored session. By default the replay is captured through the
 * same pipeline as `run`; `--no-capture` only verifies playback.
 */
export async function replay(context: CommandContext): Promise<CommandResult<ReplayReport>> {
  const sessionId: string | undefined = context.positionals[0];
  if (sessionId === undefined || context.positionals.length > 1) {
    return commandFailure(
      "replay",
      cappyError("USAGE_INVALID", "usage: cappy replay <session-id> [--preset name] [--take n] [--no-capture]", "replay"),
      { correlationId: context.correlationId },
    );
  }
  return interruptible(context, (listening: CommandContext): Promise<CommandResult<ReplayReport>> =>
    context.flags["no-capture"] === true ? playback(listening, sessionId) : capture(listening, sessionId),
  );
}

/** Check the connected adapter against the session and the preset, and plan the replay's capture. */
function planReplay(
  context: CommandContext,
  setup: CaptureSetup,
  connection: AdapterConnection,
  replayable: Replayable,
): Result<CapturePlan> {
  const { sessionId, handoff }: Replayable = replayable;
  const compatible: Result<string[]> = checkCompatibility(replayable, connection);
  if (compatible.kind === "failed") {
    return compatible;
  }
  // The preset's own requirements, including those its presentation implies, apply to replays too.
  const { config, preset, presetName }: CaptureSetup = setup;
  const missing: readonly string[] = missingCapabilities(connection.capabilities, [
    ...preset.requiredCapabilities,
    ...presentationCapabilities(preset.presentation),
  ]);
  if (missing.length > 0) {
    return err(
      cappyError("CAPABILITY_MISSING", `the adapter lacks ${missing.join(", ")}, which preset "${presetName}" needs`, "replay", {
        details: { missing, advertised: connection.capabilities },
        retryable: false,
      }),
    );
  }
  setup.warnings.push(...compatible.value);
  return ok({
    source: { kind: "replay", sessionId },
    sessionId,
    label: "REPLAY",
    prepare: (): Promise<Result<AdapterOperation>> =>
      connection.prepareReplay(handoff, {
        correlationId: context.correlationId,
        readyTimeoutMs: config.timeouts.readyMs,
        ...(Object.keys(preset.presentation).length === 0 ? {} : { presentation: preset.presentation }),
      }),
  });
}

async function capture(context: CommandContext, sessionId: string): Promise<CommandResult<ReplayReport>> {
  const job: JobState = new JobState();
  let replayable: Replayable | undefined;
  const loadSession: CapturePrecheck = async (
    config: CappyConfig,
    _workspace: ManagedWorkspace,
    sessions: SessionStore,
  ): Promise<Result<Replayable>> => {
    const loaded: Result<Replayable> = await loadReplayable(sessions, sessionId, config);
    if (loaded.kind === "succeeded") {
      replayable = loaded.value;
    }
    return loaded;
  };
  const setup: Result<CaptureSetup> = await preflightCapture(context, "replay", job, loadSession);
  if (setup.kind === "failed") {
    return commandFailure("replay", setup.error, { correlationId: context.correlationId });
  }
  if (replayable === undefined) {
    return commandFailure("replay", cappyError("INTERNAL_ERROR", "replay preflight produced no session", "replay"), {
      correlationId: context.correlationId,
    });
  }
  const prepared: CaptureSetup = setup.value;
  const loaded: Replayable = replayable;
  const result: CommandResult<CaptureReport> = await executeCapture(
    context,
    "replay",
    prepared,
    job,
    async (connection: AdapterConnection): Promise<Result<CapturePlan>> => planReplay(context, prepared, connection, loaded),
  );
  const options: { readonly correlationId: string; readonly warnings: readonly string[] } = {
    correlationId: result.correlationId,
    warnings: result.warnings,
  };
  if (result.kind === "succeeded") {
    return commandSuccess("replay", { ...result.data, captured: true }, options);
  }
  return commandFailure("replay", result.error, {
    ...options,
    ...(result.data === undefined ? {} : { data: { ...result.data, captured: true } }),
  });
}

async function playback(context: CommandContext, sessionId: string): Promise<CommandResult<ReplayReport>> {
  const warnings: string[] = [];
  const options: { correlationId: string; warnings: string[] } = { correlationId: context.correlationId, warnings };
  const loaded: Result<LoadedConfig> = await loadCommandConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure("replay", loaded.error, options);
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const workspace: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config });
  if (workspace.kind === "failed") {
    return commandFailure("replay", workspace.error, options);
  }
  const replayable: Result<Replayable> = await loadReplayable(new SessionStore(workspace.value), sessionId, config);
  if (replayable.kind === "failed") {
    return commandFailure("replay", replayable.error, options);
  }
  const log: CommandLog = new CommandLog(context.correlationId);
  log.record("command.started", { command: "replay", sessionId, capture: false });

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
  });
  if (game.kind === "failed") {
    return commandFailure("replay", game.error, options);
  }
  const { connection }: GameSession = game.value;
  const interrupts: Interrupts = context.listenForInterrupts();
  const fail = async (failure: CappyError): Promise<CommandResult<ReplayReport>> =>
    commandFailure("replay", await failureOrCancel(failure, context.signal, CANCELLED), { ...options, warnings });
  try {
    const compatible: Result<string[]> = checkCompatibility(replayable.value, connection);
    if (compatible.kind === "failed") {
      return commandFailure("replay", compatible.error, options);
    }
    warnings.push(...compatible.value);
    const prepared: Result<AdapterOperation> = await connection.prepareReplay(replayable.value.handoff, {
      correlationId: context.correlationId,
      readyTimeoutMs: config.timeouts.readyMs,
    });
    if (prepared.kind === "failed") {
      return await fail(prepared.error);
    }
    const operation: AdapterOperation = prepared.value;
    const started: Result<void> = await operation.start(config.timeouts.readyMs);
    if (started.kind === "failed") {
      return await fail(started.error);
    }
    context.progress(`Replaying session ${sessionId}. Press Enter to stop, Ctrl+C to cancel.\n`);

    const outcome: Result<OperationOutcome> = await Promise.race<Result<OperationOutcome>>([
      operation.completion,
      interrupts.cancel.then((): Promise<Result<OperationOutcome>> => operation.cancel(CANCELLED)),
      interrupts.stop.then((): Promise<Result<OperationOutcome>> => {
        operation.stop();
        return operation.completion;
      }),
    ]);
    log.record(
      outcome.kind === "succeeded" ? "replay.completed" : "replay.failed",
      outcome.kind === "succeeded" ? { events: outcome.value.events.length } : { code: outcome.error.code },
    );
    if (outcome.kind === "failed") {
      return await fail(outcome.error);
    }
    return commandSuccess(
      "replay",
      {
        sessionId,
        captured: false,
        events: outcome.value.events,
        ...(outcome.value.result === undefined ? {} : { result: outcome.value.result }),
        log: log.path,
      },
      { ...options, warnings },
    );
  } finally {
    await game.value.close();
    interrupts.dispose();
    log.record("command.finished", {});
    await log.flush(workspace.value);
  }
}
