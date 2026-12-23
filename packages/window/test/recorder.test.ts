import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Result } from "@uppercut-labs/cappy-internal-core";
import {
  type HelperCommand,
  type HostPlatform,
  WindowRecorder,
  type WindowRecordingOptions,
  ownCopy,
  prepareWindowHelper,
  unsupportedReason,
} from "@uppercut-labs/cappy-internal-window";

/*
 * The client of the macOS helper program, driven by a stand-in that speaks
 * the same lines, so these tests run on every platform.
 */

const script: string = fileURLToPath(new URL("./fake-helper.mjs", import.meta.url));

function fakeHelper(behavior: Record<string, unknown> = {}): HelperCommand {
  return { command: process.execPath, args: [script, JSON.stringify(behavior)] };
}

let directory: string;
let options: WindowRecordingOptions;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(tmpdir(), "cappy-window-")));
  options = { application: "PPSSPP", waitMs: 1_000, fps: 60, audio: true, output: path.join(directory, "recording.mp4") };
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function started(behavior: Record<string, unknown> = {}): Promise<WindowRecorder> {
  const result: Result<WindowRecorder> = await WindowRecorder.start(fakeHelper(behavior), options);
  if (result.kind === "failed") {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe("prepareWindowHelper", () => {
  const mac: HostPlatform = { platform: "darwin", arch: "arm64", release: "24.0.0" };

  it("supports Apple silicon macOS 14 and later, and says what is wrong elsewhere", () => {
    expect(unsupportedReason(mac)).toBeUndefined();
    expect(unsupportedReason({ ...mac, release: "23.0.0" })).toBeUndefined();
    expect(unsupportedReason({ ...mac, release: "22.6.0" })).toMatch(/macOS 14/);
    expect(unsupportedReason({ ...mac, arch: "x64" })).toMatch(/Apple silicon.*x64/);
    expect(unsupportedReason({ platform: "win32", arch: "x64", release: "10.0.26100" })).toMatch(/Apple silicon macOS.*win32/);
  });

  it("refuses an unsupported platform before it looks for a program", async () => {
    expect(await prepareWindowHelper(undefined, { platform: "linux", arch: "x64", release: "6.8.0" })).toMatchObject({
      kind: "failed",
      error: { code: "RECORDER_UNSUPPORTED", details: { platform: "linux", arch: "x64" } },
    });
  });

  it("accepts a helper that may record, and names the setting when macOS does not allow it", async () => {
    expect(await prepareWindowHelper(fakeHelper())).toMatchObject({ kind: "succeeded" });
    expect(await prepareWindowHelper(fakeHelper({ screenRecording: false }))).toMatchObject({
      kind: "failed",
      error: { code: "SCREEN_RECORDING_DENIED", details: { hint: expect.stringContaining("Screen & System Audio Recording") } },
    });
  });

  it("refuses a helper that speaks another protocol version, or cannot be started", async () => {
    expect(await prepareWindowHelper(fakeHelper({ protocolVersion: 2 }))).toMatchObject({ kind: "failed", error: { code: "TOOL_FAILED" } });
    expect(await prepareWindowHelper({ command: path.join(directory, "missing"), args: [] })).toMatchObject({
      kind: "failed",
      error: { code: "TOOL_FAILED" },
    });
  });
});

describe("ownCopy", () => {
  it("gives a recording its own executable copy of the shipped program, and leaves any other helper alone", async () => {
    const helper: HelperCommand = { command: script, args: ["{}"], copyPerRecording: true };
    const copied: Result<HelperCommand> = await ownCopy(helper, directory);
    expect(copied).toEqual({ kind: "succeeded", value: { command: path.join(directory, "cappy-window-recorder"), args: ["{}"] } });
    expect(await readFile(path.join(directory, "cappy-window-recorder"))).toEqual(await readFile(script));
    if (process.platform !== "win32") {
      expect((await stat(path.join(directory, "cappy-window-recorder"))).mode & 0o111).toBe(0o111);
    }
    expect(await ownCopy(fakeHelper(), directory)).toEqual({ kind: "succeeded", value: fakeHelper() });
    expect(await ownCopy({ ...helper, command: path.join(directory, "missing") }, directory)).toMatchObject({
      kind: "failed",
      error: { code: "TOOL_FAILED" },
    });
  });
});

describe("WindowRecorder", () => {
  it("passes the preset's choices to the helper", async () => {
    const log: string = path.join(directory, "log");
    options = { ...options, title: "Level 1", waitMs: 2_500, fps: 30, audio: false, gameGroup: 4321 };
    const recorder: WindowRecorder = await started({ log });
    await recorder.stop();
    const [line] = (await readFile(log, "utf8")).split("\n");
    expect(JSON.parse(line?.replace(/^record /, "") ?? "")).toEqual({
      application: "PPSSPP",
      title: "Level 1",
      "game-group": "4321",
      "wait-ms": "2500",
      fps: "30",
      audio: "false",
      output: options.output,
    });
  });

  it("starts once a picture is recorded, places it on Cappy's clock, and stops with the file", async () => {
    const before: number = performance.now();
    const recorder: WindowRecorder = await started();
    const after: number = performance.now();
    expect(recorder.window).toEqual({
      application: "PPSSPP",
      bundleIdentifier: "com.example.game",
      title: "Example",
      width: 1280,
      height: 720,
    });
    expect(recorder.firstFrameAt).toBeGreaterThan(before);
    expect(recorder.firstFrameAt).toBeLessThan(after);
    // One frame at 60 fps, and half the quickest answer.
    expect(recorder.uncertaintyMs).toBeGreaterThan(1000 / 60);
    expect(recorder.uncertaintyMs).toBeLessThan(1000 / 60 + (after - before));
    expect(await recorder.stop()).toEqual({ kind: "succeeded", value: options.output });
    expect(await readFile(options.output, "utf8")).toContain("window recording");
  });

  it("fails with the reason the helper gives for not starting", async () => {
    expect(await WindowRecorder.start(fakeHelper({ refuse: "window-not-found" }), options)).toMatchObject({
      kind: "failed",
      error: { code: "WINDOW_NOT_FOUND", details: { application: "PPSSPP", applications: ["Finder"] } },
    });
    expect(await WindowRecorder.start(fakeHelper({ refuse: "screen-recording-denied" }), options)).toMatchObject({
      kind: "failed",
      error: { code: "SCREEN_RECORDING_DENIED" },
    });
    expect(await WindowRecorder.start(fakeHelper({ refuse: "failed" }), options)).toMatchObject({
      kind: "failed",
      error: { code: "TOOL_FAILED" },
    });
  });

  it("starts when the file begins at a sound that is still ahead of the clock", async () => {
    const before: number = performance.now();
    const recorder: WindowRecorder = await started({ firstFrameAheadMs: 500 });
    expect(recorder.firstFrameAt).toBeGreaterThan(before + 500);
    expect((await recorder.stop()).kind).toBe("succeeded");
  });

  it("fails at once on a message that breaks the protocol", async () => {
    expect(await WindowRecorder.start(fakeHelper({ garbledClock: true }), options)).toMatchObject({
      kind: "failed",
      error: { code: "TOOL_FAILED", details: { line: expect.stringContaining("soon") } },
    });
  });

  it("stops waiting for the window when it is cancelled", async () => {
    const result: Result<WindowRecorder> = await WindowRecorder.start(fakeHelper({ neverStarts: true }), {
      ...options,
      cancel: Promise.resolve(),
    });
    expect(result).toMatchObject({ kind: "failed", error: { code: "OPERATION_CANCELLED" } });
  });

  it("reports a window that closes, and still returns the file recorded until then", async () => {
    const recorder: WindowRecorder = await started({ endsAfterMs: 50, endReason: "window-closed" });
    expect(await recorder.interrupted).toMatchObject({
      code: "WINDOW_NOT_FOUND",
      message: expect.stringContaining("closed during the recording"),
    });
    expect(await recorder.stop()).toEqual({ kind: "succeeded", value: options.output });
  });

  it("reports a helper that dies, which leaves no usable file", async () => {
    const recorder: WindowRecorder = await started({ crashesAfterMs: 50 });
    expect(await recorder.interrupted).toMatchObject({ code: "TOOL_FAILED", details: { exitCode: 3 } });
    expect(await recorder.stop()).toMatchObject({ kind: "failed", error: { code: "TOOL_FAILED" } });
  });

  it("does not call a recording without a picture a file", async () => {
    const recorder: WindowRecorder = await started({ frames: 0 });
    expect(await recorder.stop()).toMatchObject({ kind: "failed", error: { code: "TOOL_FAILED" } });
  });
});
