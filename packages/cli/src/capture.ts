import path from "node:path";
import {
  type Artifact,
  type CappyConfig,
  type CappyError,
  type CapturePreset,
  type ErrorCode,
  type RecorderConfig,
  type Result,
  assertNever,
  cappyError,
  err,
  ok,
  recorderOf,
} from "@uppercut-labs/cappy-internal-core";
import {
  type AbandonedRecording,
  ObsRecorder,
  type PortableObs,
  type RecordingStarted,
  type VerifiedMaster,
  portableObsHost,
  startPortableObs,
  unansweredRequest,
  verifyMaster,
} from "@uppercut-labs/cappy-internal-obs";
import type { ManagedFile, ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".mkv": "video/x-matroska",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".flv": "video/x-flv",
  ".ts": "video/mp2t",
  ".webm": "video/webm",
};

export function mediaTypeFor(file: string): string {
  return MEDIA_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

export type SelectedPreset = {
  readonly name: string;
  readonly preset: CapturePreset;
};

/** The preset selected for a capture; an empty implicit preset when none are configured. */
export function selectPreset(config: CappyConfig, requested: string | undefined): Result<SelectedPreset> {
  const name: string | undefined = requested ?? config.defaultPreset;
  if (name === undefined) {
    return ok({ name: "default", preset: { derivatives: [], requiredCapabilities: [], presentation: {} } });
  }
  const preset: CapturePreset | undefined = Object.hasOwn(config.presets, name) ? config.presets[name] : undefined;
  if (preset === undefined) {
    return err(
      cappyError("PRESET_NOT_FOUND", `capture preset "${name}" is not defined`, "capture", {
        details: { preset: name, available: Object.keys(config.presets) },
        retryable: false,
      }),
    );
  }
  return ok({ name, preset });
}

/** The scene OBS will record, when one is known. */
type PreparedScene = { readonly scene?: string };

/** Errors about what OBS recorded, not about OBS: the recording is worth keeping to look at. */
const PICTURE_ERRORS: readonly ErrorCode[] = ["OBS_WINDOW_NOT_FOUND", "OBS_PICTURE_BLACK"];

export function isPictureError(error: CappyError): boolean {
  return PICTURE_ERRORS.includes(error.code);
}

export type PreparedRecorder = {
  readonly recorder: ObsRecorder;
  readonly scene?: string;
  /** A password that must not reach a manifest. */
  readonly secrets: readonly string[];
};

/**
 * OBS preflight: start the portable OBS when the project uses it, connect,
 * confirm OBS is idle, and validate the scene, or create a managed preset's.
 *
 * OBS can lock up on a change made while it loads. Only ending it helps then,
 * so a portable OBS that leaves a request unanswered is replaced once. The
 * user's own OBS is never restarted.
 *
 * When this does not succeed, a portable OBS it started has been closed.
 */
export async function prepareRecorder(
  config: CappyConfig,
  preset: CapturePreset,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<Result<PreparedRecorder>> {
  const first: Result<PreparedRecorder> = await startRecorder(config, preset, env, signal);
  if (first.kind === "succeeded" || config.obs?.portable !== true || unansweredRequest(first.error) === undefined) {
    return first;
  }
  const second: Result<PreparedRecorder> = await startRecorder(config, preset, env, signal);
  const unanswered: string | undefined = second.kind === "succeeded" ? undefined : unansweredRequest(second.error);
  if (unanswered === undefined) {
    return second;
  }
  return err(
    cappyError("OBS_UNREACHABLE", `the portable OBS stopped answering at ${unanswered}, and again after Cappy restarted it`, "capture", {
      details: { requestType: unanswered },
      retryable: true,
    }),
  );
}

function cancelledBeforeRecording(): Result<never> {
  return err(cappyError("OPERATION_CANCELLED", "cancelled before the recording started", "capture"));
}

async function startRecorder(
  config: CappyConfig,
  preset: CapturePreset,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<Result<PreparedRecorder>> {
  // Read again after every step that waits: the signal aborts while Cappy waits.
  const isCancelled = (): boolean => signal?.aborted === true;
  const obs: CappyConfig["obs"] = config.obs;
  if (obs === undefined) {
    return err(cappyError("OBS_NOT_CONFIGURED", "capture needs an obs section in cappy.config.json", "capture", { retryable: false }));
  }
  if (isCancelled()) {
    return cancelledBeforeRecording();
  }
  let portable: PortableObs | undefined;
  if (obs.portable) {
    const started: Result<PortableObs> = await startPortableObs(portableObsHost(env), { env, signal });
    if (started.kind === "failed") {
      return started;
    }
    portable = started.value;
  }
  let connection: ObsRecorder | undefined;
  let isReady: boolean = false;
  try {
    const connected: Result<ObsRecorder> = await ObsRecorder.connect(obs, {
      env,
      timeoutMs: config.timeouts.obsMs,
      ...(portable === undefined ? {} : { portable }),
    });
    if (connected.kind === "failed") {
      return isCancelled() ? cancelledBeforeRecording() : connected;
    }
    connection = connected.value;
    const recorder: RecorderConfig = recorderOf(preset);
    const prepared: Result<PreparedScene> = await connection.prepare(preset.scene ?? obs.scene, {
      switchScene: obs.switchScene,
      timeoutMs: config.timeouts.obsMs,
      ...(recorder.kind === "obs" ? { recorder } : {}),
    });
    if (isCancelled()) {
      return cancelledBeforeRecording();
    }
    if (prepared.kind === "failed") {
      return prepared;
    }
    isReady = true;
    return ok({
      recorder: connection,
      ...(prepared.value.scene === undefined ? {} : { scene: prepared.value.scene }),
      secrets: portable === undefined ? [] : [portable.password],
    });
  } finally {
    if (!isReady) {
      await connection?.close();
      await portable?.stop();
    }
  }
}

/**
 * Verify the master OBS wrote and move it into the managed workspace as
 * `<directory>/master<ext>`, registered with size and hash. OBS gets
 * `timeoutMs` to finish the file.
 */
export async function publishMaster(
  outputPath: string,
  started: Pick<RecordingStarted, "requestedAt">,
  obsVersion: string,
  workspace: ManagedWorkspace,
  directory: string,
  timeoutMs: number,
): Promise<Result<Artifact>> {
  const verified: Result<VerifiedMaster> = await verifyMaster(outputPath, started.requestedAt, { timeoutMs });
  if (verified.kind === "failed") {
    return verified;
  }
  const published: Result<ManagedFile> = await workspace.publishFile(
    verified.value.path,
    `${directory}/master${path.extname(verified.value.path).toLowerCase()}`,
    {
      move: true,
      role: "master",
    },
  );
  if (published.kind === "failed") {
    return published;
  }
  return ok({
    role: "master",
    path: published.value.path,
    ownership: "managed",
    mediaType: mediaTypeFor(published.value.path),
    bytes: published.value.entry.bytes,
    sha256: published.value.entry.sha256,
    source: { tool: "obs", version: obsVersion },
  });
}

/** What a recording that will not be finished leaves in the workspace, and what a person should know about it. */
export type PartialMaster = {
  readonly master?: Artifact;
  readonly warnings: readonly string[];
};

/**
 * End a recording that was cancelled or failed. What the portable OBS had
 * recorded becomes the directory's master, to look at. A file that has to
 * stay where OBS wrote it is named in a warning. A recording in the user's own
 * OBS is stopped and left alone.
 */
export async function endPartialRecording(
  recorder: ObsRecorder,
  workspace: ManagedWorkspace,
  directory: string,
  timeoutMs: number,
): Promise<PartialMaster> {
  const left: AbandonedRecording = await recorder.abort(timeoutMs);
  const warnings: readonly string[] = recorder.takeWarnings();
  switch (left.kind) {
    case "nothing":
      return { warnings };
    case "unconfirmed": {
      const where: string = left.path === undefined ? `in ${recorder.portableRecordings ?? "its recordings folder"}` : `at ${left.path}`;
      return { warnings: [...warnings, `OBS did not confirm that the recording stopped, so what it recorded stays ${where}`] };
    }
    case "stopped": {
      const started: Pick<RecordingStarted, "requestedAt"> = { requestedAt: left.requestedAt };
      const published: Result<Artifact> = await publishMaster(left.path, started, recorder.obsVersion, workspace, directory, timeoutMs);
      return published.kind === "succeeded"
        ? { master: published.value, warnings }
        : { warnings: [...warnings, `the partial recording at ${left.path} was not kept: ${published.error.message}`] };
    }
    default:
      return assertNever(left);
  }
}

/** Stop OBS, then verify and publish the master. */
export async function collectMaster(
  recorder: ObsRecorder,
  started: RecordingStarted,
  workspace: ManagedWorkspace,
  directory: string,
  timeoutMs: number,
): Promise<Result<Artifact>> {
  const stopped: Result<string> = await recorder.stop(timeoutMs);
  if (stopped.kind === "failed") {
    return stopped;
  }
  return publishMaster(stopped.value, started, recorder.obsVersion, workspace, directory, timeoutMs);
}
