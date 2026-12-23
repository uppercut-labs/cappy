import { performance } from "node:perf_hooks";
import {
  type Artifact,
  type ArtifactManifest,
  CAPPY_VERSION,
  type CappyConfig,
  type CappyError,
  type CaptureJobState,
  type CapturePreset,
  type CaptureSource,
  type CommandResult,
  type MovieRecorderConfig,
  type MovieRecording,
  type Result,
  type ScenarioParameters,
  type TimelineEvent,
  type VideoCheck,
  type WindowRecorderConfig,
  canTransition,
  cappyError,
  commandFailure,
  commandSuccess,
  missingCapabilities,
  newId,
  recorderOf,
} from "@uppercut-labs/cappy-internal-core";
import {
  type ToolInfo,
  type VideoJudgement,
  checkVideo,
  expandDerivative,
  isVideoCheckOn,
  locateTool,
  probeMedia,
  produceDerivative,
  validateDerivatives,
} from "@uppercut-labs/cappy-internal-media";
import type { ObsRecorder, RecordingStarted } from "@uppercut-labs/cappy-internal-obs";
import type { AdapterConnection, AdapterOperation, OperationOutcome } from "@uppercut-labs/cappy-internal-protocol";
import { type HelperCommand, type RecordedWindow, type WindowRecorder, prepareWindowHelper } from "@uppercut-labs/cappy-internal-window";
import { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { collectMaster, isPictureError, prepareRecorder, publishMaster, selectPreset } from "./capture.js";
import type { CommandContext, Interrupts } from "./context.js";
import { type GameSession, launchGame } from "./game.js";
import { CommandLog, acquireRunLock, liveCorrelationIds } from "./log.js";
import { nextTake, presetFingerprint, sourceKey, successfulManifests, writeManifest } from "./manifest.js";
import {
  MOVIE_EXIT_GRACE_MS,
  type MovieCapture,
  checkMovieLaunch,
  discardMovieFrames,
  discardScratch,
  movieTimeline,
  operationFrames,
  prepareMovieCapture,
  produceMovieMaster,
} from "./movie.js";
import { SessionStore, reconcileOrphanedSessions } from "./sessions.js";
import { loadCommandConfig, requestedBuild } from "./project.js";
import { WINDOW_SCRATCH, collectWindowMaster, startWindowRecording, windowTimeline } from "./window-capture.js";

export interface CaptureSync {
  readonly reference: "obs_recording_confirmed" | "movie_frames" | "window_first_frame";
  readonly adapterOffsetMs: number;
  readonly uncertaintyMs: number;
  /** movie_frames and window_first_frame: the master's frame rate. */
  readonly fps?: number;
}

/**
 * The recorder a capture uses (SPEC 12): OBS records in real time, connected
 * during preflight; the movie recorder has the game render its frames offline;
 * the window recorder records the application's window with a helper program.
 */
export type CaptureRecorder =
  | { readonly kind: "obs"; readonly obs: ObsRecorder; readonly scene?: string }
  | { readonly kind: "movie"; readonly config: MovieRecorderConfig }
  | { readonly kind: "window"; readonly config: WindowRecorderConfig; readonly helper: HelperCommand };

export interface CaptureReport {
  readonly captureId: string;
  readonly state: CaptureJobState;
  readonly source?: CaptureSource;
  /** Present for scenario captures. */
  readonly scenario?: { readonly id: string; readonly parameters: ScenarioParameters };
  /** Session the manifest identifies: the scenario session, or the replayed session. */
  readonly sessionId?: string;
  readonly take?: number;
  readonly preset: string;
  readonly recorder: CaptureRecorder["kind"];
  /** The OBS recorder, when it made the master. */
  readonly obs?: { readonly version: string; readonly scene?: string };
  /** The movie recorder's frames, when it made the master. Frame hashes are in the manifest. */
  readonly movie?: Omit<MovieRecording, "frameHashes">;
  /** The window the window recorder recorded, with the master's size. */
  readonly window?: RecordedWindow;
  readonly artifacts: readonly Artifact[];
  readonly manifest?: string;
  readonly log: string;
  /** Adapter events as reported, with operation-relative times. */
  readonly events: readonly TimelineEvent[];
  /** Controller and adapter events on the master's clock. */
  readonly timeline: readonly TimelineEvent[];
  readonly sync?: CaptureSync;
}

/** Tracks the capture job state machine; illegal transitions are programming errors. */
export class JobState {
  private current: CaptureJobState = "created";
  get state(): CaptureJobState {
    return this.current;
  }
  to(next: CaptureJobState): void {
    if (!canTransition(this.current, next)) {
      throw new Error(`illegal capture job transition ${this.current} -> ${next}`);
    }
    this.current = next;
  }
}

export interface CaptureSetup {
  readonly config: CappyConfig;
  readonly projectDir: string;
  readonly workspace: ManagedWorkspace;
  readonly sessions: SessionStore;
  readonly presetName: string;
  readonly preset: CapturePreset;
  readonly tools: { readonly ffmpeg?: ToolInfo; readonly ffprobe?: ToolInfo };
  readonly recorder: CaptureRecorder;
  readonly secrets: readonly string[];
  readonly log: CommandLog;
  readonly warnings: string[];
  release(): Promise<void>;
}

/**
 * Everything a capture needs that can fail before the game launches:
 * configuration, preset and derivative options, media tools, workspace,
 * crash reconciliation, and the recorder (OBS, or the movie recorder's
 * launch arguments).
 */
export async function preflightCapture(
  context: CommandContext,
  command: string,
  job: JobState,
  before?: (config: CappyConfig, workspace: ManagedWorkspace, sessions: SessionStore) => Promise<Result<unknown>>,
): Promise<Result<CaptureSetup>> {
  const loaded = await loadCommandConfig(context);
  if (!loaded.ok) {
    return loaded;
  }
  const { config, projectDir } = loaded.value;
  const selected = selectPreset(config, typeof context.flags["preset"] === "string" ? context.flags["preset"] : undefined);
  if (!selected.ok) {
    return selected;
  }
  const { name: presetName, preset } = selected.value;
  const recorderConfig = recorderOf(preset);

  job.to("preflighting");
  if (recorderConfig.kind === "movie") {
    const launch: Result<void> = checkMovieLaunch(config.game, recorderConfig);
    if (!launch.ok) {
      return launch;
    }
  }
  const derivativeOptions = validateDerivatives(preset.derivatives);
  if (!derivativeOptions.ok) {
    return derivativeOptions;
  }
  const tools: { ffmpeg?: ToolInfo; ffprobe?: ToolInfo } = {};
  // The movie recorder encodes the master itself, and a written `check` decodes it.
  const needsFfmpeg: boolean =
    preset.derivatives.length > 0 || recorderConfig.kind === "movie" || (preset.check !== undefined && isVideoCheckOn(preset.check));
  let missingFfmpeg: string | undefined;
  for (const tool of ["ffprobe", "ffmpeg"] as const) {
    const located = await locateTool(tool, config.tools, { projectDir, env: context.env });
    if (located.ok) {
      tools[tool] = located.value;
    } else if (tool === "ffprobe" || needsFfmpeg) {
      return located;
    } else {
      missingFfmpeg = located.error.message;
    }
  }
  const workspace = await ManagedWorkspace.open({ projectDir, config });
  if (!workspace.ok) {
    return workspace;
  }
  const sessions = new SessionStore(workspace.value);
  const log = new CommandLog(context.correlationId);
  log.record("command.started", { command, preset: presetName });

  const warnings: string[] = [];
  if (missingFfmpeg !== undefined && isVideoCheckOn(preset.check)) {
    warnings.push(`the finished video will not be checked: ${missingFfmpeg}`);
  }
  const reconciled = await reconcileOrphanedSessions(sessions, workspace.value, await liveCorrelationIds(workspace.value));
  if (reconciled.length > 0) {
    warnings.push(`marked ${reconciled.length} session(s) left active by an interrupted command as failed: ${reconciled.join(", ")}`);
    log.record("sessions.reconciled", { sessions: reconciled });
  }
  if (before !== undefined) {
    const checked = await before(config, workspace.value, sessions);
    if (!checked.ok) {
      return checked;
    }
  }

  let recorder: CaptureRecorder;
  let portableSecrets: readonly string[] = [];
  if (recorderConfig.kind === "movie") {
    recorder = { kind: "movie", config: recorderConfig };
  } else if (recorderConfig.kind === "window") {
    const prepared: Result<HelperCommand> = await prepareWindowHelper(context.windowHelper);
    if (!prepared.ok) {
      return prepared;
    }
    recorder = { kind: "window", config: recorderConfig, helper: prepared.value };
  } else {
    const prepared = await prepareRecorder(config, preset, context.env);
    if (!prepared.ok) {
      return prepared;
    }
    portableSecrets = prepared.value.secrets;
    recorder = {
      kind: "obs",
      obs: prepared.value.recorder,
      ...(prepared.value.scene === undefined ? {} : { scene: prepared.value.scene }),
    };
  }
  const release = await acquireRunLock(workspace.value, context.correlationId);
  log.record("preflight.passed", {
    recorder: recorder.kind,
    ...(recorder.kind === "obs" ? { obs: recorder.obs.obsVersion } : { fps: recorder.config.fps }),
    ffprobe: tools.ffprobe?.version,
    ffmpeg: tools.ffmpeg?.version,
  });
  return {
    ok: true,
    value: {
      config,
      projectDir,
      workspace: workspace.value,
      sessions,
      presetName,
      preset,
      tools,
      recorder,
      secrets: [...(config.obs?.passwordEnv === undefined ? [] : [context.env[config.obs.passwordEnv] ?? ""]), ...portableSecrets],
      log,
      warnings,
      release,
    },
  };
}

/** What a command contributes once the game is connected. */
export interface CapturePlan {
  readonly source: CaptureSource;
  readonly sessionId: string;
  /** Lifecycle event names on the master timeline, such as SCENARIO. */
  readonly label: "SCENARIO" | "REPLAY";
  /** Ask the adapter to prepare; resolves once it reports ready. */
  prepare(): Promise<Result<AdapterOperation>>;
  /** Record the job's terminal outcome, such as updating a scenario session. */
  finish?(status: "completed" | "failed" | "cancelled"): Promise<void>;
}

function parseTake(value: unknown): Result<number | undefined> {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  const take = Number(value);
  if (typeof value !== "string" || !Number.isInteger(take) || take < 1) {
    return { ok: false, error: cappyError("USAGE_INVALID", "--take must be a positive integer", "capture") };
  }
  return { ok: true, value: take };
}

/**
 * Launch the game and run one capture job end to end: plan, take, ready,
 * the recording (a confirmed OBS start and stop, or the movie recorder's
 * offline frames), operation, verified master, probe, derivatives, and
 * manifest. Every exit path stops the recording Cappy started, writes a
 * diagnostic manifest once a session is known, closes the game, removes
 * scratch frames, and flushes the log.
 */
export async function executeCapture(
  context: CommandContext,
  command: string,
  setup: CaptureSetup,
  job: JobState,
  plan: (connection: AdapterConnection) => Promise<Result<CapturePlan>>,
): Promise<CommandResult<CaptureReport>> {
  const { config, workspace, recorder, log, warnings } = setup;
  const obs: ObsRecorder | undefined = recorder.kind === "obs" ? recorder.obs : undefined;
  const options = { correlationId: context.correlationId };
  const captureId = newId("cap");
  const directory = `captures/${captureId}`;
  const startedAt = new Date().toISOString();
  const artifacts: Artifact[] = [];
  const checks: { name: string; passed: boolean; detail?: string }[] = [];
  let events: readonly TimelineEvent[] = [];
  let timeline: TimelineEvent[] = [];
  let sync: CaptureSync | undefined;
  let movie: MovieRecording | undefined;
  let videoCheck: VideoCheck | undefined;
  let movieCapture: MovieCapture | undefined;
  /** The window recorder while its file has not been collected. */
  let windowRecording: WindowRecorder | undefined;
  let recordedWindow: RecordedWindow | undefined;
  let captured: CapturePlan | undefined;
  let take: number | undefined;
  let manifestPath: string | undefined;
  let game: GameSession | undefined;
  let interrupts: Interrupts | undefined;
  let negotiated: AdapterConnection["negotiated"] | undefined;

  const report = (): CaptureReport => ({
    captureId,
    state: job.state,
    ...(captured === undefined ? {} : { source: captured.source, sessionId: captured.sessionId }),
    ...(captured?.source.kind === "scenario"
      ? { scenario: { id: captured.source.scenarioId, parameters: captured.source.parameters } }
      : {}),
    ...(take === undefined ? {} : { take }),
    preset: setup.presetName,
    recorder: recorder.kind,
    ...(recorder.kind === "obs"
      ? { obs: { version: recorder.obs.obsVersion, ...(recorder.scene === undefined ? {} : { scene: recorder.scene }) } }
      : {}),
    ...(movie === undefined ? {} : { movie: movieSummary(movie) }),
    ...(recordedWindow === undefined ? {} : { window: recordedWindow }),
    artifacts,
    ...(manifestPath === undefined ? {} : { manifest: manifestPath }),
    log: log.path,
    events,
    timeline,
    ...(sync === undefined ? {} : { sync }),
  });

  const manifest = (
    status: ArtifactManifest["status"],
    plan: CapturePlan,
    adapter: NonNullable<typeof negotiated>,
    error?: CappyError,
  ): ArtifactManifest => ({
    manifestVersion: 1,
    status,
    identity: {
      captureId,
      sessionId: plan.sessionId,
      take: take ?? 1,
      project: { id: config.project.id, name: config.project.name },
      source: plan.source,
      correlationId: context.correlationId,
      ...(Object.keys(setup.preset.presentation).length === 0 ? {} : { presentation: setup.preset.presentation }),
    },
    build: {
      cappyVersion: CAPPY_VERSION,
      ...(requestedBuild(context) === undefined ? {} : { name: requestedBuild(context) }),
      adapter: adapter.adapter,
      ...(adapter.build === undefined ? {} : { gameBuild: adapter.build }),
      protocolVersion: String(adapter.protocolVersion),
      capabilities: [...adapter.capabilities],
    },
    timing: {
      startedAt,
      endedAt: new Date().toISOString(),
      ...(sync === undefined ? {} : { sync }),
      timeline: timeline.length > 0 ? timeline : [...events],
    },
    tooling: {
      ...(recorder.kind === "obs"
        ? {
            obs: {
              version: recorder.obs.obsVersion,
              obsWebSocketVersion: recorder.obs.obsWebSocketVersion,
              ...(recorder.scene === undefined ? {} : { scene: recorder.scene }),
            },
          }
        : {}),
      ...(recorder.kind === "window" && recordedWindow !== undefined
        ? { window: { version: CAPPY_VERSION, ...recordedWindow, fps: recorder.config.fps, audio: recorder.config.audio } }
        : {}),
      ...(setup.tools.ffmpeg === undefined ? {} : { ffmpeg: { version: setup.tools.ffmpeg.version } }),
      ...(setup.tools.ffprobe === undefined ? {} : { ffprobe: { version: setup.tools.ffprobe.version } }),
      preset: { name: setup.presetName, fingerprint: presetFingerprint(setup.preset) },
    },
    artifacts,
    ...(movie === undefined ? {} : { movie }),
    ...(videoCheck === undefined ? {} : { videoCheck }),
    result: { warnings, checks, ...(error === undefined ? {} : { error: { code: error.code, message: error.message } }) },
  });

  const fail = async (error: CappyError): Promise<CommandResult<CaptureReport>> => {
    await obs?.abort(config.timeouts.obsMs);
    warnings.push(...(obs?.takeWarnings() ?? []));
    if (windowRecording !== undefined) {
      // What was recorded until now is a complete file; keep it for a person to look at.
      const partial: Result<Artifact> = await collectWindowMaster(windowRecording, workspace, directory);
      windowRecording = undefined;
      if (partial.ok) {
        artifacts.push(partial.value);
      }
      log.record("recording.ended", partial.ok ? { path: partial.value.path, bytes: partial.value.bytes } : { code: partial.error.code });
    }
    const cancelled = error.code === "OPERATION_CANCELLED" && job.state !== "finalizing" && job.state !== "processing";
    job.to(cancelled ? "cancelled" : "failed");
    log.record(`job.${job.state}`, { code: error.code, message: error.message });
    if (captured !== undefined && negotiated !== undefined) {
      await captured.finish?.(cancelled ? "cancelled" : "failed");
      const written = await writeManifest(
        workspace,
        directory,
        manifest(cancelled ? "cancelled" : "failed", captured, negotiated, error),
        setup.secrets,
      );
      if (written.ok) {
        manifestPath = `${directory}/manifest.json`;
        log.record("manifest.written", { path: manifestPath, status: written.value.status });
      }
    }
    return commandFailure(command, error, { ...options, warnings, data: report() });
  };

  let gameClosed: boolean = false;
  const closeGame = async (graceMs?: number): Promise<void> => {
    if (game !== undefined && !gameClosed) {
      gameClosed = true;
      const exit = await game.close(graceMs);
      log.record("game.closed", { exitCode: exit.exitCode, signal: exit.signal });
    }
  };

  try {
    const takeFlag = parseTake(context.flags["take"]);
    if (!takeFlag.ok) {
      return await fail(takeFlag.error);
    }
    job.to("preparing_game");
    if (recorder.kind === "movie") {
      const prepared: Result<MovieCapture> = await prepareMovieCapture(workspace, directory, recorder.config);
      if (!prepared.ok) {
        return await fail(prepared.error);
      }
      movieCapture = prepared.value;
    }
    const launched: Result<GameSession> = await launchGame({
      config,
      projectDir: setup.projectDir,
      env: context.env,
      signal: context.signal,
      onAddonWarning: (warning: string): void => {
        warnings.push(warning);
        log.record("addon.stale", { warning });
      },
      ...(movieCapture === undefined ? {} : { movie: movieCapture.launch }),
    });
    if (!launched.ok) {
      return await fail(launched.error);
    }
    game = launched.value;
    const { connection } = game;
    negotiated = connection.negotiated;
    log.record("game.connected", {
      adapter: negotiated.adapter,
      protocol: negotiated.protocolVersion,
      capabilities: negotiated.capabilities,
    });
    interrupts = context.listenForInterrupts();

    // The movie recorder trims to the frames the adapter reports, so it needs a frame_exact adapter.
    if (recorder.kind === "movie" && missingCapabilities(connection.capabilities, ["frame_exact"]).length > 0) {
      return await fail(
        cappyError(
          "CAPABILITY_MISSING",
          "the movie recorder needs an adapter that reports frames (frame_exact); is the game rendering offline?",
          command,
          {
            details: { missing: ["frame_exact"], advertised: connection.capabilities },
            retryable: false,
          },
        ),
      );
    }

    const planned = await plan(connection);
    if (!planned.ok) {
      return await fail(planned.error);
    }
    captured = planned.value;

    // Takes: explicit takes must be unused and never retired; otherwise one
    // past the highest successful or retired take.
    if (takeFlag.value !== undefined) {
      const key = sourceKey(captured.source);
      const used = (await successfulManifests(workspace)).some(
        (existing) => sourceKey(existing.identity.source) === key && existing.identity.take === takeFlag.value,
      );
      const retired = (await workspace.retiredTakes(key)).includes(takeFlag.value);
      if (used || retired) {
        const message = retired
          ? `take ${takeFlag.value} was retired by cleanup; take numbers are never reissued`
          : `take ${takeFlag.value} already has a successful capture; takes are never overwritten`;
        return await fail(cappyError("TAKE_EXISTS", message, command, { details: { take: takeFlag.value, retired }, retryable: false }));
      }
      take = takeFlag.value;
    } else {
      take = await nextTake(workspace, captured.source);
    }
    log.record("take.allocated", { captureId, take, source: captured.source, sessionId: captured.sessionId });

    const prepared = await captured.prepare();
    if (!prepared.ok) {
      return await fail(prepared.error);
    }
    const operation = prepared.value;
    job.to("ready");
    log.record("operation.ready", { op: operation.id, kind: operation.kind });

    // OBS records in real time from a confirmed start; the movie recorder's game is already writing every frame.
    let recording: RecordingStarted | undefined;
    if (obs !== undefined) {
      const started: Result<RecordingStarted> = await obs.start(config.timeouts.obsMs);
      if (!started.ok) {
        await operation.cancel("OBS did not start recording");
        return await fail(started.error);
      }
      recording = started.value;
      checks.push({ name: "obs.recording.started", passed: true });
      log.record("recording.started", {
        requestedAt: started.value.requestedAt.toISOString(),
        confirmedAt: started.value.confirmedAt.toISOString(),
      });
    }
    if (recorder.kind === "window") {
      const started: Result<WindowRecorder> = await startWindowRecording(recorder.helper, recorder.config, workspace, directory, {
        gameGroup: game.process.pid,
        cancel: interrupts.cancel,
      });
      if (!started.ok) {
        await operation.cancel("the window recorder did not start");
        return await fail(started.error);
      }
      windowRecording = started.value;
      recordedWindow = started.value.window;
      checks.push({ name: "window.recording.started", passed: true });
      log.record("recording.started", { window: recordedWindow, uncertaintyMs: started.value.uncertaintyMs });
    }
    const recordingConfirmed = performance.now();
    job.to("recording");
    context.progress(
      recorder.kind === "movie"
        ? `Rendering ${captureId} (take ${take}) at ${recorder.config.fps} fps, offline. Ctrl+C cancels.\n`
        : `Recording ${captureId} (take ${take}). Ctrl+C cancels.\n`,
    );

    const started = await operation.start(config.timeouts.readyMs);
    if (!started.ok) {
      return await fail(started.error);
    }
    const operationStarted = performance.now();
    log.record("operation.started", {
      op: operation.id,
      ...(operation.startedFrame === undefined ? {} : { frame: operation.startedFrame }),
    });

    const never = new Promise<never>(() => undefined);
    const ending = await Promise.race([
      operation.completion.then((result) => ({ kind: "settled" as const, result })),
      interrupts.cancel.then(() => ({ kind: "cancel" as const })),
      interrupts.stop.then(() => ({ kind: "stop" as const })),
      (obs?.failed ?? never).then((error: CappyError) => ({ kind: "obs" as const, error })),
      (windowRecording?.interrupted ?? never).then((error: CappyError) => ({ kind: "window" as const, error })),
    ]);
    let outcome: Result<OperationOutcome>;
    if (ending.kind === "cancel") {
      outcome = await operation.cancel("capture cancelled by the developer");
    } else if (ending.kind === "stop") {
      operation.stop();
      outcome = await operation.completion;
    } else if (ending.kind === "obs") {
      // The recorder is gone or is not recording the game, so the operation cannot be captured; report why.
      await operation.cancel(isPictureError(ending.error) ? ending.error.message : "OBS disconnected");
      outcome = { ok: false, error: ending.error };
    } else if (ending.kind === "window") {
      await operation.cancel("the window recording ended");
      outcome = { ok: false, error: ending.error };
    } else {
      outcome = ending.result;
    }
    const operationEnded = performance.now();
    events = operation.events;
    if (obs !== undefined) {
      const missing: CappyError | undefined = outcome.ok ? obs.missingWindow() : undefined;
      if (missing !== undefined) {
        outcome = { ok: false, error: missing };
      }
      checks.push(...obs.checks);
    }
    if (!outcome.ok) {
      if (obs !== undefined && recording !== undefined && isPictureError(outcome.error)) {
        const kept: Result<Artifact> = await collectMaster(obs, recording, workspace, directory, config.timeouts.obsMs);
        if (kept.ok) {
          artifacts.push(kept.value);
          log.record("master.kept", { path: kept.value.path, code: outcome.error.code });
        }
      }
      return await fail(outcome.error);
    }
    checks.push({ name: `${captured.label.toLowerCase()}.completed`, passed: true });
    log.record("operation.completed", {
      op: operation.id,
      events: events.length,
      ...(outcome.value.completedFrame === undefined ? {} : { frame: outcome.value.completedFrame }),
    });

    job.to("finalizing");
    let master: Artifact;
    let masterDurationMs: number | undefined;
    if (recorder.kind === "movie" && movieCapture !== undefined) {
      const frames = operationFrames(operation.startedFrame, outcome.value.completedFrame, command);
      if (!frames.ok) {
        return await fail(frames.error);
      }
      // The game quits once Cappy disconnects; waiting lets it finish writing its frames and audio.
      await closeGame(MOVIE_EXIT_GRACE_MS);
      const placed = movieTimeline(events, frames.value, recorder.config.fps, captured.label, context.correlationId, () => newId("evt"));
      timeline = placed.timeline;
      warnings.push(...placed.warnings);
      sync = { reference: "movie_frames", adapterOffsetMs: 0, uncertaintyMs: 0, fps: recorder.config.fps };
      log.record("movie.frames", { start: frames.value.start, end: frames.value.end });

      job.to("processing");
      const produced = await produceMovieMaster(
        movieCapture,
        frames.value,
        workspace,
        directory,
        { ffmpeg: setup.tools.ffmpeg ?? missingTool("ffmpeg"), ffprobe: setup.tools.ffprobe ?? missingTool("ffprobe") },
        config.timeouts.processMs,
      );
      if (!produced.ok) {
        checks.push({ name: "movie.master", passed: false, detail: produced.error.message });
        return await fail(produced.error);
      }
      const [published, ...extra] = produced.value.artifacts;
      if (published === undefined) {
        return await fail(cappyError("INTERNAL_ERROR", "the movie recorder produced no master", command));
      }
      master = published;
      movie = produced.value.movie;
      masterDurationMs = produced.value.durationMs;
      artifacts.push(master, ...extra);
      checks.push(...produced.value.checks);
      warnings.push(...produced.value.warnings);
      log.record("master.published", { path: master.path, bytes: master.bytes, sha256: master.sha256, frames: movie.frameCount });
    } else if (obs !== undefined && recording !== undefined) {
      const stopped: Result<string> = await obs.stop(config.timeouts.obsMs);
      if (!stopped.ok) {
        return await fail(stopped.error);
      }
      warnings.push(...obs.takeWarnings());
      const recordingStopped: number = performance.now();
      log.record("recording.stopped", { outputPath: stopped.value });

      // Put controller and adapter events on the master's clock.
      const offset: number = operationStarted - recordingConfirmed;
      sync = {
        reference: "obs_recording_confirmed",
        adapterOffsetMs: round(offset),
        uncertaintyMs: Math.max(0, recording.confirmedAt.getTime() - recording.requestedAt.getTime()),
      };
      const lifecycle = (type: string, at: number): TimelineEvent => ({
        id: newId("evt"),
        source: "cappy",
        seq: 0,
        t: round(Math.max(0, at - recordingConfirmed)),
        type,
        correlationId: context.correlationId,
      });
      timeline = [
        lifecycle("RECORDING_STARTED", recordingConfirmed),
        lifecycle(`${captured.label}_STARTED`, operationStarted),
        ...events.map((event) => ({ ...event, t: round(offset + event.t) })),
        lifecycle(`${captured.label}_COMPLETED`, operationEnded),
        lifecycle("RECORDING_STOPPED", recordingStopped),
      ].map((event, seq: number) => ({ ...event, seq }));

      const published = await publishMaster(stopped.value, recording, obs.obsVersion, workspace, directory);
      if (!published.ok) {
        return await fail(published.error);
      }
      checks.push({ name: "obs.recording.stopped", passed: true }, { name: "master.file", passed: true });
      log.record("master.published", { path: published.value.path, bytes: published.value.bytes, sha256: published.value.sha256 });

      job.to("processing");
      const masterHost: string = workspace.managed(published.value.path)?.hostPath ?? "";
      const probe = await probeMedia(setup.tools.ffprobe?.path ?? "ffprobe", masterHost, { timeoutMs: config.timeouts.processMs });
      if (!probe.ok) {
        artifacts.push(published.value);
        return await fail(probe.error);
      }
      master = {
        ...published.value,
        ...(probe.value.durationMs === undefined ? {} : { durationMs: probe.value.durationMs }),
        ...(probe.value.width === undefined ? {} : { width: probe.value.width }),
        ...(probe.value.height === undefined ? {} : { height: probe.value.height }),
      };
      masterDurationMs = probe.value.durationMs;
      artifacts.push(master);
      checks.push({
        name: "master.probe",
        passed: true,
        detail: `${probe.value.formatName}, ${probe.value.videoCodec ?? "unknown codec"}`,
      });
    } else if (recorder.kind === "window" && windowRecording !== undefined) {
      const recording: WindowRecorder = windowRecording;
      const recordingStopped: number = performance.now();
      windowRecording = undefined;
      const collected: Result<Artifact> = await collectWindowMaster(recording, workspace, directory);
      if (!collected.ok) {
        return await fail(collected.error);
      }
      const placed = windowTimeline(
        events,
        { firstFrameAt: recording.firstFrameAt, operationStarted, operationEnded, recordingStopped },
        captured.label,
        context.correlationId,
        () => newId("evt"),
      );
      timeline = placed.timeline;
      sync = {
        reference: "window_first_frame",
        adapterOffsetMs: placed.adapterOffsetMs,
        uncertaintyMs: round(recording.uncertaintyMs),
        fps: recorder.config.fps,
      };
      checks.push({ name: "window.recording.stopped", passed: true });
      log.record("master.published", { path: collected.value.path, bytes: collected.value.bytes, sha256: collected.value.sha256 });

      job.to("processing");
      const masterHost: string = workspace.managed(collected.value.path)?.hostPath ?? "";
      const probe = await probeMedia(setup.tools.ffprobe?.path ?? "ffprobe", masterHost, { timeoutMs: config.timeouts.processMs });
      if (!probe.ok) {
        artifacts.push(collected.value);
        return await fail(probe.error);
      }
      masterDurationMs = probe.value.durationMs;
      master = {
        ...collected.value,
        width: recording.window.width,
        height: recording.window.height,
        ...(masterDurationMs === undefined ? {} : { durationMs: masterDurationMs }),
      };
      artifacts.push(master);
      checks.push({
        name: "master.probe",
        passed: true,
        detail: `${probe.value.formatName}, ${probe.value.videoCodec ?? "unknown codec"}`,
      });
    } else {
      return await fail(cappyError("INTERNAL_ERROR", "the capture has no recorder", command));
    }

    const masterHost: string = workspace.managed(master.path)?.hostPath ?? "";
    // The finished-video check (SPEC 30), before anything is made from the master.
    const { ffmpeg, ffprobe } = setup.tools;
    const checked: Result<VideoJudgement | undefined> =
      ffmpeg === undefined || ffprobe === undefined
        ? { ok: true, value: undefined }
        : await checkVideo(setup.preset.check, { ffmpeg: ffmpeg.path, ffprobe: ffprobe.path }, masterHost, config.timeouts.processMs);
    if (!checked.ok) {
      // A preset that never asked for the check keeps its capture when the check cannot run.
      if (setup.preset.check === undefined) {
        warnings.push(checked.error.message);
        log.record("video.unchecked", { code: checked.error.code, message: checked.error.message });
      } else {
        checks.push({ name: "video.check", passed: false, detail: checked.error.message });
        return await fail(checked.error);
      }
    } else if (checked.value !== undefined) {
      videoCheck = checked.value.report;
      checks.push(...checked.value.checks);
      warnings.push(...checked.value.warnings);
      log.record("video.checked", { black: videoCheck.black.verdict, frozen: videoCheck.frozen.verdict, sound: videoCheck.sound.verdict });
      if (checked.value.failure !== undefined) {
        return await fail(checked.value.failure);
      }
    }
    const timing = {
      timeline,
      ...(masterDurationMs === undefined ? {} : { masterDurationMs }),
    };
    for (const planned of setup.preset.derivatives) {
      // `occurrence: "every"` turns one preset derivative into one output per matching event.
      const expanded = expandDerivative(planned, timing);
      if (!expanded.ok) {
        log.record("derivative.failed", { role: planned.role, required: planned.required, code: expanded.error.code });
        if (planned.required) {
          checks.push({ name: `derivative.${planned.role}`, passed: false, detail: expanded.error.message });
          return await fail(expanded.error);
        }
        warnings.push(`optional derivative "${planned.role}" was skipped: ${expanded.error.message}`);
        continue;
      }
      warnings.push(...expanded.value.warnings);
      for (const derivative of expanded.value.derivatives) {
        const produced = await produceDerivative(derivative, { hostPath: masterHost }, workspace, directory, {
          ffmpeg: { path: setup.tools.ffmpeg?.path ?? "ffmpeg", version: setup.tools.ffmpeg?.version ?? "unknown" },
          ffprobe: setup.tools.ffprobe?.path ?? "ffprobe",
          timeoutMs: config.timeouts.processMs,
          timing,
        });
        if (!produced.ok) {
          log.record("derivative.failed", { role: derivative.role, required: derivative.required, code: produced.error.code });
          if (derivative.required) {
            checks.push({ name: `derivative.${derivative.role}`, passed: false, detail: produced.error.message });
            return await fail(produced.error);
          }
          warnings.push(`optional derivative "${derivative.role}" was skipped: ${produced.error.message}`);
          continue;
        }
        const { media, warnings: timingWarnings, ...artifact } = produced.value;
        warnings.push(...timingWarnings);
        artifacts.push(artifact);
        checks.push({ name: `derivative.${derivative.role}`, passed: true });
        log.record("derivative.published", { role: derivative.role, path: artifact.path, format: media.formatName });
      }
    }

    await captured.finish?.("completed");
    const written = await writeManifest(workspace, directory, manifest("succeeded", captured, negotiated), setup.secrets);
    if (!written.ok) {
      return await fail(written.error);
    }
    manifestPath = `${directory}/manifest.json`;
    job.to("succeeded");
    log.record("job.succeeded", { captureId, manifest: manifestPath });
    return commandSuccess(command, report(), { ...options, warnings });
  } finally {
    await closeGame(recorder.kind === "movie" ? MOVIE_EXIT_GRACE_MS : undefined);
    await obs?.close();
    if (recorder.kind === "window") {
      await windowRecording?.stop();
      await discardScratch(workspace, `${directory}/${WINDOW_SCRATCH}`);
    }
    if (movieCapture !== undefined) {
      await discardMovieFrames(workspace, directory);
    }
    interrupts?.dispose();
    log.record("command.finished", { state: job.state });
    await log.flush(workspace);
    await setup.release();
  }
}

function missingTool(tool: "ffmpeg" | "ffprobe"): ToolInfo {
  return { tool, path: tool, version: "unknown" };
}

/** A movie recording without its frame hashes, for command output. */
function movieSummary(movie: MovieRecording): Omit<MovieRecording, "frameHashes"> {
  return {
    fps: movie.fps,
    sourceFrames: movie.sourceFrames,
    frameCount: movie.frameCount,
    width: movie.width,
    height: movie.height,
    audio: movie.audio,
  };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
