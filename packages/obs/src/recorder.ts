import type { Stats } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  type CappyError,
  DEFAULT_BLACK_AFTER_MS,
  DEFAULT_MANAGED_SCENE,
  type ObsRecorderConfig,
  type Result,
  type WindowTarget,
  cappyError,
  err,
  errorCode,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";
import { OBS_EVENTS_OUTPUTS, ObsClient, type ObsEvent } from "./client.js";
import { type PictureKind, SAMPLE_FORMAT, SAMPLE_SIZE, classifyPicture } from "./picture.js";
import type { PortableObs } from "./portable.js";
import { type ObsAddress, resolveObsPassword } from "./probe.js";
import {
  type ObsRequester,
  type WindowInput,
  type WindowSearch,
  ensureManagedScene,
  findWindowSource,
  isolateGameAudio,
  pointAtWindow,
  setMuted,
} from "./scene.js";
import { recordStatusReplySchema, sceneListReplySchema, sceneNames, stopRecordReplySchema, versionReplySchema } from "./replies.js";
import { type ObsWindow, describeTarget } from "./window.js";

/**
 * Every OBS request a preset without OBS recorder options may send. Nothing
 * here creates, deletes, or edits scenes, sources, profiles, or settings
 * (ADR-011).
 */
export const ALLOWED_OBS_REQUESTS: Set<string> = new Set([
  "GetVersion",
  "GetSceneList",
  "GetRecordStatus",
  "GetRecordDirectory",
  "StartRecord",
  "StopRecord",
  "SetCurrentProgramScene",
]);

/** What `recorder.window` adds: reading the scene and pointing one source at the window (ADR-035). */
export const WINDOW_OBS_REQUESTS: ReadonlySet<string> = new Set([
  "GetSceneItemList",
  "GetInputPropertiesListPropertyItems",
  "GetInputSettings",
  "SetInputSettings",
]);

/** What `recorder.managed` adds: creating and updating Cappy's scene and inputs, and muting the others. It never removes anything. */
export const MANAGED_OBS_REQUESTS: ReadonlySet<string> = new Set([
  "CreateScene",
  "CreateInput",
  "CreateSceneItem",
  "GetInputList",
  "GetInputMute",
  "GetVideoSettings",
  "SetInputMute",
  "SetSceneItemEnabled",
  "SetSceneItemTransform",
]);

/** What sampling the live picture adds. */
export const PICTURE_OBS_REQUESTS: ReadonlySet<string> = new Set(["GetSourceScreenshot"]);

const OPERATION: string = "obs.record";
const POLL_MS: number = 50;
const WINDOW_POLL_MS: number = 250;
const PICTURE_POLL_MS: number = 250;
/** How long a window found before recording gets to show a picture, so the master does not open on black. */
const PICTURE_SETTLE_MS: number = 2_000;
/** Samples that may fail in a row before Cappy stops sampling. */
const MAX_SAMPLE_FAILURES: number = 5;
const DEFAULT_REQUEST_TIMEOUT_MS: number = 10_000;
/** How long an OBS that did not stop as asked gets to say whether it still records. */
const STATUS_TIMEOUT_MS: number = 2_000;
/** Filesystems round the time a file was written. */
const TIMESTAMP_SLACK_MS: number = 2_000;

const screenshotSchema = z.object({ imageData: z.string() });

function recordError(
  code:
    | "OBS_ALREADY_RECORDING"
    | "OBS_START_FAILED"
    | "OBS_STOP_FAILED"
    | "OBS_SCENE_MISSING"
    | "OBS_WINDOW_NOT_FOUND"
    | "OBS_PICTURE_BLACK"
    | "CONFIG_INVALID"
    | "MASTER_MISSING"
    | "MASTER_INVALID",
  message: string,
  details?: Record<string, unknown>,
): CappyError {
  return cappyError(code, message, OPERATION, details === undefined ? {} : { details });
}

export type RecordingStarted = {
  /** Wall-clock time Cappy asked OBS to start; the master must be newer. */
  readonly requestedAt: Date;
  /** Wall-clock time OBS confirmed the output active. */
  readonly confirmedAt: Date;
};

