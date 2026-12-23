import {
  type Artifact,
  type ArtifactManifest,
  CAPPY_VERSION,
  type CappyError,
  type CaptureJobState,
  type CaptureSource,
  type MovieRecording,
  type Result,
  type ScenarioParameters,
  type TimelineEvent,
  type VideoCheck,
  newId,
} from "@uppercut-labs/cappy-internal-core";
import type { AdapterOperation, NegotiatedAdapter } from "@uppercut-labs/cappy-internal-protocol";
import type { RecordedWindow } from "@uppercut-labs/cappy-internal-window";
import { assertNever } from "./assert-never.js";
import type { CaptureRecorder, CaptureSetup, JobState } from "./capture-setup.js";
import type { CommandContext } from "./context.js";
import { type VerificationCheck, presetFingerprint } from "./manifest.js";
import { requestedBuild } from "./project.js";

export type CaptureSync = {
  readonly reference: "obs_recording_confirmed" | "movie_frames" | "window_first_frame";
  readonly adapterOffsetMs: number;
  readonly uncertaintyMs: number;
  /** movie_frames and window_first_frame: the master's frame rate. */
  readonly fps?: number;
};

/** A movie recording without its frame hashes, for command output. */
type MovieSummary = Omit<MovieRecording, "frameHashes">;

type CapturedScenario = {
  readonly id: string;
  readonly parameters: ScenarioParameters;
};

type ReportedObs = {
  readonly version: string;
  readonly scene?: string;
};

export type CaptureReport = {
  readonly captureId: string;
  readonly state: CaptureJobState;
  readonly source?: CaptureSource;
  /** Present for scenario captures. */
  readonly scenario?: CapturedScenario;
  /** Session the manifest identifies: the scenario session, or the replayed session. */
  readonly sessionId?: string;
  readonly take?: number;
  readonly preset: string;
  readonly recorder: CaptureRecorder["kind"];
  /** The OBS recorder, when it made the master. */
  readonly obs?: ReportedObs;
  /** The movie recorder's frames, when it made the master. Frame hashes are in the manifest. */
  readonly movie?: MovieSummary;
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
};

/** How a run ended, for the session it belongs to. */
export type SessionEnding = "completed" | "failed" | "cancelled";

/** What a command contributes once the game is connected. */
export interface CapturePlan {
  readonly source: CaptureSource;
  readonly sessionId: string;
  /** Lifecycle event names on the master timeline, such as SCENARIO. */
  readonly label: "SCENARIO" | "REPLAY";
  /** Ask the adapter to prepare; resolves once it reports ready. */
  prepare(): Promise<Result<AdapterOperation>>;
  /** Record the job's terminal outcome, such as updating a scenario session. */
  finish?(status: SessionEnding): Promise<void>;
}

/** What a capture has produced so far. Each stage adds to it; the report and the manifest read it. */
export type CaptureProgress = {
  readonly captureId: string;
  /** The capture's directory in the managed workspace. */
  readonly directory: string;
  readonly startedAt: string;
  readonly artifacts: Artifact[];
  readonly checks: VerificationCheck[];
  negotiated: NegotiatedAdapter | undefined;
  plan: CapturePlan | undefined;
  take: number | undefined;
  /** Adapter events as reported, with operation-relative times. */
  events: readonly TimelineEvent[];
  /** Controller and adapter events on the master's clock; empty until there is a master to place them on. */
  timeline: TimelineEvent[];
  sync: CaptureSync | undefined;
  movie: MovieRecording | undefined;
  window: RecordedWindow | undefined;
  videoCheck: VideoCheck | undefined;
  manifestPath: string | undefined;
};

/** One running capture: what it was set up with, and what it has produced. */
export type RunningCapture = {
  readonly context: CommandContext;
  readonly command: string;
  readonly setup: CaptureSetup;
  readonly job: JobState;
  readonly progress: CaptureProgress;
};

export function newProgress(): CaptureProgress {
  const captureId: string = newId("cap");
  return {
    captureId,
    directory: `captures/${captureId}`,
    startedAt: new Date().toISOString(),
    artifacts: [],
    checks: [],
    negotiated: undefined,
    plan: undefined,
    take: undefined,
    events: [],
    timeline: [],
    sync: undefined,
    movie: undefined,
    window: undefined,
    videoCheck: undefined,
    manifestPath: undefined,
  };
}

function movieSummary(movie: MovieRecording): MovieSummary {
  return {
    fps: movie.fps,
    sourceFrames: movie.sourceFrames,
    frameCount: movie.frameCount,
    width: movie.width,
    height: movie.height,
    audio: movie.audio,
  };
}

