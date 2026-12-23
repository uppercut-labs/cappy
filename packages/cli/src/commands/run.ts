import {
  type CappyConfig,
  type CappyError,
  type CapturePreset,
  type CaptureSource,
  type CommandResult,
  type LoadedConfig,
  type Result,
  type Scenario,
  type ScenarioParameters,
  type Session,
  type TimelineEvent,
  SESSION_SCHEMA_VERSION,
  cappyError,
  commandFailure,
  commandSuccess,
  err,
  missingCapabilities,
  presentationCapabilities,
  ok,
  resolveScenarioParameters,
} from "@uppercut-labs/cappy-internal-core";
import type { AdapterConnection, AdapterOperation, NegotiatedAdapter, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
import { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import {
  type CapturePlan,
  type CaptureReport,
  type CaptureSetup,
  JobState,
  type SessionEnding,
  executeCapture,
  preflightCapture,
} from "../capture-job.js";
import { type SelectedPreset, selectPreset } from "../capture.js";
import { type CommandContext, type CommandFlags, type Interrupts, textFlag } from "../context.js";
import { type GameSession, launchGame } from "../game.js";
import { failureOrCancel, interruptible } from "../interrupts.js";
import { CommandLog, acquireRunLock, liveCorrelationIds } from "../log.js";
import { loadCommandConfig } from "../project.js";
import { SessionStore, newSessionId, reconcileOrphanedSessions, reconciledWarning } from "../sessions.js";

type RanScenario = { readonly id: string; readonly parameters: ScenarioParameters };

/** A scenario run with `--no-capture`: no recording, but a stored scenario session and timeline. */
export type ScenarioPlaybackReport = {
  readonly captured: false;
  readonly sessionId: string;
  readonly scenario: RanScenario;
  readonly status: SessionEnding;
  readonly events: readonly TimelineEvent[];
  readonly result?: Readonly<Record<string, unknown>>;
  /** The scenario session's timeline, inside the managed workspace. */
  readonly timeline?: string;
  readonly log: string;
};

export type RunReport = CaptureReport | ScenarioPlaybackReport;

const CANCELLED: string = "scenario cancelled by the developer";
const USAGE: string = "usage: cappy run <scenario> [--param key=value]... [--preset name] [--take n] [--no-capture]";

/**
 * Capture an authored scenario through the full pipeline. The scenario and
 * its parameters are validated against the adapter's registry, and the run
 * is recorded as a scenario session that the manifest references.
 * `--no-capture` runs the scenario without recording anything but that
 * session and its timeline.
 */
export async function run(context: CommandContext): Promise<CommandResult<RunReport>> {
  const options: { readonly correlationId: string } = { correlationId: context.correlationId };
  const scenarioId: string | undefined = context.positionals[0];
  if (scenarioId === undefined || context.positionals.length > 1) {
    return commandFailure("run", cappyError("USAGE_INVALID", USAGE, "run"), options);
  }
  return interruptible(context, (listening: CommandContext): Promise<CommandResult<RunReport>> =>
    context.flags["no-capture"] === true ? playScenario(listening, scenarioId) : captureScenario(listening, scenarioId),
  );
}

async function captureScenario(context: CommandContext, scenarioId: string): Promise<CommandResult<RunReport>> {
  const options: { readonly correlationId: string } = { correlationId: context.correlationId };
  const job: JobState = new JobState();
  const setup: Result<CaptureSetup> = await preflightCapture(context, "run", job);
  if (setup.kind === "failed") {
    return commandFailure("run", setup.error, options);
  }
  return executeCapture(context, "run", setup.value, job, (connection: AdapterConnection): Promise<Result<CapturePlan>> =>
    planScenario(context, setup.value, connection, scenarioId),
  );
}

type ScenarioContext = {
  readonly config: CappyConfig;
  readonly preset: CapturePreset;
  readonly sessions: SessionStore;
};

/** A plan whose source is a scenario, with the scenario session that every run keeps. */
type ScenarioPlan = CapturePlan & {
  readonly source: Extract<CaptureSource, { readonly kind: "scenario" }>;
  finish(status: SessionEnding): Promise<void>;
};

async function planScenario(
  context: CommandContext,
  setup: ScenarioContext,
  connection: AdapterConnection,
  scenarioId: string,
): Promise<Result<ScenarioPlan>> {
  const { config, preset, sessions }: ScenarioContext = setup;
  const missing: string[] = missingCapabilities(connection.capabilities, [
    "scenarios",
    ...preset.requiredCapabilities,
    ...presentationCapabilities(preset.presentation),
  ]);
  if (missing.length > 0) {
    return err(
      cappyError("CAPABILITY_MISSING", `the adapter lacks ${missing.join(", ")}`, "run", {
        details: { missing, advertised: connection.capabilities },
      }),
    );
  }
  const listed: Result<readonly Scenario[]> = await connection.listScenarios(config.timeouts.readyMs);
  if (listed.kind === "failed") {
    return listed;
  }
  const scenario: Scenario | undefined = listed.value.find((candidate: Scenario): boolean => candidate.id === scenarioId);
  if (scenario === undefined) {
    return err(
      cappyError("SCENARIO_NOT_FOUND", `the game has no scenario "${scenarioId}"`, "run", {
        details: { available: listed.value.map((candidate: Scenario): string => candidate.id) },
        retryable: false,
      }),
    );
  }
  const scenarioMissing: string[] = missingCapabilities(connection.capabilities, scenario.requiredCapabilities);
  if (scenarioMissing.length > 0) {
    return err(
      cappyError("CAPABILITY_MISSING", `scenario "${scenarioId}" needs ${scenarioMissing.join(", ")}`, "run", {
        details: { missing: scenarioMissing },
      }),
    );
  }
  const assignments: CommandFlags[string] = context.flags["param"];
  const parameters: Result<ScenarioParameters> = resolveScenarioParameters(scenario, typeof assignments === "object" ? assignments : []);
  if (parameters.kind === "failed") {
    return parameters;
  }

  const negotiated: NegotiatedAdapter = connection.negotiated;
  const created: Result<Session> = await sessions.save({
    schemaVersion: SESSION_SCHEMA_VERSION,
    id: newSessionId(),
    projectId: config.project.id,
    origin: { kind: "scenario", id: scenarioId, parameters: parameters.value },
    startedAt: new Date().toISOString(),
    state: { kind: "active" },
    adapter: negotiated.adapter,
    ...(negotiated.build === undefined ? {} : { gameBuild: negotiated.build }),
    capabilities: [...negotiated.capabilities],
    correlationId: context.correlationId,
  });
  if (created.kind === "failed") {
    return created;
  }
  let session: Session = created.value;

  return ok({
    source: { kind: "scenario", scenarioId, parameters: parameters.value },
    sessionId: session.id,
    label: "SCENARIO",
    prepare: (): Promise<Result<AdapterOperation>> =>
      connection.prepareScenario(scenarioId, parameters.value, {
        correlationId: context.correlationId,
        readyTimeoutMs: config.timeouts.readyMs,
        ...(Object.keys(preset.presentation).length === 0 ? {} : { presentation: preset.presentation }),
      }),
    async finish(status: SessionEnding): Promise<void> {
      session = { ...session, state: { kind: status, endedAt: new Date().toISOString() } };
      await sessions.save(session);
    },
  });
}

/**
 * `run --no-capture` (SPEC 11.4): launch the game and run the scenario with
 * the preset's presentation, but record no video and no capture. The
 * scenario session is stored with its timeline, as a `record` session is.
 */
async function playScenario(context: CommandContext, scenarioId: string): Promise<CommandResult<RunReport>> {
  const options: { readonly correlationId: string } = { correlationId: context.correlationId };
  if (context.flags["take"] !== undefined) {
    return commandFailure(
      "run",
      cappyError("USAGE_INVALID", "--take numbers captures; --no-capture records none", "run", { retryable: false }),
      options,
    );
  }
  const loaded: Result<LoadedConfig> = await loadCommandConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure("run", loaded.error, options);
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const selected: Result<SelectedPreset> = selectPreset(config, textFlag(context, "preset"));
  if (selected.kind === "failed") {
    return commandFailure("run", selected.error, options);
  }
  const workspace: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config });
  if (workspace.kind === "failed") {
    return commandFailure("run", workspace.error, options);
  }
  const sessions: SessionStore = new SessionStore(workspace.value);
  const log: CommandLog = new CommandLog(context.correlationId);
  log.record("command.started", { command: "run", scenario: scenarioId, capture: false });
  const reconciled: string[] = await reconcileOrphanedSessions(sessions, workspace.value, await liveCorrelationIds(workspace.value));
  const warnings: string[] = reconciled.length === 0 ? [] : [reconciledWarning(reconciled)];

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
    log.record("command.finished", { code: game.error.code });
    await log.flush(workspace.value);
    return commandFailure("run", game.error, { ...options, warnings });
  }
  const { connection }: GameSession = game.value;
  let release: (() => Promise<void>) | undefined;
  const interrupts: Interrupts = context.listenForInterrupts();
  let events: readonly TimelineEvent[] = [];
  let status: SessionEnding = "failed";
  let timelinePath: string | undefined;
  const cancelledOr = (failure: CappyError): Promise<CappyError> => failureOrCancel(failure, context.signal, CANCELLED);
  /** Store the timeline and the session's end, and report the run. */
  const finish = async (
    plan: ScenarioPlan,
    ending: SessionEnding,
    result?: Readonly<Record<string, unknown>>,
  ): Promise<ScenarioPlaybackReport> => {
    status = ending;
    if (events.length > 0) {
      const saved: Result<string> = await sessions.saveTimeline(plan.sessionId, events);
      timelinePath = saved.kind === "succeeded" ? saved.value : undefined;
    }
    await plan.finish(ending);
    return {
      captured: false,
      sessionId: plan.sessionId,
      scenario: { id: plan.source.scenarioId, parameters: plan.source.parameters },
      status: ending,
      events,
      ...(result === undefined ? {} : { result }),
      ...(timelinePath === undefined ? {} : { timeline: timelinePath }),
      log: log.path,
    };
  };
  const fail = async (plan: ScenarioPlan, failure: CappyError): Promise<CommandResult<RunReport>> => {
    const error: CappyError = await cancelledOr(failure);
    const data: RunReport = await finish(plan, error.code === "OPERATION_CANCELLED" ? "cancelled" : "failed");
    log.record(`session.${status}`, { session: plan.sessionId, code: error.code });
    return commandFailure("run", error, { ...options, warnings, data });
  };
  try {
    // The scenario session stays active while the scenario runs; the lock keeps other commands from reconciling it.
    release = await acquireRunLock(workspace.value, context.correlationId);
    const planned: Result<ScenarioPlan> = await planScenario(
      context,
      { config, preset: selected.value.preset, sessions },
      connection,
      scenarioId,
    );
    if (planned.kind === "failed") {
      return commandFailure("run", await cancelledOr(planned.error), { ...options, warnings });
    }
    const plan: ScenarioPlan = planned.value;
    log.record("session.started", { session: plan.sessionId });
    const prepared: Result<AdapterOperation> = await plan.prepare();
    if (prepared.kind === "failed") {
      return await fail(plan, prepared.error);
    }
    const operation: AdapterOperation = prepared.value;
    const started: Result<void> = await operation.start(config.timeouts.readyMs);
    if (started.kind === "failed") {
      events = operation.events;
      return await fail(plan, started.error);
    }
    context.progress(`Running scenario ${scenarioId} without capture. Ctrl+C cancels.\n`);
    const outcome: Result<OperationOutcome> = await Promise.race<Result<OperationOutcome>>([
      operation.completion,
      interrupts.cancel.then((): Promise<Result<OperationOutcome>> => operation.cancel(CANCELLED)),
      interrupts.stop.then((): Promise<Result<OperationOutcome>> => {
        operation.stop();
        return operation.completion;
      }),
    ]);
    events = operation.events;
    if (outcome.kind === "failed") {
      return await fail(plan, outcome.error);
    }
    const data: RunReport = await finish(plan, "completed", outcome.value.result);
    log.record("session.completed", { session: plan.sessionId, events: events.length });
    return commandSuccess("run", data, { ...options, warnings });
  } finally {
    await game.value.close();
    interrupts.dispose();
    log.record("command.finished", { status });
    await log.flush(workspace.value);
    await release?.();
  }
}