/** Nothing to keep: no recording was running, or it is in an OBS that is not Cappy's. */
type NothingToKeep = { readonly kind: "nothing" };
/** The portable OBS confirmed that it stopped, and left this file. */
type PartialRecording = { readonly kind: "stopped"; readonly path: string; readonly requestedAt: Date };
/** The portable OBS never confirmed that it stopped. It may still write the file, when there is one. */
type UnconfirmedRecording = { readonly kind: "unconfirmed"; readonly path: string | undefined };
/** What an aborted recording leaves. */
export type AbandonedRecording = NothingToKeep | PartialRecording | UnconfirmedRecording;

export type VerifiedMaster = {
  readonly path: string;
  readonly bytes: number;
};

export type PrepareOptions = {
  readonly switchScene: boolean;
  readonly timeoutMs: number;
  /** The preset's OBS recorder options. */
  readonly recorder?: ObsRecorderConfig;
};

/** The window a capture follows. */
type FollowedTarget = {
  readonly target: WindowTarget;
  /** The inputs to point at it. */
  readonly inputs: readonly WindowInput[];
};

/** What this recorder watches while it records. */
type CapturePicture = {
  readonly followed?: FollowedTarget;
  /** The scene OBS records, and how long its picture may stay black. */
  readonly sampled?: { readonly scene: string; readonly blackAfterMs: number };
  readonly timeoutMs: number;
};

export type RecorderCheck = { readonly name: string; readonly passed: boolean; readonly detail?: string };

/** Where StopRecord says OBS wrote the recording. */
function stopReplyPath(reply: unknown): string | undefined {
  return stopRecordReplySchema.parse(reply).outputPath;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void): NodeJS.Timeout => setTimeout(resolve, ms));
}

/**
 * Controls OBS recording for one capture. Success is never inferred from a
 * request being sent: start and stop are confirmed through OBS output state,
 * and the master file is verified on disk.
 */
export class ObsRecorder {
  /** Set once this recorder started a recording that it has not stopped. */
  private owned: boolean = false;
  private lastOutputPath: string | undefined;
  /** When Cappy asked OBS to start. */
  private requestedAt: Date | undefined;
  /** Requests this capture's options allow. */
  private allowed: ReadonlySet<string> = ALLOWED_OBS_REQUESTS;
  private picture: CapturePicture | undefined;
  /** The inputs of a managed capture, the only ones it may hear. */
  private managedInputs: readonly WindowInput[] | undefined;
  private window: ObsWindow | undefined;
  /** Executables with an open window at the last look, for the not-found error. */
  private openExecutables: readonly string[] = [];
  private pictureCheck: RecorderCheck | undefined;
  private watching: boolean = false;
  private watch: Promise<void> = Promise.resolve();
  /** What a managed capture changed in OBS for its duration, to put back afterwards. */
  private readonly mutedInputs: Set<string> = new Set();
  private switchedFrom: { readonly previous: string; readonly scene: string } | undefined;
  private readonly problems: string[] = [];
  /** The window was open before recording and showed nothing yet, so the operation waits for its picture. */
  private awaitsPicture: boolean = false;
  private readonly reportShown: () => void;
  /**
   * Resolves once OBS records what the operation is about to show. That is at
   * the confirmed start, except for a window that was open before it and is
   * still black: then it is the first sample that is not black. It never
   * resolves for a window that stays black; `failed` does.
   */
  readonly shown: Promise<void>;
  private readonly reportFailure: (error: CappyError) => void;
  /** Resolves when the recording can no longer succeed: OBS disconnected, the window never appeared, or the picture stayed black. */
  readonly failed: Promise<CappyError>;

