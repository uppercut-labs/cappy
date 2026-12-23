import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeObsOptions } from "@uppercut-labs/cappy-fixture-fake-obs";
import { manifestSchema } from "@uppercut-labs/cappy-internal-core";
import { PORTABLE_OBS_RELEASE } from "@uppercut-labs/cappy-internal-obs";
import { RELEASE_FILES } from "../../obs/test/portable-support.js";
import { type Harness, cancelWhen, configure, createHarness, disposeHarness, runCli } from "./support.js";

/*
 * OBS presets that name a window, watch the live picture, or let Cappy make
 * the scene, run through the CLI against the fake OBS.
 */

const GAME: string = "Demo Game (DEBUG):Engine:demo.exe";
/** Slows the simulator's half-second scenario enough for the recorder to act while it runs. */
const SLOW: { readonly sim: Record<string, unknown> } = { sim: { timeScale: 8 } };

const portableSupported: boolean = process.platform === "win32" && process.arch === "x64";

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-picture-");
});

afterEach(async () => {
  await disposeHarness(harness);
});

async function configurePreset(
  recorder: Record<string, unknown>,
  obs: FakeObsOptions = {},
  preset: Record<string, unknown> = {},
): Promise<void> {
  await configure(harness, obs, {
    presets: { trailer: { ...preset, recorder: { kind: "obs", ...recorder } } },
    defaultPreset: "trailer",
  });
}

async function readManifest(result: Record<string, any>): Promise<Record<string, any>> {
  const manifest = JSON.parse(await readFile(path.join(harness.project, ".cappy", result["data"]["manifest"]), "utf8")) as Record<
    string,
    any
  >;
  expect(manifestSchema.safeParse(manifest).success).toBe(true);
  return manifest;
}

