import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Interrupts, type WindowCaptureTimes, windowTimeline } from "@uppercut-labs/cappy-internal-cli";
import { type TimelineEvent, manifestSchema } from "@uppercut-labs/cappy-internal-core";
import type { HelperCommand } from "@uppercut-labs/cappy-internal-window";
import { type Harness, configure, cancelWhen, createHarness, disposeHarness, runCli } from "./support.js";

/*
 * The window recorder in the capture pipeline, with a stand-in for the macOS
 * helper program, so these tests run on every platform. The real program is
 * tested in tests/integration/window-recorder.test.ts.
 */

const fakeHelperScript: string = fileURLToPath(new URL("../../window/test/fake-helper.mjs", import.meta.url));

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-window-capture-");
  await configure(
    harness,
    {},
    {
      obs: undefined,
      presets: { window: { recorder: { kind: "window", application: "Example Game" } }, live: {} },
      defaultPreset: "window",
    },
  );
});

afterEach(async () => {
  await disposeHarness(harness);
});

function helper(behavior: Record<string, unknown> = {}): HelperCommand {
  return { command: process.execPath, args: [fakeHelperScript, JSON.stringify(behavior)] };
}

async function manifestOf(data: Record<string, any>): Promise<Record<string, any>> {
  const manifest = JSON.parse(await readFile(path.join(harness.project, ".cappy", data["manifest"]), "utf8")) as Record<string, any>;
  expect(manifestSchema.safeParse(manifest).error).toBeUndefined();
  return manifest;
}

/** Cancels once the helper has logged a line that contains `text`, or `laterMs` after that. */
function cancelOnLog(log: string, text: string, laterMs?: number): () => Interrupts {
  return cancelWhen((): boolean => existsSync(log) && readFileSync(log, "utf8").includes(text), laterMs);
}

describe("window recorder captures", () => {
  it("records the operation, publishes the master, and puts the events on its clock", async () => {
    const log: string = path.join(harness.project, "helper.log");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { windowHelper: helper({ log }) });
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const { data } = result;
    expect(data).toMatchObject({
      state: "succeeded",
      recorder: "window",
      window: { application: "Example Game", title: "Example", width: 1280, height: 720 },
      sync: { reference: "window_first_frame", fps: 60 },
    });
    expect(data["obs"]).toBeUndefined();

    const manifest = await manifestOf(data);
    expect(manifest["artifacts"][0]).toMatchObject({
      role: "master",
      mediaType: "video/mp4",
      width: 1280,
      height: 720,
      source: { tool: "window" },
    });
    expect(manifest["artifacts"][0]["path"]).toMatch(/\/master\.mp4$/);
    expect(manifest["tooling"]["window"]).toMatchObject({ application: "Example Game", fps: 60, audio: true });
    expect(manifest["videoCheck"]["black"]["verdict"]).toBe("passed");
    expect(manifest["timing"]["sync"]["uncertaintyMs"]).toBeGreaterThan(1000 / 60);

    // The recording covers the operation, and adapter events are shifted onto the master.
    const types: string[] = data["timeline"].map((event: TimelineEvent) => event.type);
    expect([types[0], types[1], types.at(-2), types.at(-1)]).toEqual([
      "RECORDING_STARTED",
      "SCENARIO_STARTED",
      "SCENARIO_COMPLETED",
      "RECORDING_STOPPED",
    ]);
    const times: number[] = data["timeline"].map((event: TimelineEvent) => event.t);
    expect(times[0]).toBe(0);
    expect(times[1]).toBeCloseTo(data["sync"]["adapterOffsetMs"], 2);

    // The game's process group narrows the search, and nothing of the scratch directory is left.
    expect(await readFile(log, "utf8")).toMatch(/"game-group":"\d+"/);
    expect(existsSync(path.join(harness.project, ".cappy", "captures", data["captureId"], ".window"))).toBe(false);
  });

  it("records twice in a row", async () => {
    const first = await runCli(harness, ["run", "boss_intro"], { windowHelper: helper() });
    const second = await runCli(harness, ["run", "boss_intro"], { windowHelper: helper() });
    expect([first.code, second.code]).toEqual([0, 0]);
    expect([first.result["data"]["take"], second.result["data"]["take"]]).toEqual([1, 2]);
  });

  it("fails with WINDOW_NOT_FOUND when the window never appears", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { windowHelper: helper({ refuse: "window-not-found" }) });
    expect(code).toBe(1);
    expect(result["error"]).toMatchObject({ code: "WINDOW_NOT_FOUND", details: { applications: ["Finder"] } });
    expect(result["data"]).toMatchObject({ state: "failed", artifacts: [] });
  });

  it("fails before the game launches when macOS does not allow recording", async () => {
    const denied = await runCli(harness, ["run", "boss_intro"], { windowHelper: helper({ screenRecording: false }) });
    expect(denied.code).toBe(4);
    expect(denied.result["error"]["code"]).toBe("SCREEN_RECORDING_DENIED");
    expect(denied.result["data"]).toBeUndefined();
  });

  it.runIf(process.platform !== "darwin")("refuses with RECORDER_UNSUPPORTED on another platform", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro"]);
    expect(code).toBe(4);
    expect(result["error"]["code"]).toBe("RECORDER_UNSUPPORTED");
  });

  it("fails when the window closes in the middle, and keeps what was recorded", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro"], {
      windowHelper: helper({ endsAfterMs: 200, endReason: "window-closed" }),
      sim: { timeScale: 5 },
    });
    expect(code).toBe(1);
    expect(result["error"]["code"]).toBe("WINDOW_NOT_FOUND");
    const manifest = await manifestOf(result["data"]);
    expect(manifest).toMatchObject({
      status: "failed",
      artifacts: [{ role: "master", mediaType: "video/mp4" }],
      tooling: { window: { title: "Example" } },
    });
    expect(existsSync(path.join(harness.project, ".cappy", manifest["artifacts"][0]["path"]))).toBe(true);
    expect(existsSync(path.join(harness.project, ".cappy", "captures", result["data"]["captureId"], ".window"))).toBe(false);
  });

  it("completes the file on Ctrl+C and records the capture as cancelled", async () => {
    const log: string = path.join(harness.project, "helper.log");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], {
      windowHelper: helper({ log }),
      // Cappy and the helper first compare their clocks.
      interrupts: cancelOnLog(log, "started", 500),
      sim: { timeScale: 5 },
    });
    expect(code).toBe(130);
    expect(result["data"]["state"]).toBe("cancelled");
    expect(await readFile(log, "utf8")).toContain("stopped requested");
    expect(await manifestOf(result["data"])).toMatchObject({ status: "cancelled", artifacts: [{ role: "master" }] });
  });

  it("is cancelled when Ctrl+C closed the game's window before Cappy heard it", async () => {
    const log: string = path.join(harness.project, "helper.log");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], {
      windowHelper: helper({ log, endsAfterMs: 200, endReason: "window-closed" }),
      interrupts: cancelOnLog(log, "stopped window-closed"),
      sim: { timeScale: 5 },
    });
    expect(code).toBe(130);
    expect(await manifestOf(result["data"])).toMatchObject({ status: "cancelled", artifacts: [{ role: "master" }] });
  });

  it("stops waiting for the window on Ctrl+C", async () => {
    const log: string = path.join(harness.project, "helper.log");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], {
      windowHelper: helper({ log, neverStarts: true }),
      interrupts: cancelOnLog(log, "record"),
    });
    expect(code).toBe(130);
    expect(result["data"]).toMatchObject({ state: "cancelled", artifacts: [] });
  });

  it("runs the finished-video check on the master", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro"], { windowHelper: helper({ master: "VIDEOBLACK" }) });
    expect(code).toBe(1);
    expect(result["error"]["code"]).toBe("VIDEO_BLACK");
  });

  it("leaves record --capture to OBS", async () => {
    const { code, result } = await runCli(harness, ["record", "--capture", "--duration", "0.1"], { windowHelper: helper() });
    expect(code).toBe(2);
    expect(result["error"]["message"]).toContain("window recorder");
  });
});

