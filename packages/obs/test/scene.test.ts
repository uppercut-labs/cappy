import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeObsOptions, FakeObsServer } from "@uppercut-labs/cappy-fixture-fake-obs";
import type { CappyError, ObsRecorderConfig } from "@uppercut-labs/cappy-internal-core";
import {
  ALLOWED_OBS_REQUESTS,
  MANAGED_OBS_REQUESTS,
  ObsRecorder,
  PICTURE_OBS_REQUESTS,
  WINDOW_OBS_REQUESTS,
} from "@uppercut-labs/cappy-internal-obs";

const GAME: string = "Demo Game (DEBUG):Engine:demo.exe";
const OTHER: string = "Editor:Editor:editor.exe";
const TIMEOUT_MS: number = 1_000;

const followed: ObsRecorderConfig = { kind: "obs", window: { title: "Demo Game", waitMs: 600 }, blackAfterMs: 400 };
const managed: ObsRecorderConfig = { ...followed, managed: true };

let dir: string;
let obs: FakeObsServer;
let recorder: ObsRecorder;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "cappy-obs-scene-")));
});

afterEach(async () => {
  await recorder.close();
  await obs.close();
  await rm(dir, { recursive: true, force: true });
});

async function connect(): Promise<ObsRecorder> {
  const connected = await ObsRecorder.connect({ url: obs.url }, { env: {}, timeoutMs: TIMEOUT_MS });
  if (connected.kind === "failed") throw new Error(connected.error.message);
  return connected.value;
}

async function start(options: FakeObsOptions): Promise<void> {
  obs = await FakeObsServer.start({ recordDirectory: dir, scenes: ["Gameplay", "Capture"], ...options });
  recorder = await connect();
}

async function prepare(config: ObsRecorderConfig, scene: string | undefined = "Capture"): Promise<CappyError | undefined> {
  const prepared = await recorder.prepare(scene, { switchScene: true, timeoutMs: TIMEOUT_MS, recorder: config });
  return prepared.kind === "succeeded" ? undefined : prepared.error;
}

/** The error the recorder reports within a time, or undefined. */
function failure(ms: number): Promise<CappyError | undefined> {
  return Promise.race([recorder.failed, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))]);
}

function windowOf(input: string): unknown {
  return obs.inputs.get(input)?.settings["window"];
}

function changes(): string[] {
  return obs.requests.map((request) => request.requestType).filter((type) => /^(Create|Set|Remove)/.test(type));
}

const windowCapture = { name: "Game", kind: "window_capture", scene: "Capture", settings: { window: OTHER, method: 2 } } as const;