  private constructor(
    private readonly client: ObsClient,
    readonly obsVersion: string,
    readonly obsWebSocketVersion: string,
    private readonly platform: string,
    private readonly portable: PortableObs | undefined,
  ) {
    let report: (error: CappyError) => void = (): void => undefined;
    this.failed = new Promise<CappyError>((resolve: (error: CappyError) => void): void => {
      report = resolve;
    });
    this.reportFailure = report;
    let reportShown: () => void = (): void => undefined;
    this.shown = new Promise<void>((resolve: () => void): void => {
      reportShown = resolve;
    });
    this.reportShown = reportShown;
    // `disconnected` never rejects.
    void client.disconnected.then(report);
    client.onEvent((event: ObsEvent): void => {
      if (event.eventType === "RecordStateChanged" && typeof event.eventData?.["outputPath"] === "string") {
        this.lastOutputPath = event.eventData["outputPath"];
      }
    });
  }

  /**
   * Connect to the OBS at `obs.url`, or to a portable OBS Cappy started. The
   * recorder then owns the portable OBS and stops it when it closes.
   */
  static async connect(
    obs: ObsAddress,
    options: { env: NodeJS.ProcessEnv; timeoutMs: number; portable?: PortableObs },
  ): Promise<Result<ObsRecorder>> {
    const { portable }: { readonly portable?: PortableObs } = options;
    const password: Result<string | undefined> = portable === undefined ? resolveObsPassword(obs, options.env) : ok(portable.password);
    if (password.kind === "failed") {
      return password;
    }
    const connected: Result<ObsClient> = await ObsClient.connect({
      url: portable?.url ?? obs.url,
      timeoutMs: options.timeoutMs,
      eventSubscriptions: OBS_EVENTS_OUTPUTS,
      ...(password.value === undefined ? {} : { password: password.value }),
    });
    if (connected.kind === "failed") {
      return connected;
    }
    const version: Result<unknown> = await connected.value.request("GetVersion", undefined, options.timeoutMs);
    if (version.kind === "failed") {
      connected.value.close();
      return version;
    }
    const versions: z.output<typeof versionReplySchema> = versionReplySchema.parse(version.value);
    return ok(
      new ObsRecorder(
        connected.value,
        versions.obsVersion ?? "unknown",
        versions.obsWebSocketVersion ?? connected.value.obsWebSocketVersion,
        versions.platform ?? "unknown",
        portable,
      ),
    );
  }

  /** True while a recording this recorder started is still running. */
  get recording(): boolean {
    return this.owned;
  }

  /** Where the portable OBS records; undefined for the user's own OBS. */
  get portableRecordings(): string | undefined {
    return this.portable?.recordings;
  }

  get disconnected(): Promise<CappyError> {
    return this.client.disconnected;
  }

  /** What the recorder verified about the window and the live picture, for the manifest. */
  get checks(): readonly RecorderCheck[] {
    const followed: FollowedTarget | undefined = this.picture?.followed;
    const windowCheck: RecorderCheck | undefined =
      followed === undefined
        ? undefined
        : {
            name: "obs.window",
            passed: this.window !== undefined,
            detail: this.window === undefined ? describeTarget(followed.target) : this.window.spec,
          };
    return [windowCheck, this.pictureCheck].filter((check: RecorderCheck | undefined): check is RecorderCheck => check !== undefined);
  }

  /** Problems that did not stop the recording, each returned once. */
  takeWarnings(): readonly string[] {
    return this.problems.splice(0);
  }

