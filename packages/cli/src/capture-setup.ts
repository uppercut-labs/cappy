import {
  type CappyConfig,
  type CaptureJobState,
  type CapturePreset,
  type LoadedConfig,
  type MovieRecorderConfig,
  type RecorderConfig,
  type Result,
  type WindowRecorderConfig,
  canTransition,
  ok,
  recorderOf,
  assertNever,
} from "@uppercut-labs/cappy-internal-core";
import { type ToolInfo, isVideoCheckOn, locateTool, validateDerivatives } from "@uppercut-labs/cappy-internal-media";
import type { ObsRecorder } from "@uppercut-labs/cappy-internal-obs";
import { type HelperCommand, prepareWindowHelper } from "@uppercut-labs/cappy-internal-window";
import { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { type PreparedRecorder, type SelectedPreset, prepareRecorder, selectPreset } from "./capture.js";
import { type CommandContext, textFlag } from "./context.js";
import { CommandLog, acquireRunLock, liveCorrelationIds } from "./log.js";
import { checkMovieLaunch } from "./movie.js";
import { loadCommandConfig } from "./project.js";
import { SessionStore, reconcileOrphanedSessions, reconciledWarning } from "./sessions.js";

type ObsCaptureRecorder = { readonly kind: "obs"; readonly obs: ObsRecorder; readonly scene?: string };
type MovieCaptureRecorder = { readonly kind: "movie"; readonly config: MovieRecorderConfig };
export type WindowCaptureRecorder = { readonly kind: "window"; readonly config: WindowRecorderConfig; readonly helper: HelperCommand };

/**
 * The recorder a capture uses (SPEC 12): OBS records in real time, connected
 * during preflight; the movie recorder has the game render its frames offline;
 * the window recorder records the application's window with a helper program.
 */
export type CaptureRecorder = ObsCaptureRecorder | MovieCaptureRecorder | WindowCaptureRecorder;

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

export type CaptureTools = {
  readonly ffprobe: ToolInfo;
  /** Absent only when nothing about the capture strictly needs it. */
  readonly ffmpeg?: ToolInfo;
};

/** FFmpeg for a stage that preflight required it for. */
export function ffmpegOf(tools: CaptureTools): ToolInfo {
  return tools.ffmpeg ?? { tool: "ffmpeg", path: "ffmpeg", version: "unknown" };
}

export type CaptureSetup = {
  readonly config: CappyConfig;
  readonly projectDir: string;
  readonly workspace: ManagedWorkspace;
  readonly sessions: SessionStore;
  readonly presetName: string;
  readonly preset: CapturePreset;
  readonly tools: CaptureTools;
  readonly recorder: CaptureRecorder;
  /** Values that must not reach a manifest. */
  readonly secrets: readonly string[];
  readonly log: CommandLog;
  readonly warnings: string[];
  release(): Promise<void>;
};

/** A command's own check before the recorder is prepared, such as loading the session to replay. */
export type CapturePrecheck = (config: CappyConfig, workspace: ManagedWorkspace, sessions: SessionStore) => Promise<Result<unknown>>;

type LocatedTools = {
  readonly tools: CaptureTools;
  /** Why FFmpeg is missing, when the capture can go on without it. */
  readonly missingFfmpeg?: string;
};

type ReadyRecorder = {
  readonly recorder: CaptureRecorder;
  readonly secrets: readonly string[];
};

/** Find ffprobe, which every capture needs, and FFmpeg, which some can go without. */
async function locateCaptureTools(
  config: CappyConfig,
  preset: CapturePreset,
  projectDir: string,
  env: NodeJS.ProcessEnv,
): Promise<Result<LocatedTools>> {
  // The movie recorder encodes the master itself, and a written `check` decodes it.
  const needsFfmpeg: boolean =
    preset.derivatives.length > 0 || recorderOf(preset).kind === "movie" || (preset.check !== undefined && isVideoCheckOn(preset.check));
  const ffprobe: Result<ToolInfo> = await locateTool("ffprobe", config.tools, { projectDir, env });
  if (ffprobe.kind === "failed") {
    return ffprobe;
  }
  const ffmpeg: Result<ToolInfo> = await locateTool("ffmpeg", config.tools, { projectDir, env });
  if (ffmpeg.kind === "succeeded") {
    return ok({ tools: { ffprobe: ffprobe.value, ffmpeg: ffmpeg.value } });
  }
  return needsFfmpeg ? ffmpeg : ok({ tools: { ffprobe: ffprobe.value }, missingFfmpeg: ffmpeg.error.message });
}

/** Ready the preset's recorder: connect to OBS, or check that the window recorder can record here. */
async function readyRecorder(context: CommandContext, config: CappyConfig, preset: CapturePreset): Promise<Result<ReadyRecorder>> {
  const recorder: RecorderConfig = recorderOf(preset);
  switch (recorder.kind) {
    case "obs": {
      const prepared: Result<PreparedRecorder> = await prepareRecorder(config, preset, context.env);
      if (prepared.kind === "failed") {
        return prepared;
      }
      const { recorder: obs, scene, secrets }: PreparedRecorder = prepared.value;
      return ok({ recorder: { kind: "obs", obs, ...(scene === undefined ? {} : { scene }) }, secrets });
    }
    case "movie":
      return ok({ recorder: { kind: "movie", config: recorder }, secrets: [] });
    case "window": {
      const helper: Result<HelperCommand> = await prepareWindowHelper(context.windowHelper);
      return helper.kind === "succeeded"
        ? ok({ recorder: { kind: "window", config: recorder, helper: helper.value }, secrets: [] })
        : helper;
    }
    default:
      return assertNever(recorder);
  }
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
  before?: CapturePrecheck,
): Promise<Result<CaptureSetup>> {
  const loaded: Result<LoadedConfig> = await loadCommandConfig(context);
  if (loaded.kind === "failed") {
    return loaded;
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const selected: Result<SelectedPreset> = selectPreset(config, textFlag(context, "preset"));
  if (selected.kind === "failed") {
    return selected;
  }
  const { name: presetName, preset }: SelectedPreset = selected.value;
  const recorderConfig: RecorderConfig = recorderOf(preset);

  job.to("preflighting");
  if (recorderConfig.kind === "movie") {
    const launch: Result<void> = checkMovieLaunch(config.game, recorderConfig);
    if (launch.kind === "failed") {
      return launch;
    }
  }
  const derivativeOptions: Result<true> = validateDerivatives(preset.derivatives);
  if (derivativeOptions.kind === "failed") {
    return derivativeOptions;
  }
  const located: Result<LocatedTools> = await locateCaptureTools(config, preset, projectDir, context.env);
  if (located.kind === "failed") {
    return located;
  }
  const { tools, missingFfmpeg }: LocatedTools = located.value;
  const opened: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config });
  if (opened.kind === "failed") {
    return opened;
  }
  const workspace: ManagedWorkspace = opened.value;
  const sessions: SessionStore = new SessionStore(workspace);
  const log: CommandLog = new CommandLog(context.correlationId);
  log.record("command.started", { command, preset: presetName });

  const warnings: string[] = [];
  if (missingFfmpeg !== undefined && isVideoCheckOn(preset.check)) {
    warnings.push(`the finished video will not be checked: ${missingFfmpeg}`);
  }
  const reconciled: readonly string[] = await reconcileOrphanedSessions(sessions, workspace, await liveCorrelationIds(workspace));
  if (reconciled.length > 0) {
    warnings.push(reconciledWarning(reconciled));
    log.record("sessions.reconciled", { sessions: reconciled });
  }
  if (before !== undefined) {
    const checked: Result<unknown> = await before(config, workspace, sessions);
    if (checked.kind === "failed") {
      return checked;
    }
  }

  const ready: Result<ReadyRecorder> = await readyRecorder(context, config, preset);
  if (ready.kind === "failed") {
    return ready;
  }
  const { recorder }: ReadyRecorder = ready.value;
  const release: () => Promise<void> = await acquireRunLock(workspace, context.correlationId);
  log.record("preflight.passed", {
    recorder: recorder.kind,
    ...(recorder.kind === "obs" ? { obs: recorder.obs.obsVersion } : { fps: recorder.config.fps }),
    ffprobe: tools.ffprobe.version,
    ffmpeg: tools.ffmpeg?.version,
  });
  const passwordEnv: string | undefined = config.obs?.passwordEnv;
  return ok({
    config,
    projectDir,
    workspace,
    sessions,
    presetName,
    preset,
    tools,
    recorder,
    secrets: [...(passwordEnv === undefined ? [] : [context.env[passwordEnv] ?? ""]), ...ready.value.secrets],
    log,
    warnings,
    release,
  });
}
