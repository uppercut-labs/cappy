import { existsSync, readdirSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, cancelWhen, configure, createHarness, disposeHarness, runCli } from "./support.js";

/*
 * The movie recorder (SPEC 12.1) with the adapter simulator rendering
 * offline and the fake media tools: no OBS, frames trimmed to the operation,
 * hashed, encoded, and verified, and an exact frame-based timeline.
 */

let harness: Harness;

/** The simulator writes no audio unless a test asks for it. */
const SILENT_GAME = { sound: false };
const MOVIE = { kind: "movie", fps: 30, launchArgs: ["--movie", "{movieFile}"] };

beforeEach(async () => {
  harness = await createHarness("cappy-movie-");
  await configure(
    harness,
    {},
    {
      obs: undefined,
      presets: {
        movie: {
          recorder: MOVIE,
          check: SILENT_GAME,
          derivatives: [
            { kind: "still", role: "impact", options: { at: { event: "IMPACT" } } },
            { kind: "clip", role: "cast", options: { start: { event: "SPELL_CAST" }, end: { event: "SCENARIO_COMPLETED" } } },
          ],
        },
        lossless: { recorder: { ...MOVIE, lossless: true }, check: SILENT_GAME },
      },
    },
  );
});

afterEach(async () => {
  await disposeHarness(harness);
});

async function manifestOf(data: Record<string, any>): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path.join(harness.project, ".cappy", data["manifest"]), "utf8")) as Record<string, any>;
}