  /**
   * Check that OBS is idle and ready to record the scene. Without recorder
   * options the scene must exist, and Cappy switches to it only when the
   * project explicitly enables that. A managed recorder creates the scene and
   * its inputs, switches to the scene, and switches back when it closes.
   */
  async prepare(scene: string | undefined, options: PrepareOptions): Promise<Result<{ scene?: string }>> {
    const { recorder }: PrepareOptions = options;
    const target: WindowTarget | undefined = recorder?.window;
    const managed: boolean = recorder?.managed === true;
    const blackAfterMs: number | undefined = recorder?.blackAfterMs ?? (target === undefined ? undefined : DEFAULT_BLACK_AFTER_MS);
    this.allowed = new Set([
      ...ALLOWED_OBS_REQUESTS,
      ...(target === undefined ? [] : WINDOW_OBS_REQUESTS),
      ...(managed ? MANAGED_OBS_REQUESTS : []),
      ...(blackAfterMs === undefined ? [] : PICTURE_OBS_REQUESTS),
    ]);
    if (target !== undefined && this.platform !== "windows") {
      return err(
        recordError("CONFIG_INVALID", `recorder.window needs OBS on Windows; this OBS reports platform "${this.platform}"`, {
          platform: this.platform,
        }),
      );
    }
    const wanted: string | undefined = managed ? (scene ?? DEFAULT_MANAGED_SCENE) : scene;
    const scenes: Result<unknown> = await this.request("GetSceneList", undefined, options.timeoutMs);
    if (scenes.kind === "failed") {
      return scenes;
    }
    const list: z.output<typeof sceneListReplySchema> = sceneListReplySchema.parse(scenes.value);
    const available: string[] = sceneNames(list);
    if (!managed && wanted !== undefined && !available.includes(wanted)) {
      return err(recordError("OBS_SCENE_MISSING", `OBS has no scene named "${wanted}"`, { scene: wanted, available }));
    }
    const status: Result<unknown> = await this.request("GetRecordStatus", undefined, options.timeoutMs);
    if (status.kind === "failed") {
      return status;
    }
    if (recordStatusReplySchema.parse(status.value).outputActive === true) {
      return err(recordError("OBS_ALREADY_RECORDING", "OBS is already recording; Cappy will not take over a recording it did not start"));
    }
    const previous: string | undefined = list.currentProgramSceneName;
    const current: string | undefined = wanted ?? previous;
    let inputs: readonly WindowInput[] = [];
    if (target !== undefined && current !== undefined) {
      const readied: Result<readonly WindowInput[]> = managed
        ? await ensureManagedScene(this.requester(options.timeoutMs), {
            scene: current,
            sceneExists: available.includes(current),
            target,
            audio: recorder?.audio ?? "game",
            timeoutMs: options.timeoutMs,
          })
        : await this.windowSource(current, options.timeoutMs);
      if (readied.kind === "failed") {
        return readied;
      }
      inputs = readied.value;
    }
    const switches: boolean = wanted !== undefined && (managed || options.switchScene) && previous !== wanted;
    if (switches) {
      const switched: Result<unknown> = await this.request("SetCurrentProgramScene", { sceneName: wanted }, options.timeoutMs);
      if (switched.kind === "failed") {
        return switched;
      }
      if (managed && previous !== undefined && wanted !== undefined) {
        this.switchedFrom = { previous, scene: wanted };
      }
    }
    // OBS records its program scene, which is not `current` when the project does not let Cappy switch.
    const recorded: string | undefined = switches ? wanted : previous;
    this.managedInputs = managed ? inputs : undefined;
    this.picture = {
      ...(target === undefined ? {} : { followed: { target, inputs } }),
      ...(blackAfterMs === undefined || recorded === undefined ? {} : { sampled: { scene: recorded, blackAfterMs } }),
      timeoutMs: options.timeoutMs,
    };
    return ok(current === undefined ? {} : { scene: current });
  }

  /**
   * Start recording and wait until OBS reports the output active. A window
   * that is already open is pointed at first; one that is not is looked for
   * while OBS records.
   */
  async start(timeoutMs: number): Promise<Result<RecordingStarted>> {
    const readied: Result<void> = await this.readyPicture();
    if (readied.kind === "failed") {
      return readied;
    }
    this.lastOutputPath = undefined;
    const requestedAt: Date = new Date();
    this.requestedAt = requestedAt;
    const started: Result<unknown> = await this.request("StartRecord", undefined, timeoutMs);
    if (started.kind === "failed") {
      return err(
        recordError("OBS_START_FAILED", `OBS refused to start recording: ${started.error.message}`, { cause: started.error.code }),
      );
    }
    // From here the recording may be running; make sure stop() attempts cleanup.
    this.owned = true;
    const active: Result<true> = await this.waitForActive(true, timeoutMs);
    if (active.kind === "failed") {
      return err(recordError("OBS_START_FAILED", `OBS did not confirm recording within ${timeoutMs} ms`, { cause: active.error.code }));
    }
    const confirmedAt: Date = new Date();
    if (!this.awaitsPicture) {
      this.reportShown();
    }
    this.watching = true;
    this.watch = this.watchPicture();
    return ok({ requestedAt, confirmedAt });
  }