describe("cappy run with an OBS window", () => {
  const source = { name: "Game", kind: "window_capture", scene: "Capture" } as const;

  it("captures a window that opens after recording started", async () => {
    await configurePreset({ window: { title: "Demo Game" } }, { inputs: [source], currentScene: "Capture" });
    const opened: NodeJS.Timeout = setInterval(() => {
      if (harness.obs.recording) harness.obs.openWindow(GAME);
    }, 20);
    const { code, result } = await runCli(harness, ["run", "boss_intro"], SLOW);
    clearInterval(opened);
    expect(result["error"]).toBeUndefined();
    expect(code).toBe(0);
    expect((await readManifest(result))["result"]["checks"]).toEqual(
      expect.arrayContaining([
        { name: "obs.window", passed: true, detail: GAME },
        { name: "obs.picture", passed: true },
      ]),
    );
  });

  it("fails with OBS_WINDOW_NOT_FOUND and keeps the master to look at", async () => {
    await configurePreset({ window: { executable: "demo.exe", waitMs: 400 } }, { inputs: [source], currentScene: "Capture" });
    const { code, result } = await runCli(harness, ["run", "boss_intro"], SLOW);
    expect(code).toBe(1);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "OBS_WINDOW_NOT_FOUND" },
      data: { state: "failed", artifacts: [{ role: "master" }] },
    });
    const manifest = await readManifest(result);
    expect(manifest).toMatchObject({ status: "failed", result: { error: { code: "OBS_WINDOW_NOT_FOUND" } } });
    expect(manifest["result"]["checks"]).toContainEqual({ name: "obs.window", passed: false, detail: 'executable "demo.exe"' });
    expect(existsSync(path.join(harness.project, ".cappy", manifest["artifacts"][0].path))).toBe(true);
    expect(harness.obs.recording).toBe(false);
    expect(await readdir(harness.obsOutput)).toEqual([]);
  });

  it("fails when the scenario ends before the window appeared, however long the wait", async () => {
    await configurePreset({ window: { title: "Demo Game", waitMs: 60_000 } }, { inputs: [source], currentScene: "Capture" });
    const { result } = await runCli(harness, ["run", "boss_intro"]);
    expect(result).toMatchObject({ kind: "failed", error: { code: "OBS_WINDOW_NOT_FOUND" }, data: { artifacts: [{ role: "master" }] } });
  });

  it("fails with OBS_PICTURE_BLACK when the window shows nothing", async () => {
    await configurePreset({ window: { title: "Demo Game" }, blackAfterMs: 500 }, { inputs: [source], currentScene: "Capture" });
    harness.obs.openWindow(GAME, "black");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], SLOW);
    expect(code).toBe(1);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "OBS_PICTURE_BLACK" },
      data: { state: "failed", artifacts: [{ role: "master" }] },
    });
  });

  /** What Cappy's own log says happened, in order. */
  async function logged(result: Record<string, any>): Promise<string[]> {
    const lines: string[] = (await readFile(path.join(harness.project, ".cappy", result["data"]["log"]), "utf8")).trim().split("\n");
    return lines.map((line: string): string => (JSON.parse(line) as { event: string }).event);
  }

  it("does not start the scenario before a window it found shows a picture", async () => {
    await configurePreset({ window: { title: "Demo Game" } }, { inputs: [source], currentScene: "Capture" });
    harness.obs.openWindow(GAME, "black");
    let shownAfterMs: number | undefined;
    let recordingSince: number | undefined;
    const showing: NodeJS.Timeout = setInterval(() => {
      if (!harness.obs.recording) return;
      recordingSince ??= performance.now();
      if (shownAfterMs === undefined && performance.now() - recordingSince > 1_000) {
        shownAfterMs = performance.now() - recordingSince;
        harness.obs.openWindow(GAME, "content");
      }
    }, 20);
    const { code, result } = await runCli(harness, ["run", "boss_intro"]);
    clearInterval(showing);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const manifest = await readManifest(result);
    const started = manifest["timing"]["timeline"].find((event: { type: string }) => event.type === "SCENARIO_STARTED");
    expect(shownAfterMs).toBeGreaterThan(1_000);
    expect(started["t"]).toBeGreaterThan(900);
    expect(manifest["result"]["checks"]).toContainEqual({ name: "obs.picture", passed: true });
  });

  it("never starts the scenario when a window it found stays black, and keeps the master to look at", async () => {
    await configurePreset({ window: { title: "Demo Game" }, blackAfterMs: 500 }, { inputs: [source], currentScene: "Capture" });
    harness.obs.openWindow(GAME, "black");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], SLOW);
    expect(code).toBe(1);
    expect(result).toMatchObject({ error: { code: "OBS_PICTURE_BLACK" }, data: { artifacts: [{ role: "master" }] } });
    expect((await readManifest(result))["result"]["checks"]).toContainEqual(
      expect.objectContaining({ name: "obs.picture", passed: false }),
    );
    const events: string[] = await logged(result);
    expect(events).toContain("recording.started");
    expect(events).not.toContain("operation.started");
  });

  it("can be cancelled while it waits for the picture", async () => {
    await configurePreset({ window: { title: "Demo Game" }, blackAfterMs: 60_000 }, { inputs: [source], currentScene: "Capture" });
    harness.obs.openWindow(GAME, "black");
    const { code, result } = await runCli(harness, ["run", "boss_intro"], {
      interrupts: cancelWhen(() => harness.obs.recording, 300),
    });
    expect(code).toBe(130);
    expect(result).toMatchObject({ error: { code: "OPERATION_CANCELLED" }, data: { state: "cancelled" } });
    expect(await logged(result)).not.toContain("operation.started");
    expect(harness.obs.recording).toBe(false);
  });

  it("starts the scenario at once when the window opens on one flat colour, or OBS gives no screenshots", async () => {
    await configurePreset({ window: { title: "Demo Game" } }, { inputs: [source], currentScene: "Capture" });
    harness.obs.openWindow(GAME, "white");
    const flat = await runCli(harness, ["run", "boss_intro"]);
    expect(flat.code, JSON.stringify(flat.result["error"])).toBe(0);
    await harness.obs.close();
    await configurePreset(
      { window: { title: "Demo Game" }, blackAfterMs: 60_000 },
      {
        inputs: [source],
        currentScene: "Capture",
        failRequests: { GetSourceScreenshot: { code: 702, comment: "Failed to render screenshot." } },
      },
    );
    harness.obs.openWindow(GAME, "black");
    const unseen = await runCli(harness, ["run", "boss_intro"]);
    expect(unseen.code, JSON.stringify(unseen.result["error"])).toBe(0);
    expect(unseen.result["warnings"]).toContainEqual(expect.stringContaining("was not checked for black"));
  });

  it("sends an ordinary preset's OBS nothing new", async () => {
    await configure(harness, { inputs: [source] });
    const { code, result } = await runCli(harness, ["run", "boss_intro"]);
    expect(code).toBe(0);
    expect(new Set(harness.obs.requests.map((request) => request.requestType))).toEqual(
      new Set(["GetVersion", "GetSceneList", "GetRecordStatus", "StartRecord", "StopRecord"]),
    );
    expect((await readManifest(result))["result"]["checks"].map((check: { name: string }) => check.name)).not.toContain("obs.picture");
  });
});