describe("movie recorder", () => {
  it("captures a scenario from offline frames with an exact, frame-based timeline and no OBS", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-p", "movie"]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const data = result["data"];
    expect(data).toMatchObject({ state: "succeeded", recorder: "movie", take: 1 });
    expect(data["obs"]).toBeUndefined();
    // boss_intro ends at 620 ms (IMPACT at 500 ms lasting 120 ms): 19 frames at 30 fps.
    expect(data["movie"]).toMatchObject({ fps: 30, frameCount: 19, width: 64, height: 36, audio: false });
    const { start, end } = data["movie"]["sourceFrames"];
    expect(end - start).toBe(19);

    const manifest = await manifestOf(data);
    expect(manifest["status"]).toBe("succeeded");
    expect(manifest["timing"]["sync"]).toEqual({ reference: "movie_frames", adapterOffsetMs: 0, uncertaintyMs: 0, fps: 30 });
    expect(manifest["tooling"]["obs"]).toBeUndefined();
    expect(manifest["movie"]["frameHashes"]["frames"]).toHaveLength(19);
    expect(manifest["movie"]["frameHashes"]).toMatchObject({ algorithm: "sha256", pixelFormat: "rgba" });

    // Times are exact: frame n starts at n * 1000 / 30 ms, and events carry their master frame.
    const timeline = (manifest["timing"]["timeline"] as { type: string; t: number; frame?: number }[]).map((event) => [
      event.type,
      event.t,
      event.frame,
    ]);
    expect(timeline).toEqual([
      ["RECORDING_STARTED", 0, 0],
      ["SCENARIO_STARTED", 0, 0],
      ["BOSS_APPEAR", 100, 3],
      ["SPELL_CAST", 350, 11],
      ["IMPACT", 500, 15],
      ["SCENARIO_COMPLETED", 633.333, undefined],
      ["RECORDING_STOPPED", 633.333, undefined],
    ]);
    expect(result["warnings"]).toEqual([]);

    const roles: string[][] = (manifest["artifacts"] as { role: string; path: string; durationMs?: number }[]).map((artifact) => [
      artifact.role,
      path.basename(artifact.path),
    ]);
    expect(roles).toEqual([
      ["master", "master.mp4"],
      ["impact", "impact.png"],
      ["cast", "cast.mp4"],
    ]);
    expect(manifest["artifacts"][0]).toMatchObject({
      mediaType: "video/mp4",
      durationMs: 633.333,
      width: 64,
      height: 36,
      source: { tool: "ffmpeg" },
    });
    expect(manifest["artifacts"][2]["window"]).toMatchObject({ startMs: 350, endMs: 633.333 });
    expect(manifest["result"]["checks"].map((check: { name: string }) => check.name)).toEqual(
      expect.arrayContaining(["movie.frames", "movie.not_blank", "master.encode", "scenario.completed"]),
    );

    // The master holds exactly the operation's frames, and the scratch frames are gone.
    const master: string = await readFile(path.join(harness.project, ".cappy", manifest["artifacts"][0]["path"]), "utf8");
    const frames = JSON.parse(master.slice(master.indexOf("\n") + 1)) as { frames: string[] };
    expect(frames.frames.map((file: string) => path.basename(file))).toEqual(
      Array.from({ length: 19 }, (_, index: number) => `frame${String(start + index).padStart(8, "0")}.png`),
    );
    const directory: string = path.join(harness.project, ".cappy/captures", data["captureId"]);
    expect(existsSync(path.join(directory, ".movie"))).toBe(false);
    expect((await readdir(directory)).sort()).toEqual(["cast.mp4", "impact.png", "manifest.json", "master.mp4"]);
    expect(harness.obs.requests).toEqual([]);
  });

  it("renders identical frames for the same scenario every time, wherever the operation starts", async () => {
    const first = await runCli(harness, ["run", "boss_intro", "-p", "movie"]);
    const second = await runCli(harness, ["run", "boss_intro", "-p", "movie"], { sim: { movie: { frameIntervalMs: 7 } } });
    const hashes = async (data: Record<string, any>) => (await manifestOf(data))["movie"]["frameHashes"]["frames"] as string[];
    expect(await hashes(second.result["data"])).toEqual(await hashes(first.result["data"]));
    expect(new Set(await hashes(first.result["data"])).size).toBe(19);
  });

  it("keeps a lossless sequence that decodes to the hashed frames, and muxes the game's audio", async () => {
    const { code, result } = await runCli(harness, ["run", "menu_idle", "-p", "lossless"], { sim: { movie: { audio: true } } });
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const manifest = await manifestOf(result["data"]);
    expect(manifest["artifacts"].map((artifact: { role: string }) => artifact.role)).toEqual(["master", "sequence"]);
    expect(manifest["artifacts"][1]).toMatchObject({ mediaType: "video/x-matroska", path: expect.stringMatching(/sequence\.mkv$/) });
    expect(manifest["movie"]).toMatchObject({ frameCount: 1, audio: true });
    expect(manifest["result"]["checks"]).toContainEqual(expect.objectContaining({ name: "sequence.lossless", passed: true }));
    const master: string = await readFile(path.join(harness.project, ".cappy", manifest["artifacts"][0]["path"]), "utf8");
    // Frame n's audio starts at sample n * 48000 / 30.
    const { start, end } = manifest["movie"]["sourceFrames"];
    expect(master).toContain(`atrim=start_sample=${start * 1600}:end_sample=${end * 1600}`);
  });

  it("captures a replay with the movie recorder", async () => {
    const recorded = await runCli(harness, ["record", "-d", "0.2"]);
    const sessionId: string = recorded.result["data"]["session"]["id"] as string;
    const { code, result } = await runCli(harness, ["replay", sessionId, "-p", "lossless"]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const manifest = await manifestOf(result["data"]);
    expect(manifest["identity"]["source"]).toEqual({ kind: "replay", sessionId });
    expect(manifest["timing"]["timeline"].map((event: { type: string; frame?: number }) => [event.type, event.frame])).toEqual([
      ["RECORDING_STARTED", 0],
      ["REPLAY_STARTED", 0],
      ["PLAYER_SPAWN", 0],
      ["JUMP", 8],
      ["COIN", 12],
      ["REPLAY_COMPLETED", undefined],
      ["RECORDING_STOPPED", undefined],
    ]);
  });

  it("cancels a render, records it as cancelled, and removes the scratch frames", async () => {
    const rendered = (): boolean =>
      existsSync(path.join(harness.project, ".cappy/sessions")) && readdirSync(path.join(harness.project, ".cappy/sessions")).length > 0;
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-p", "movie"], {
      sim: { movie: { frameIntervalMs: 200 } },
      interrupts: cancelWhen(rendered),
    });
    expect(code).toBe(130);
    expect(await manifestOf(result["data"])).toMatchObject({ status: "cancelled", artifacts: [] });
    expect(existsSync(path.join(harness.project, ".cappy/captures", result["data"]["captureId"], ".movie"))).toBe(false);
  });

  it("needs a frame_exact adapter, and fails before recording without one", async () => {
    const config = JSON.parse(await readFile(path.join(harness.project, "cappy.config.json"), "utf8")) as Record<string, any>;
    // The game never learns where to render, so it is not frame-exact.
    config["presets"]["movie"]["recorder"]["launchArgs"] = ["--frames-go-to", "{movieDir}"];
    await writeFile(path.join(harness.project, "cappy.config.json"), JSON.stringify(config));
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-p", "movie"]);
    expect(code).toBe(1);
    expect(result["error"]).toMatchObject({ code: "CAPABILITY_MISSING", details: { missing: ["frame_exact"] } });
    expect(result["data"]["artifacts"]).toEqual([]);
  });

  it("fails when the adapter does not report the operation's frames", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-p", "movie"], { sim: { omitFrames: true } });
    expect(code).toBe(1);
    expect(result["error"]["code"]).toBe("MOVIE_FRAMES_UNREPORTED");
    expect((await manifestOf(result["data"]))["status"]).toBe("failed");
  });

  it("fails a render whose frames are all blank, and removes the scratch frames", async () => {
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-p", "movie"], { sim: { movie: { blank: true } } });
    expect(code).toBe(1);
    expect(result["error"]["code"]).toBe("MOVIE_FRAMES_BLANK");
    const manifest = await manifestOf(result["data"]);
    expect(manifest).toMatchObject({ status: "failed", result: { error: { code: "MOVIE_FRAMES_BLANK" } } });
    expect(existsSync(path.join(harness.project, ".cappy/captures", result["data"]["captureId"], ".movie"))).toBe(false);
  });

  it("refuses, before launching, a movie preset that never tells the game where to render", async () => {
    const config = JSON.parse(await readFile(path.join(harness.project, "cappy.config.json"), "utf8")) as Record<string, any>;
    config["presets"]["movie"]["recorder"]["launchArgs"] = ["--fps", "{fps}"];
    await writeFile(path.join(harness.project, "cappy.config.json"), JSON.stringify(config));
    const { code, result } = await runCli(harness, ["run", "boss_intro", "-p", "movie"]);
    expect(code).toBe(3);
    expect(result["error"]["code"]).toBe("CONFIG_INVALID");
    expect(existsSync(path.join(harness.project, ".cappy/captures"))).toBe(false);
  });

  it("refuses movie tokens in a launch that is not a movie capture", async () => {
    const config = JSON.parse(await readFile(path.join(harness.project, "cappy.config.json"), "utf8")) as Record<string, any>;
    config["game"]["args"] = [...config["game"]["args"], "--movie", "{movieFile}"];
    await writeFile(path.join(harness.project, "cappy.config.json"), JSON.stringify(config));
    const { code, result } = await runCli(harness, ["scenarios"]);
    expect(code).toBe(3);
    expect(result["error"]).toMatchObject({ code: "CONFIG_INVALID", details: { argument: "{movieFile}" } });
  });

  it("keeps record --capture on OBS", async () => {
    const { code, result } = await runCli(harness, ["record", "--capture", "-p", "movie"]);
    expect(code).toBe(2);
    expect(result["error"]["code"]).toBe("USAGE_INVALID");
  });

  it("gives a movie capture a long liveness timeout, so slow frames do not drop the game", async () => {
    // The simulator never answers pings: a real-time capture would drop it after timeouts.livenessMs.
    const movie = await runCli(harness, ["run", "boss_intro", "-p", "movie"], {
      sim: { respondToPings: false, movie: { frameIntervalMs: 400 } },
    });
    expect(movie.code, JSON.stringify(movie.result["error"])).toBe(0);
  }, 60_000);
});