  /** The error for a named window that has not appeared, if one was named. */
  missingWindow(): CappyError | undefined {
    const target: WindowTarget | undefined = this.picture?.followed?.target;
    if (target === undefined || this.window !== undefined) {
      return undefined;
    }
    return recordError("OBS_WINDOW_NOT_FOUND", `no open window has ${describeTarget(target)}`, {
      window: target,
      openExecutables: this.openExecutables,
    });
  }

  /** Stop recording, wait until OBS reports the output inactive, and return the master path. */
  async stop(timeoutMs: number): Promise<Result<string>> {
    this.watching = false;
    const stopped: Result<unknown> = await this.request("StopRecord", undefined, timeoutMs);
    if (stopped.kind === "failed") {
      return err(recordError("OBS_STOP_FAILED", `OBS refused to stop recording: ${stopped.error.message}`, { cause: stopped.error.code }));
    }
    this.lastOutputPath = stopReplyPath(stopped.value) ?? this.lastOutputPath;
    const inactive: Result<true> = await this.waitForActive(false, timeoutMs);
    if (inactive.kind === "failed") {
      return err(
        recordError("OBS_STOP_FAILED", `OBS did not confirm the recording stopped within ${timeoutMs} ms`, { cause: inactive.error.code }),
      );
    }
    this.owned = false;
    await this.restoreSound();
    const outputPath: string | undefined = this.lastOutputPath;
    if (outputPath === undefined || outputPath === "") {
      return err(recordError("MASTER_MISSING", "OBS did not report where it wrote the recording"));
    }
    return ok(outputPath);
  }

  /**
   * Best-effort stop for cancellation and failure paths. Only stops a
   * recording this recorder started, and says what the portable OBS left. A
   * partial recording in the user's own OBS is theirs.
   */
  async abort(timeoutMs: number): Promise<AbandonedRecording> {
    const { requestedAt }: ObsRecorder = this;
    if (this.portable === undefined) {
      if (this.owned) {
        await this.stop(timeoutMs);
      }
      // Now, not at `close`: that waits for the game to quit, and Cappy may be ended before a slow one has.
      await this.putBack();
      return { kind: "nothing" };
    }
    if (!this.owned || requestedAt === undefined) {
      return { kind: "nothing" };
    }
    const stopped: Result<string> = await this.stop(timeoutMs);
    // An earlier request to stop may have been met late: OBS then refuses the second one.
    const hasStopped: boolean = stopped.kind === "succeeded" || (await this.waitForActive(false, STATUS_TIMEOUT_MS)).kind === "succeeded";
    if (hasStopped && this.lastOutputPath !== undefined) {
      this.owned = false;
      return { kind: "stopped", path: this.lastOutputPath, requestedAt };
    }
    return { kind: "unconfirmed", path: this.lastOutputPath ?? (await newestRecording(this.portable.recordings, requestedAt)) };
  }

  /**
   * Put back what a managed capture changed and disconnect. A portable OBS
   * this recorder owns is stopped instead: nobody else uses it, and one that
   * has locked up would not answer.
   */
  async close(): Promise<void> {
    this.watching = false;
    await this.watch;
    if (this.portable !== undefined) {
      this.client.close();
      await this.portable.stop();
      return;
    }
    await this.putBack();
    this.client.close();
  }

  /** Undo what a managed capture changed in the user's own OBS. Does nothing the second time. */
  private async putBack(): Promise<void> {
    await this.restoreSound();
    await this.restoreScene();
  }

  private async windowSource(scene: string, timeoutMs: number): Promise<Result<readonly WindowInput[]>> {
    const source: Result<WindowInput> = await findWindowSource(this.requester(timeoutMs), scene);
    return source.kind === "succeeded" ? ok([source.value]) : source;
  }

