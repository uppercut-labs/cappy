import path from "node:path";
import {
  type Artifact,
  CAPPY_VERSION,
  type Result,
  type TimelineEvent,
  type WindowRecorderConfig,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import { type HelperCommand, WindowRecorder, ownCopy } from "@uppercut-labs/cappy-internal-window";
import type { ManagedFile, ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { mediaTypeFor } from "./capture.js";
import { type PlacedTimeline, realTimeTimeline } from "./timeline-clock.js";

/*
 * The window recorder (SPEC 12.5): the helper writes the recording into a
 * scratch directory inside the capture, and Cappy publishes the complete file
 * as the master and puts the timeline on its first frame.
 */

/** Scratch directory, inside the capture, that the helper writes to. */
export const WINDOW_SCRATCH = ".window" as const;

type StartOptions = {
  /** The game's process group, whose windows come before another copy's. */
  readonly gameGroup: number | undefined;
  readonly cancel: Promise<void>;
};

/** Start recording the preset's window. Returns once the first picture is in the file. */
export async function startWindowRecording(
  helper: HelperCommand,
  config: WindowRecorderConfig,
  workspace: ManagedWorkspace,
  directory: string,
  options: StartOptions,
): Promise<Result<WindowRecorder>> {
  const scratch: Result<string> = await workspace.ensureDirectory(`${directory}/${WINDOW_SCRATCH}`);
  if (scratch.kind === "failed") {
    return scratch;
  }
  const own: Result<HelperCommand> = await ownCopy(helper, scratch.value);
  if (own.kind === "failed") {
    return own;
  }
  return WindowRecorder.start(own.value, {
    application: config.application,
    title: config.title,
    waitMs: config.waitMs,
    fps: config.fps,
    audio: config.audio,
    output: path.join(scratch.value, "recording.mp4"),
    ...options,
  });
}

/**
 * End the recording and publish its file as the capture's master. A recording
 * that ended early leaves a complete file too, so a failed capture keeps what
 * was recorded.
 */
export async function collectWindowMaster(
  recorder: WindowRecorder,
  workspace: ManagedWorkspace,
  directory: string,
): Promise<Result<Artifact>> {
  const stopped: Result<string> = await recorder.stop();
  if (stopped.kind === "failed") {
    return stopped;
  }
  const published: Result<ManagedFile> = await workspace.publishFile(stopped.value, `${directory}/master.mp4`, {
    move: true,
    role: "master",
  });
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
    source: { tool: "window", version: CAPPY_VERSION },
  });
}

/** Moments of a capture on Cappy's monotonic clock. */
export type WindowCaptureTimes = {
  readonly firstFrameAt: number;
  readonly operationStarted: number;
  readonly operationEnded: number;
  readonly recordingStopped: number;
};

/** Put controller and adapter events on the master's clock, which starts at its first frame. */
export function windowTimeline(
  events: readonly TimelineEvent[],
  times: WindowCaptureTimes,
  label: string,
  correlationId: string,
  newEventId: () => string,
): PlacedTimeline {
  const { firstFrameAt, ...moments }: WindowCaptureTimes = times;
  return realTimeTimeline(events, { masterStarted: firstFrameAt, ...moments }, label, correlationId, newEventId);
}