describe("doctor and the window recorder", () => {
  const checkOf = (result: Record<string, any>): Record<string, any> | undefined =>
    result["data"]["checks"].find((check: { id: string }) => check.id === "recorder.window");

  it("passes when a window can be recorded here", async () => {
    const { code, result } = await runCli(harness, ["doctor"], { windowHelper: helper() });
    expect(code).toBe(0);
    expect(checkOf(result)).toMatchObject({ status: "pass", details: { presets: ["window"] } });
  });

  it("fails with the setting to change when macOS does not allow it", async () => {
    const { code, result } = await runCli(harness, ["doctor"], { windowHelper: helper({ screenRecording: false }) });
    expect(code).toBe(4);
    expect(checkOf(result)).toMatchObject({
      status: "fail",
      summary: expect.stringContaining("System Settings"),
      details: { code: "SCREEN_RECORDING_DENIED" },
    });
  });

  it("says nothing when no preset records a window", async () => {
    await configure(harness, {}, { obs: undefined, presets: { live: {} } });
    expect(checkOf((await runCli(harness, ["doctor"])).result)).toBeUndefined();
  });

  it.runIf(process.platform !== "darwin")("fails on another platform only when the default preset needs the recorder", async () => {
    expect(checkOf((await runCli(harness, ["doctor"])).result)).toMatchObject({
      status: "fail",
      details: { code: "RECORDER_UNSUPPORTED" },
    });
    await configure(harness, {}, { obs: undefined, presets: { window: { recorder: { kind: "window", application: "Example Game" } } } });
    const { code, result } = await runCli(harness, ["doctor"]);
    expect(code).toBe(0);
    expect(checkOf(result)).toMatchObject({ status: "warn" });
  });
});

describe("windowTimeline", () => {
  it("measures every event from the master's first frame", () => {
    const times: WindowCaptureTimes = { firstFrameAt: 1_000, operationStarted: 1_250, operationEnded: 3_250, recordingStopped: 3_260 };
    const event: TimelineEvent = { id: "evt_1", source: "adapter", seq: 0, t: 500, type: "IMPACT", correlationId: "op_1" };
    const { timeline, adapterOffsetMs } = windowTimeline([event], times, "SCENARIO", "op_1", () => "evt_x");
    expect(adapterOffsetMs).toBe(250);
    expect(timeline.map(({ type, t, seq }) => [type, t, seq])).toEqual([
      ["RECORDING_STARTED", 0, 0],
      ["SCENARIO_STARTED", 250, 1],
      ["IMPACT", 750, 2],
      ["SCENARIO_COMPLETED", 2_250, 3],
      ["RECORDING_STOPPED", 2_260, 4],
    ]);
  });
});
