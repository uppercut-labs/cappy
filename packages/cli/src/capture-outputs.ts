import {
  type Artifact,
  type CappyError,
  type DerivativeSpec,
  type Result,
  type TimelineEvent,
  err,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import {
  type DeriveOptions,
  type MediaInfo,
  type OperationStart,
  type TimingContext,
  type ToolInfo,
  type VideoJudgement,
  checkVideo,
  expandDerivative,
  produceDerivative,
} from "@uppercut-labs/cappy-internal-media";
import type { RecordedMaster } from "./capture-recording.js";
import type { CaptureProgress, RunningCapture } from "./capture-report.js";
import { type CaptureSetup, ffmpegOf } from "./capture-setup.js";

/** What a preset derivative turns into: itself, or one output per event. */
type ExpandedDerivative = {
  readonly derivatives: DerivativeSpec[];
  readonly warnings: string[];
};

type ProducedDerivative = Artifact & {
  readonly media: MediaInfo;
  readonly warnings: readonly string[];
};

function masterFile(setup: CaptureSetup, master: Artifact): string {
  return setup.workspace.managed(master.path)?.hostPath ?? "";
}

function operationStart({ plan, timeline }: CaptureProgress): OperationStart | undefined {
  const started: TimelineEvent | undefined = timeline.find(
    ({ source, type }: TimelineEvent): boolean => source === "cappy" && plan !== undefined && type === `${plan.label}_STARTED`,
  );
  return started === undefined ? undefined : { name: plan?.label === "REPLAY" ? "replay" : "scenario", atMs: started.t };
}

/** The finished-video check (SPEC 30), before anything is made from the master. */
export async function checkFinishedVideo(capture: RunningCapture, master: RecordedMaster): Promise<Result<void>> {
  const { setup, progress }: RunningCapture = capture;
  const { check }: CaptureSetup["preset"] = setup.preset;
  const { ffmpeg, ffprobe }: CaptureSetup["tools"] = setup.tools;
  // Preflight found FFmpeg unless every check is off.
  if (ffmpeg === undefined) {
    return ok(undefined);
  }
  const checked: Result<VideoJudgement | undefined> = await checkVideo(
    check,
    { ffmpeg: ffmpeg.path, ffprobe: ffprobe.path },
    masterFile(setup, master.artifact),
    setup.config.timeouts.processMs,
    operationStart(progress),
  );
  if (checked.kind === "failed") {
    progress.checks.push({ name: "video.check", passed: false, detail: checked.error.message });
    return checked;
  }
  if (checked.value === undefined) {
    return ok(undefined);
  }
  const { report, checks, warnings, failure }: VideoJudgement = checked.value;
  progress.videoCheck = report;
  progress.checks.push(...checks);
  setup.warnings.push(...warnings);
  setup.log.record("video.checked", { black: report.black.verdict, frozen: report.frozen.verdict, sound: report.sound.verdict });
  return failure === undefined ? ok(undefined) : err(failure);
}

/** Make the preset's derivatives from the master. Only a required one can fail the capture. */
export async function produceDerivatives(capture: RunningCapture, master: RecordedMaster): Promise<Result<void>> {
  const { setup, progress }: RunningCapture = capture;
  const timing: TimingContext = {
    timeline: progress.timeline,
    ...(master.durationMs === undefined ? {} : { masterDurationMs: master.durationMs }),
  };
  const ffmpeg: ToolInfo = ffmpegOf(setup.tools);
  const options: DeriveOptions = {
    ffmpeg: { path: ffmpeg.path, version: ffmpeg.version },
    ffprobe: setup.tools.ffprobe.path,
    timeoutMs: setup.config.timeouts.processMs,
    timing,
  };
  /** Record that a derivative was not made; for a required one, this is the capture's failure. */
  const skip = (derivative: DerivativeSpec, error: CappyError): Result<void> => {
    const { role, required }: DerivativeSpec = derivative;
    setup.log.record("derivative.failed", { role, required, code: error.code });
    if (required) {
      progress.checks.push({ name: `derivative.${role}`, passed: false, detail: error.message });
      return err(error);
    }
    setup.warnings.push(`optional derivative "${role}" was skipped: ${error.message}`);
    return ok(undefined);
  };
  for (const planned of setup.preset.derivatives) {
    // `occurrence: "every"` turns one preset derivative into one output per matching event.
    const expanded: Result<ExpandedDerivative> = expandDerivative(planned, timing);
    if (expanded.kind === "failed") {
      const skipped: Result<void> = skip(planned, expanded.error);
      if (skipped.kind === "failed") {
        return skipped;
      }
      continue;
    }
    setup.warnings.push(...expanded.value.warnings);
    for (const derivative of expanded.value.derivatives) {
      const produced: Result<ProducedDerivative> = await produceDerivative(
        derivative,
        { hostPath: masterFile(setup, master.artifact) },
        setup.workspace,
        progress.directory,
        options,
      );
      if (produced.kind === "failed") {
        const skipped: Result<void> = skip(derivative, produced.error);
        if (skipped.kind === "failed") {
          return skipped;
        }
        continue;
      }
      const { media, warnings, ...artifact }: ProducedDerivative = produced.value;
      setup.warnings.push(...warnings);
      progress.artifacts.push(artifact);
      progress.checks.push({ name: `derivative.${derivative.role}`, passed: true });
      setup.log.record("derivative.published", { role: derivative.role, path: artifact.path, format: media.formatName });
    }
  }
  return ok(undefined);
}