describe("cappy run with a managed scene", () => {
  it("creates the scene, records the window and only the game's sound, and puts OBS back", async () => {
    await configurePreset(
      { window: { title: "Demo Game" }, managed: true },
      { scenes: ["Gameplay"], windows: [GAME], inputs: [{ name: "Mic/Aux", kind: "wasapi_input_capture", muted: false }] },
    );
    const { code, result } = await runCli(harness, ["run", "boss_intro"]);
    expect(result["error"]).toBeUndefined();
    expect(code).toBe(0);
    expect(result["data"]["obs"]["scene"]).toBe("Capture");
    expect(result["warnings"]).toEqual([]);
    expect(harness.obs.audibleAtStart).toEqual(["Cappy Game Audio"]);
    expect(harness.obs.currentScene).toBe("Gameplay");
    expect(harness.obs.inputs.get("Mic/Aux")?.muted).toBe(false);
  });

  it("reports a locked-up OBS of the user's without restarting it or asking again", async () => {
    await configurePreset({ window: { title: "Demo Game" }, managed: true }, { scenes: ["Gameplay"], lockedUp: true });
    const { result } = await runCli(harness, ["run", "boss_intro"]);
    expect(result).toMatchObject({ kind: "failed", error: { code: "OBS_REQUEST_FAILED", details: { requestType: "CreateScene" } } });
    expect(harness.obs.requests.filter((request) => request.requestType === "CreateScene")).toHaveLength(1);
  });

  it("passes doctor before the scene exists, without creating it", async () => {
    await configurePreset({ window: { title: "Demo Game" }, managed: true }, { scenes: ["Gameplay"] });
    const { result } = await runCli(harness, ["doctor"]);
    const checks = Object.fromEntries(result["data"]["checks"].map((check: { id: string; status: string }) => [check.id, check.status]));
    expect(checks).toMatchObject({ obs: "pass" });
    expect(checks).not.toHaveProperty("obs.scenes");
    expect(harness.obs.scenes).toEqual(["Gameplay"]);
  });
});

describe("cappy record --capture with an OBS window", () => {
  it("captures the window, or fails and keeps the master", async () => {
    await configurePreset({ window: { title: "Demo Game", waitMs: 300 }, managed: true }, { windows: [GAME] });
    const recorded = await runCli(harness, ["record", "--capture", "--duration", "0.5"]);
    expect(recorded.result["error"]).toBeUndefined();
    expect(recorded.result["data"]["master"]).toMatchObject({ role: "master" });

    harness.obs.closeWindow(GAME);
    const failed = await runCli(harness, ["record", "--capture", "--duration", "5"], { sim: { timeScale: 20 } });
    expect(failed.code).toBe(1);
    expect(failed.result).toMatchObject({
      kind: "failed",
      error: { code: "OBS_WINDOW_NOT_FOUND" },
      data: { replayable: false, master: { role: "master" }, session: { state: { kind: "failed" } } },
    });
  });
});

describe("the portable OBS", () => {
  /** What a host without an installed portable OBS answers: only Windows x64 can have one. */
  const code: string = portableSupported ? "OBS_PORTABLE_MISSING" : "CONFIG_INVALID";

  it("fails a capture before the game launches, and never downloads by itself", async () => {
    const home: string = path.join(harness.project, "portable");
    await mkdir(home);
    await configure(harness, {}, { obs: { portable: true } });
    const { result } = await runCli(harness, ["run", "boss_intro"], { env: { CAPPY_OBS_HOME: home } });
    expect(result).toMatchObject({ kind: "failed", error: { code } });
    expect(await readdir(home)).toEqual([]);
    expect(harness.obs.requests).toEqual([]);
  });

  it("is reported by doctor instead of the user's OBS", async () => {
    await configure(harness, {}, { obs: { portable: true } });
    const { result } = await runCli(harness, ["doctor"], { env: { CAPPY_OBS_HOME: path.join(harness.project, "portable") } });
    expect(result["data"]["checks"]).toContainEqual(
      expect.objectContaining({ id: "obs", status: "fail", details: expect.objectContaining({ code }) }),
    );
    expect(harness.obs.requests).toEqual([]);
  });

  it.runIf(portableSupported)("is reported as installed once its files are there", async () => {
    const home: string = path.join(harness.project, "portable");
    for (const [name, contents] of Object.entries(RELEASE_FILES)) {
      const file: string = path.join(home, PORTABLE_OBS_RELEASE.version, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    await configure(harness, {}, { obs: { portable: true } });
    const { result } = await runCli(harness, ["doctor"], { env: { CAPPY_OBS_HOME: home } });
    expect(result["data"]["checks"]).toContainEqual(expect.objectContaining({ id: "obs", status: "pass" }));
  });

  it("has one subcommand", async () => {
    await configure(harness);
    expect(await runCli(harness, ["obs"])).toMatchObject({ code: 2, result: { kind: "failed", error: { code: "USAGE_INVALID" } } });
    expect((await runCli(harness, ["obs", "remove"])).code).toBe(2);
  });
});