  /** Get the picture and sound ready before recording starts. */
  private async readyPicture(): Promise<Result<void>> {
    const picture: CapturePicture | undefined = this.picture;
    if (picture?.followed !== undefined) {
      const looked: Result<boolean> = await this.lookForWindow(picture.followed, picture.timeoutMs);
      if (looked.kind === "failed") {
        return looked;
      }
      if (looked.value && picture.sampled !== undefined) {
        const kind: PictureKind | undefined = await this.settlePicture(picture);
        // One flat colour is a picture too: a game may open on one and stay there.
        this.awaitsPicture = kind === "black" || kind === undefined;
      }
    }
    if (this.managedInputs !== undefined && picture !== undefined) {
      return isolateGameAudio(this.requester(picture.timeoutMs), this.managedInputs, (inputName: string): void => {
        this.mutedInputs.add(inputName);
      });
    }
    return ok(undefined);
  }

  /** Give a source that was just pointed at its window a moment to show it. Returns what it showed last. */
  private async settlePicture(picture: CapturePicture): Promise<PictureKind | undefined> {
    const deadline: number = performance.now() + PICTURE_SETTLE_MS;
    for (;;) {
      const kind: PictureKind | undefined = await this.samplePicture(picture);
      if (kind === "content" || kind === undefined || performance.now() >= deadline) {
        return kind;
      }
      await delay(PICTURE_POLL_MS);
    }
  }

  /** Point the inputs at the window if it is open; false when it is not. */
  private async lookForWindow(followed: FollowedTarget, timeoutMs: number): Promise<Result<boolean>> {
    const search: Result<WindowSearch> = await pointAtWindow(this.requester(timeoutMs), followed.inputs, followed.target);
    if (search.kind === "failed") {
      return search;
    }
    this.openExecutables = [...new Set(search.value.open.map((window: ObsWindow): string => window.executable))];
    this.window = search.value.found;
    return ok(search.value.found !== undefined);
  }

  /** Follow the window, then check the first seconds of its picture. Reports through `failed` and never rejects. */
  private async watchPicture(): Promise<void> {
    const picture: CapturePicture | undefined = this.picture;
    if (picture === undefined) {
      return;
    }
    try {
      if (picture.followed !== undefined && this.window === undefined && !(await this.waitForWindow(picture.followed, picture.timeoutMs))) {
        return;
      }
      await this.watchForBlack(picture);
    } catch (cause) {
      this.reportFailure(cappyError("INTERNAL_ERROR", `watching the OBS picture failed: ${String(cause)}`, OPERATION));
    }
  }

  private async waitForWindow(followed: FollowedTarget, timeoutMs: number): Promise<boolean> {
    const deadline: number = performance.now() + followed.target.waitMs;
    while (this.watching) {
      const looked: Result<boolean> = await this.lookForWindow(followed, timeoutMs);
      if (looked.kind === "failed") {
        this.reportFailure(looked.error);
        return false;
      }
      if (looked.value) {
        return true;
      }
      if (performance.now() >= deadline) {
        const missing: CappyError | undefined = this.missingWindow();
        if (missing !== undefined) {
          this.reportFailure({ ...missing, message: `${missing.message} after ${followed.target.waitMs} ms` });
        }
        return false;
      }
      await delay(WINDOW_POLL_MS);
    }
    return false;
  }

  /** Sample until the picture shows something, or fail once it has stayed black for the preset's limit. */
  private async watchForBlack(picture: CapturePicture): Promise<void> {
    if (picture.sampled === undefined) {
      return;
    }
    const { scene, blackAfterMs }: NonNullable<CapturePicture["sampled"]> = picture.sampled;
    let blackSince: number | undefined;
    let failures: number = 0;
    while (this.watching) {
      const now: number = performance.now();
      const kind: PictureKind | undefined = await this.samplePicture(picture);
      if (!this.watching) {
        return;
      }
      failures = kind === undefined ? failures + 1 : 0;
      if (failures >= MAX_SAMPLE_FAILURES) {
        this.problems.push(`OBS gave no usable screenshot of scene "${scene}", so the live picture was not checked for black`);
        this.reportShown();
        return;
      }
      if (kind === "content" || kind === "flat") {
        this.reportShown();
      }
      if (kind === "content") {
        this.pictureCheck = { name: "obs.picture", passed: true };
        return;
      }
      if (kind === "black") {
        blackSince ??= now;
        if (now - blackSince >= blackAfterMs) {
          const message: string = `the picture OBS records stayed black for ${blackAfterMs} ms`;
          this.pictureCheck = { name: "obs.picture", passed: false, detail: message };
          this.reportFailure(
            recordError("OBS_PICTURE_BLACK", message, {
              scene,
              blackAfterMs,
              ...(this.window === undefined ? {} : { window: this.window.spec }),
            }),
          );
          return;
        }
      } else if (kind === "flat") {
        // A loading window: not black, but nothing to stop checking for either.
        blackSince = undefined;
      }
      await delay(PICTURE_POLL_MS);
    }
  }