describe("liveness timeout", () => {
  it("drops an unresponsive game after timeouts.livenessMs", async () => {
    const config = JSON.parse(await readFile(path.join(harness.project, "cappy.config.json"), "utf8")) as Record<string, any>;
    config["timeouts"]["livenessMs"] = 1_000;
    await writeFile(path.join(harness.project, "cappy.config.json"), JSON.stringify(config));
    const { code, result } = await runCli(harness, ["run", "boss_intro", "--no-capture"], { sim: { respondToPings: false, timeScale: 5 } });
    expect(code).toBe(1);
    expect(result["error"]["code"]).toBe("ADAPTER_UNRESPONSIVE");
  });

  it("rejects a liveness timeout under one second", async () => {
    const config = JSON.parse(await readFile(path.join(harness.project, "cappy.config.json"), "utf8")) as Record<string, any>;
    config["timeouts"]["livenessMs"] = 10;
    await writeFile(path.join(harness.project, "cappy.config.json"), JSON.stringify(config));
    const { code, result } = await runCli(harness, ["scenarios"]);
    expect(code).toBe(3);
    expect(result["error"]["details"]["issues"]).toContainEqual(expect.objectContaining({ path: "timeouts.livenessMs" }));
  });
});

describe.runIf(process.env["CAPPY_REAL_TOOLS"] === "1")("real FFmpeg movie master", { timeout: 120_000 }, () => {
  it("encodes a verified bt709 master with the trimmed audio, a lossless sequence, and pixel hashes", async () => {
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    delete config["tools"];
    await writeFile(configPath, JSON.stringify(config));
    const first = await runCli(harness, ["run", "boss_intro", "-p", "lossless"], { sim: { movie: { audio: true } } });
    expect(first.code, JSON.stringify(first.result["error"])).toBe(0);
    const second = await runCli(harness, ["run", "boss_intro", "-p", "lossless"], { sim: { movie: { audio: true, frameIntervalMs: 5 } } });
    expect(second.code, JSON.stringify(second.result["error"])).toBe(0);
    const [a, b] = await Promise.all([manifestOf(first.result["data"]), manifestOf(second.result["data"])]);
    expect(a["movie"]).toMatchObject({ frameCount: 19, width: 64, height: 36, audio: true });
    expect(b["movie"]["frameHashes"]["frames"]).toEqual(a["movie"]["frameHashes"]["frames"]);
    expect(a["result"]["checks"]).toContainEqual(expect.objectContaining({ name: "sequence.lossless", passed: true }));
    // Same frames, bit-exact encodes: the masters are byte-identical apart from the audio window, which differs here only because the simulator's tone runs from launch.
    expect(a["artifacts"][1]["sha256"]).toBe(b["artifacts"][1]["sha256"]);
  });
});