describe("following a window in the user's scene", () => {
  it("points the scene's window source at a window that opens after recording started", async () => {
    await start({ inputs: [windowCapture] });
    expect(await prepare(followed)).toBeUndefined();
    expect((await recorder.start(TIMEOUT_MS)).kind).toBe("succeeded");
    expect(windowOf("Game")).toBe(OTHER);
    expect(recorder.missingWindow()?.code).toBe("OBS_WINDOW_NOT_FOUND");

    setTimeout(() => obs.openWindow(GAME), 200);
    expect(await failure(1_200)).toBeUndefined();
    expect(obs.inputs.get("Game")?.settings).toEqual({ window: GAME, method: 2 });
    expect(recorder.missingWindow()).toBeUndefined();
    expect(recorder.checks).toEqual([
      { name: "obs.window", passed: true, detail: GAME },
      { name: "obs.picture", passed: true },
    ]);
  });

  it("points at a window that is already open before recording starts", async () => {
    await start({ inputs: [windowCapture], windows: [GAME] });
    await prepare(followed);
    await recorder.start(TIMEOUT_MS);
    const types: string[] = obs.requests.map((request) => request.requestType);
    expect(types.indexOf("SetInputSettings")).toBeGreaterThan(-1);
    expect(types.indexOf("SetInputSettings")).toBeLessThan(types.indexOf("StartRecord"));
  });

  it("fails when the window does not appear in time, even while OBS still lists it as the closed selection", async () => {
    await start({ inputs: [{ ...windowCapture, settings: { window: GAME } }], windows: [OTHER] });
    await prepare(followed);
    await recorder.start(TIMEOUT_MS);
    const error: CappyError | undefined = await failure(3_000);
    expect(error).toMatchObject({ code: "OBS_WINDOW_NOT_FOUND", details: { openExecutables: ["editor.exe"] } });
    expect(error?.message).toContain('title "Demo Game" after 600 ms');
    expect(recorder.checks).toEqual([{ name: "obs.window", passed: false, detail: 'title "Demo Game"' }]);
  });

  it("only reads, points one source, and samples", async () => {
    await start({ inputs: [windowCapture], windows: [GAME] });
    await prepare(followed);
    await recorder.start(TIMEOUT_MS);
    await recorder.stop(TIMEOUT_MS);
    expect(new Set(changes())).toEqual(new Set(["SetCurrentProgramScene", "SetInputSettings"]));
    const allowed: ReadonlySet<string> = new Set([...ALLOWED_OBS_REQUESTS, ...WINDOW_OBS_REQUESTS, ...PICTURE_OBS_REQUESTS]);
    expect(obs.requests.filter((request) => !allowed.has(request.requestType))).toEqual([]);
  });

  it("says so when the scene has no window source, or several", async () => {
    await start({ inputs: [{ name: "Screen", kind: "monitor_capture", scene: "Capture" }] });
    expect(await prepare(followed)).toMatchObject({ code: "OBS_SCENE_MISSING", details: { sources: [] } });
    await recorder.close();
    await obs.close();
    await start({ inputs: [windowCapture, { ...windowCapture, name: "Second" }] });
    expect(await prepare(followed)).toMatchObject({ code: "OBS_SCENE_MISSING", details: { sources: ["Game", "Second"] } });
  });

  it("refuses a window on an OBS that is not on Windows before asking it anything", async () => {
    await start({ platform: "macos", inputs: [windowCapture] });
    expect((await prepare(followed))?.code).toBe("CONFIG_INVALID");
    expect(obs.requests.map((request) => request.requestType)).toEqual(["GetVersion"]);
  });
});

describe("a black picture", () => {
  it("fails once the picture has stayed black for the limit", async () => {
    await start({ inputs: [windowCapture] });
    obs.openWindow(GAME, "black");
    await prepare(followed);
    await recorder.start(TIMEOUT_MS);
    const error: CappyError | undefined = await failure(3_000);
    expect(error).toMatchObject({ code: "OBS_PICTURE_BLACK", details: { scene: "Capture", window: GAME, blackAfterMs: 400 } });
    expect(recorder.checks).toContainEqual(expect.objectContaining({ name: "obs.picture", passed: false }));
  });

  it("is checked without a window when only the limit is set", async () => {
    await start({ inputs: [{ name: "Screen", kind: "monitor_capture", scene: "Capture" }] });
    expect(await prepare({ kind: "obs", blackAfterMs: 300 })).toBeUndefined();
    await recorder.start(TIMEOUT_MS);
    expect((await failure(3_000))?.code).toBe("OBS_PICTURE_BLACK");
  });

  it("is not sampled for a preset with neither", async () => {
    await start({});
    await prepare({ kind: "obs" });
    await recorder.start(TIMEOUT_MS);
    expect(await failure(600)).toBeUndefined();
    expect(obs.requests.some((request) => request.requestType === "GetSourceScreenshot")).toBe(false);
  });

  it("does not count a white loading window as black, or as the game's picture", async () => {
    await start({ inputs: [windowCapture] });
    obs.openWindow(GAME, "white");
    await prepare(followed);
    await recorder.start(TIMEOUT_MS);
    expect(await failure(800)).toBeUndefined();
    expect(recorder.checks.map((check) => check.name)).toEqual(["obs.window"]);
    obs.openWindow(GAME, "black");
    expect((await failure(3_000))?.code).toBe("OBS_PICTURE_BLACK");
  });

  it("warns instead of failing when OBS gives no screenshots", async () => {
    await start({
      inputs: [windowCapture],
      windows: [GAME],
      failRequests: { GetSourceScreenshot: { code: 702, comment: "Failed to render screenshot." } },
    });
    await prepare(followed);
    await recorder.start(TIMEOUT_MS);
    expect(await failure(2_000)).toBeUndefined();
    expect(recorder.takeWarnings()).toEqual([expect.stringContaining("was not checked for black")]);
  });
});