  private async samplePicture(picture: CapturePicture): Promise<PictureKind | undefined> {
    if (picture.sampled === undefined) {
      return undefined;
    }
    const shot = await this.requester(picture.timeoutMs)(
      "GetSourceScreenshot",
      { sourceName: picture.sampled.scene, imageFormat: SAMPLE_FORMAT, ...SAMPLE_SIZE },
      screenshotSchema,
    );
    return shot.kind === "succeeded" ? classifyPicture(shot.value.imageData) : undefined;
  }

  private async restoreSound(): Promise<void> {
    for (const inputName of [...this.mutedInputs]) {
      this.mutedInputs.delete(inputName);
      const restored: Result<void> = await setMuted(this.requester(this.picture?.timeoutMs), inputName, false);
      if (restored.kind === "failed") {
        this.problems.push(`could not unmute "${inputName}" in OBS after the capture: ${restored.error.message}`);
      }
    }
  }

  /** Go back to the scene that was live, unless someone has switched since. */
  private async restoreScene(): Promise<void> {
    const switched: { readonly previous: string; readonly scene: string } | undefined = this.switchedFrom;
    if (switched === undefined) {
      return;
    }
    this.switchedFrom = undefined;
    const request: ObsRequester = this.requester(this.picture?.timeoutMs);
    const live: Result<{ currentProgramSceneName?: string | null | undefined }> = await request(
      "GetSceneList",
      undefined,
      z.object({ currentProgramSceneName: z.string().nullish() }),
    );
    if (live.kind === "succeeded" && live.value.currentProgramSceneName === switched.scene) {
      await request("SetCurrentProgramScene", { sceneName: switched.previous }, z.object({}));
    }
  }

  private async waitForActive(active: boolean, timeoutMs: number): Promise<Result<true>> {
    const deadline: number = Date.now() + timeoutMs;
    for (;;) {
      const status: Result<unknown> = await this.request("GetRecordStatus", undefined, Math.max(1, deadline - Date.now()));
      if (status.kind === "failed") {
        return status;
      }
      if (recordStatusReplySchema.parse(status.value).outputActive === active) {
        return ok(true);
      }
      if (Date.now() + POLL_MS > deadline) {
        return err(recordError(active ? "OBS_START_FAILED" : "OBS_STOP_FAILED", "timed out waiting for OBS output state"));
      }
      await new Promise((resolve: (value: unknown) => void): NodeJS.Timeout => setTimeout(resolve, POLL_MS));
    }
  }