function reportedObs(recorder: CaptureRecorder): ReportedObs | undefined {
  return recorder.kind === "obs"
    ? { version: recorder.obs.obsVersion, ...(recorder.scene === undefined ? {} : { scene: recorder.scene }) }
    : undefined;
}

/** The capture as a command reports it, at whatever stage it is. */
export function captureReport(capture: RunningCapture): CaptureReport {
  const { setup, job, progress }: RunningCapture = capture;
  const { captureId, plan, take, movie, window, artifacts, manifestPath, events, timeline, sync }: CaptureProgress = progress;
  const obs: ReportedObs | undefined = reportedObs(setup.recorder);
  return {
    captureId,
    state: job.state,
    ...(plan === undefined ? {} : { source: plan.source, sessionId: plan.sessionId }),
    ...(plan?.source.kind === "scenario" ? { scenario: { id: plan.source.scenarioId, parameters: plan.source.parameters } } : {}),
    ...(take === undefined ? {} : { take }),
    preset: setup.presetName,
    recorder: setup.recorder.kind,
    ...(obs === undefined ? {} : { obs }),
    ...(movie === undefined ? {} : { movie: movieSummary(movie) }),
    ...(window === undefined ? {} : { window }),
    artifacts,
    ...(manifestPath === undefined ? {} : { manifest: manifestPath }),
    log: setup.log.path,
    events,
    timeline,
    ...(sync === undefined ? {} : { sync }),
  };
}

/** The manifest's entry for the recorder, where the recorder is a tool of its own. */
function recorderTooling(
  recorder: CaptureRecorder,
  window: RecordedWindow | undefined,
): Pick<ArtifactManifest["tooling"], "obs" | "window"> {
  switch (recorder.kind) {
    case "obs":
      return {
        obs: {
          version: recorder.obs.obsVersion,
          obsWebSocketVersion: recorder.obs.obsWebSocketVersion,
          ...(recorder.scene === undefined ? {} : { scene: recorder.scene }),
        },
      };
    case "movie":
      return {};
    case "window":
      return window === undefined
        ? {}
        : { window: { version: CAPPY_VERSION, ...window, fps: recorder.config.fps, audio: recorder.config.audio } };
    default:
      return assertNever(recorder);
  }
}

/** The capture's manifest, once the game is connected and the plan is made. */
export function captureManifest(
  capture: RunningCapture,
  status: ArtifactManifest["status"],
  plan: CapturePlan,
  negotiated: NegotiatedAdapter,
  error?: CappyError,
): ArtifactManifest {
  const { context, setup, progress }: RunningCapture = capture;
  const { config, preset, tools }: CaptureSetup = setup;
  const { sync, movie, videoCheck }: CaptureProgress = progress;
  const build: string | undefined = requestedBuild(context);
  return {
    manifestVersion: 1,
    status,
    identity: {
      captureId: progress.captureId,
      sessionId: plan.sessionId,
      take: progress.take ?? 1,
      project: { id: config.project.id, name: config.project.name },
      source: plan.source,
      correlationId: context.correlationId,
      ...(Object.keys(preset.presentation).length === 0 ? {} : { presentation: preset.presentation }),
    },
    build: {
      cappyVersion: CAPPY_VERSION,
      ...(build === undefined ? {} : { name: build }),
      adapter: negotiated.adapter,
      ...(negotiated.build === undefined ? {} : { gameBuild: negotiated.build }),
      protocolVersion: String(negotiated.protocolVersion),
      capabilities: [...negotiated.capabilities],
    },
    timing: {
      startedAt: progress.startedAt,
      endedAt: new Date().toISOString(),
      ...(sync === undefined ? {} : { sync }),
      timeline: progress.timeline.length > 0 ? progress.timeline : [...progress.events],
    },
    tooling: {
      ...recorderTooling(setup.recorder, progress.window),
      ...(tools.ffmpeg === undefined ? {} : { ffmpeg: { version: tools.ffmpeg.version } }),
      ffprobe: { version: tools.ffprobe.version },
      preset: { name: setup.presetName, fingerprint: presetFingerprint(preset) },
    },
    artifacts: progress.artifacts,
    ...(movie === undefined ? {} : { movie }),
    ...(videoCheck === undefined ? {} : { videoCheck }),
    result: {
      warnings: setup.warnings,
      checks: progress.checks,
      ...(error === undefined ? {} : { error: { code: error.code, message: error.message } }),
    },
  };
}