describe("a managed scene", () => {
  it("creates the scene, a window capture fitted to the canvas, and the game's sound", async () => {
    await start({ canvas: { width: 1920, height: 1080 } });
    const prepared = await recorder.prepare(undefined, { switchScene: false, timeoutMs: TIMEOUT_MS, recorder: managed });
    expect(prepared).toEqual({ kind: "succeeded", value: { scene: "Cappy" } });
    expect(obs.currentScene).toBe("Cappy");
    expect([...obs.inputs].map(([name, input]) => [name, input.kind])).toEqual([
      ["Cappy Window", "window_capture"],
      ["Cappy Game Audio", "wasapi_process_output_capture"],
    ]);
    expect(obs.sceneItems.get("Cappy")?.[0]?.transform).toMatchObject({
      positionX: 0,
      positionY: 0,
      boundsType: "OBS_BOUNDS_SCALE_INNER",
      boundsWidth: 1920,
      boundsHeight: 1080,
    });

    obs.openWindow(GAME);
    await recorder.start(TIMEOUT_MS);
    expect(windowOf("Cappy Window")).toBe(GAME);
    expect(windowOf("Cappy Game Audio")).toBe(GAME);
    await recorder.stop(TIMEOUT_MS);
    await recorder.close();
    expect(obs.currentScene).toBe("Gameplay");
  });

  it("changes nothing when it is prepared again for the same preset", async () => {
    await start({ windows: [GAME] });
    await prepare(managed);
    await recorder.start(TIMEOUT_MS);
    await recorder.stop(TIMEOUT_MS);
    await recorder.close();

    obs.requests.length = 0;
    recorder = await connect();
    expect(await prepare(managed)).toBeUndefined();
    await recorder.start(TIMEOUT_MS);
    // Only the live scene is switched, and it was switched back after the first capture.
    expect(changes()).toEqual(["SetCurrentProgramScene"]);
  });

  it("updates the same inputs for a preset that names another window, without the old one leaking in", async () => {
    await start({ windows: [GAME, OTHER] });
    await prepare(managed);
    await recorder.start(TIMEOUT_MS);
    await recorder.stop(TIMEOUT_MS);
    await recorder.close();

    recorder = await connect();
    const other: ObsRecorderConfig = { ...managed, window: { executable: "editor.exe", waitMs: 600 }, audio: "none" };
    expect(await prepare(other, "Second")).toBeUndefined();
    expect(windowOf("Cappy Window")).toBe("");
    await recorder.start(TIMEOUT_MS);
    expect(windowOf("Cappy Window")).toBe(OTHER);
    expect([...obs.inputs.keys()]).toEqual(["Cappy Window", "Cappy Game Audio"]);
    expect(obs.sceneItems.get("Second")?.map((item) => item.source)).toEqual(["Cappy Window"]);
    expect(obs.requests.some((request) => request.requestType === "RemoveInput")).toBe(false);
  });

  it("waits for an input that OBS is still removing instead of recording an empty scene", async () => {
    await start({
      inputs: [{ name: "Cappy Window", kind: "window_capture", scene: "Capture", settings: { window: GAME } }],
      windows: [GAME],
    });
    // RemoveInput has answered, but the name is still taken.
    obs.removeInput("Cappy Window", 400);
    expect(await prepare(managed)).toBeUndefined();
    expect(obs.sceneItems.get("Capture")?.map((item) => item.source)).toEqual(["Cappy Window", "Cappy Game Audio"]);
    await recorder.start(TIMEOUT_MS);
    expect(obs.scenePicture("Capture")).toBe("content");
  });

  it("retries a create that OBS refuses because the removed input's name is still taken", async () => {
    await start({ inputs: [{ name: "Cappy Window", kind: "window_capture", scene: "Capture" }], windows: [GAME] });
    obs.removeInput("Cappy Window", 300);
    obs.handle("GetInputList", () => ({
      inputs: [...obs.inputs]
        .filter(([, input]) => !input.removing)
        .map(([inputName, input]) => ({ inputName, unversionedInputKind: input.kind })),
    }));
    expect(await prepare(managed)).toBeUndefined();
    expect(
      obs.requests.filter((request) => request.requestType === "CreateInput" && request.requestData?.["inputName"] === "Cappy Window")
        .length,
    ).toBeGreaterThan(1);
    expect(obs.sceneItems.get("Capture")?.map((item) => item.source)).toEqual(["Cappy Window", "Cappy Game Audio"]);
  });

  it("fails when the name never becomes free", async () => {
    await start({ inputs: [{ name: "Cappy Window", kind: "window_capture", scene: "Capture" }] });
    obs.removeInput("Cappy Window", 60_000);
    expect((await prepare(managed))?.code).toBe("OBS_REQUEST_FAILED");
  });

  it("does not take over an input of another kind that has its name", async () => {
    await start({ inputs: [{ name: "Cappy Window", kind: "browser_source" }] });
    expect(await prepare(managed)).toMatchObject({ code: "OBS_SCENE_MISSING", details: { kind: "browser_source" } });
  });

  it("records the game's sound but not the desktop or a microphone, and turns those back on", async () => {
    await start({
      windows: [GAME],
      inputs: [
        { name: "Desktop Audio", kind: "wasapi_output_capture", muted: false },
        { name: "Mic/Aux", kind: "wasapi_input_capture", muted: false },
        { name: "Muted Mic", kind: "wasapi_input_capture", muted: true },
      ],
    });
    await prepare(managed);
    expect(obs.inputs.get("Mic/Aux")?.muted).toBe(false);
    await recorder.start(TIMEOUT_MS);
    expect(obs.audibleAtStart).toEqual(["Cappy Game Audio"]);
    await recorder.stop(TIMEOUT_MS);
    expect([...obs.inputs].filter(([, input]) => input.muted === false).map(([name]) => name)).toEqual([
      "Desktop Audio",
      "Mic/Aux",
      "Cappy Game Audio",
    ]);
  });

  it("records no sound at all with audio none", async () => {
    await start({ windows: [GAME], inputs: [{ name: "Desktop Audio", kind: "wasapi_output_capture", muted: false }] });
    await prepare({ ...managed, audio: "none" });
    await recorder.start(TIMEOUT_MS);
    expect(obs.audibleAtStart).toEqual([]);
  });

  it("gives the user's OBS its scene and sound back when a capture is abandoned, before the recorder is closed", async () => {
    await start({ windows: [GAME], inputs: [{ name: "Desktop Audio", kind: "wasapi_output_capture", muted: false }] });
    await prepare(managed);
    await recorder.start(TIMEOUT_MS);
    expect([obs.currentScene, obs.inputs.get("Desktop Audio")?.muted]).toEqual(["Capture", true]);
    await recorder.abort(TIMEOUT_MS);
    expect([obs.currentScene, obs.inputs.get("Desktop Audio")?.muted]).toEqual(["Gameplay", false]);
  });

  it("leaves the live scene alone when someone switched it during the capture", async () => {
    await start({ scenes: ["Gameplay", "Break"], windows: [GAME] });
    await prepare(managed);
    obs.currentScene = "Break";
    await recorder.close();
    expect(obs.currentScene).toBe("Break");
  });

  it("does not touch an OBS that is already recording", async () => {
    await start({});
    obs.recording = true;
    expect((await prepare(managed))?.code).toBe("OBS_ALREADY_RECORDING");
    expect(changes()).toEqual([]);
    obs.recording = false;
  });

  it("never asks OBS to remove anything", () => {
    const every: readonly string[] = [...ALLOWED_OBS_REQUESTS, ...WINDOW_OBS_REQUESTS, ...MANAGED_OBS_REQUESTS, ...PICTURE_OBS_REQUESTS];
    expect(every.filter((type: string): boolean => /Remove|Delete/.test(type))).toEqual([]);
  });
});