  /** Send this capture's requests with their replies validated. */
  private requester(timeoutMs?: number): ObsRequester {
    return async <T>(
      requestType: string,
      data: Readonly<Record<string, unknown>> | undefined,
      schema: z.ZodType<T>,
    ): Promise<Result<T>> => {
      const reply: Result<unknown> = await this.request(requestType, data, timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      if (reply.kind === "failed") {
        return reply;
      }
      const parsed: z.ZodSafeParseResult<T> = schema.safeParse(reply.value);
      return parsed.success
        ? ok(parsed.data)
        : err(
            cappyError(
              "OBS_REQUEST_FAILED",
              `OBS answered ${requestType} with an unexpected reply: ${z.prettifyError(parsed.error)}`,
              OPERATION,
              { details: { requestType } },
            ),
          );
    };
  }

  private request(requestType: string, data: Readonly<Record<string, unknown>> | undefined, timeoutMs: number): Promise<Result<unknown>> {
    if (!this.allowed.has(requestType)) {
      throw new Error(`OBS request ${requestType} is not allowed`);
    }
    return this.client.request(requestType, data, timeoutMs);
  }
}

/** The last file written to a folder since a recording was requested. Only one capture at a time uses the portable OBS. */
async function newestRecording(directory: string, requestedAt: Date): Promise<string | undefined> {
  const files: readonly string[] = (await readdir(directory).catch((): string[] => [])).map((name: string): string =>
    path.join(directory, name),
  );
  let newest: { readonly file: string; readonly writtenMs: number } | undefined;
  for (const file of files) {
    const written: Stats | undefined = await stat(file).catch((): undefined => undefined);
    if (
      written?.isFile() === true &&
      written.mtimeMs >= requestedAt.getTime() - TIMESTAMP_SLACK_MS &&
      written.mtimeMs > (newest?.writtenMs ?? 0)
    ) {
      newest = { file, writtenMs: written.mtimeMs };
    }
  }
  return newest?.file;
}

/**
 * libuv's `UV_FS_O_EXLOCK`, which Node passes on without naming it: open a
 * file on Windows without sharing it.
 */
const OPEN_UNSHARED: number = 0x10000000;

/** Whether any program has a file open. Only Windows can say. */
async function isOpenSomewhere(file: string): Promise<boolean | undefined> {
  if (process.platform !== "win32") {
    return undefined;
  }
  try {
    await (await open(file, OPEN_UNSHARED)).close();
    return false;
  } catch (cause) {
    return errorCode(cause) === "EBUSY" ? true : undefined;
  }
}

type VerifyOptions = {
  /** How long OBS gets to finish the file. */
  readonly timeoutMs?: number;
  readonly settleMs?: number;
};

/**
 * Verify the master OBS wrote: an absolute path to a regular, non-empty file
 * written during this recording that OBS has finished.
 *
 * OBS reports a lossless recording as stopped, by event and by status, before
 * it has written the end of the file and closed it. On Windows the file is
 * finished once nobody has it open. Elsewhere, and for a file that another
 * program keeps open, it is finished once its size has stopped changing.
 */
export async function verifyMaster(
  outputPath: string,
  recordingStartedAt: Date,
  options: VerifyOptions = {},
): Promise<Result<VerifiedMaster>> {
  if (!path.isAbsolute(outputPath)) {
    return err(recordError("MASTER_INVALID", "OBS reported a relative recording path", { path: outputPath }));
  }
  const deadline: number = performance.now() + (options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  let previousBytes: number | undefined;
  for (;;) {
    // Before the size is read, so that a file nobody has open is measured whole.
    const isOpen: boolean | undefined = await isOpenSomewhere(outputPath);
    const written: Stats | undefined = await stat(outputPath).catch((): undefined => undefined);
    if (written === undefined) {
      return err(recordError("MASTER_MISSING", `the recording OBS reported does not exist: ${outputPath}`, { path: outputPath }));
    }
    const bytes: number = written.size;
    const isTimeUp: boolean = performance.now() >= deadline;
    const hasSettled: boolean = bytes === previousBytes && (isOpen === undefined || isTimeUp);
    if (isOpen === false || hasSettled || !written.isFile()) {
      return finishedMaster(outputPath, written, recordingStartedAt);
    }
    if (isTimeUp) {
      return err(recordError("MASTER_INVALID", "the recording is still being written", { path: outputPath }));
    }
    previousBytes = bytes;
    await delay(options.settleMs ?? 200);
  }
}

function finishedMaster(outputPath: string, written: Stats, recordingStartedAt: Date): Result<VerifiedMaster> {
  if (!written.isFile() || written.size === 0) {
    return err(
      recordError("MASTER_INVALID", "the recording OBS reported is empty or not a file", { path: outputPath, bytes: written.size }),
    );
  }
  if (written.mtimeMs < recordingStartedAt.getTime() - TIMESTAMP_SLACK_MS) {
    return err(recordError("MASTER_INVALID", "the recording OBS reported predates this capture", { path: outputPath }));
  }
  return ok({ path: outputPath, bytes: written.size });
}
