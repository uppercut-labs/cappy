import { execFile } from "node:child_process";
import { cp, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CAPPY_VERSION, resolveExecutable } from "@uppercut-labs/cappy-internal-core";
import { type Harness, configure, createHarness, disposeHarness, repoRoot, runCli } from "../../packages/cli/test/support.js";

/*
 * Real Godot acceptance: the demo fixture runs headless under Cappy.
 * Opt-in with CAPPY_REAL_TOOLS=1; requires `godot` (4.x) on PATH.
 */
const godot = process.env["CAPPY_REAL_TOOLS"] === "1" ? await resolveExecutable("godot", { cwd: repoRoot }) : undefined;

// Each test launches real Godot and runs simulations in real time.
describe.runIf(godot !== undefined)("Godot adapter and demo", { timeout: 120_000 }, () => {
  let demo: string;
  let harness: Harness;

  beforeAll(async () => {
    const { assembleGodotDemo } = (await import(path.join(repoRoot, "scripts/assemble-godot-demo.mjs"))) as {
      assembleGodotDemo: (destination: string) => string;
    };
    const holder = await createHarness("cappy-godot-demo-");
    demo = assembleGodotDemo(path.join(holder.project, "demo"));
  });

  afterAll(async () => {
    await import("node:fs/promises").then(({ rm }) => rm(path.dirname(demo), { recursive: true, force: true }));
  });

  beforeEach(async () => {
    harness = await createHarness("cappy-godot-");
    await configure(
      harness,
      {},
      {
        project: { id: "godot-demo", name: "Cappy Godot Demo" },
        game: { command: godot, args: ["--headless", "--path", demo] },
        timeouts: { connectMs: 30_000, readyMs: 15_000, obsMs: 2_000, processMs: 60_000 },
      },
    );
  });

  afterEach(async () => {
    await disposeHarness(harness);
  });

  it("registers a deterministic scenario with parameters and declares its capabilities", async () => {
    const { code, result } = await runCli(harness, ["scenarios"]);
    expect(code).toBe(0);
    expect(result["data"]["adapter"]).toMatchObject({
      adapter: { name: "cappy-godot", version: "2.0.2" },
      game: { id: "cappy-godot-demo", name: "Cappy Godot Demo" },
      build: "0.1.0",
      capabilities: ["alternate_cameras", "deterministic_replay", "freeform_recording", "replay", "scenarios", "time_scale"],
    });
    expect(result["data"]["scenarios"]).toEqual([
      expect.objectContaining({
        id: "orb_launch",
        parameters: {
          power: expect.objectContaining({ type: "integer", minimum: 1, maximum: 5, default: 3 }),
          gravity: expect.objectContaining({ type: "number", minimum: 0.5, maximum: 4 }),
        },
        requiredCapabilities: ["scenarios"],
      }),
    ]);
  });

  it("warns at the handshake with an older addon but still lists the demo scenario", async () => {
    const oldDemo: string = path.join(harness.project, "legacy-demo");
    await cp(demo, oldDemo, { recursive: true });
    const addon: string = path.join(oldDemo, "addons/cappy/cappy_adapter.gd");
    const source: string = await readFile(addon, "utf8");
    const old: string = source.replace(/(const ADAPTER_VERSION[^=]*= )"[^"]+"/, '$1"0.1.0"');
    expect(old).not.toBe(source);
    await writeFile(addon, old);
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config: Record<string, unknown> = JSON.parse(await readFile(configPath, "utf8"));
    await writeFile(configPath, JSON.stringify({ ...config, game: { command: godot, args: ["--headless", "--path", oldDemo] } }));
    const discovery: Awaited<ReturnType<typeof runCli>> = await runCli(harness, ["scenarios"]);
    expect(discovery.code).toBe(0);
    expect(discovery.result).toMatchObject({
      kind: "succeeded",
      data: { adapter: { adapter: { name: "cappy-godot", version: "0.1.0" } }, scenarios: [expect.objectContaining({ id: "orb_launch" })] },
      warnings: [expect.stringContaining("0.1.0 is older than Cappy " + CAPPY_VERSION)],
    });
  });

  it("runs the demo scenario with semantic events in the Cappy timeline, identically every time", async () => {
    const first = await runCli(harness, ["run", "orb_launch", "--param", "power=4"]);
    expect(first.code).toBe(0);
    const second = await runCli(harness, ["run", "orb_launch", "--param", "power=4"]);
    const timeline = (result: Record<string, any>) =>
      result["data"]["events"].map((event: { type: string; t: number }) => [event.type, event.t]);
    const events = timeline(first.result);
    expect(events[0]).toEqual(["LAUNCH", 0]);
    expect(events.filter(([type]: [string]) => type === "BOUNCE").length).toBeGreaterThan(0);
    expect(events.at(-1)[0]).toBe("SETTLED");
    expect(timeline(second.result)).toEqual(events);
    expect([first.result["data"]["take"], second.result["data"]["take"]]).toEqual([1, 2]);
    expect(first.result["data"]["state"]).toBe("succeeded");
  });

  it("applies the game's parameter validation hook", async () => {
    const { result } = await runCli(harness, ["run", "orb_launch", "--param", "power=5", "--param", "gravity=3"]);
    expect(result).toMatchObject({
      kind: "failed",
      error: { code: "ADAPTER_OPERATION_FAILED", details: { adapterCode: "INVALID_PARAMETERS" } },
    });
  });

  it("records a freeform replay payload and replays it with the same timeline", async () => {
    const recorded = await runCli(harness, ["record", "--duration", "1.5"]);
    expect(recorded.code).toBe(0);
    const session = recorded.result["data"]["session"];
    expect(session).toMatchObject({ state: { kind: "completed", replay: { format: "cappy-godot-demo-runner-v1" } } });
    const stored = JSON.parse(await readFile(path.join(harness.project, ".cappy/sessions", session.id, "timeline.json"), "utf8")) as {
      type: string;
      t: number;
    }[];

    const replayed = await runCli(harness, ["replay", session.id, "--no-capture"]);
    expect(replayed.code).toBe(0);
    const shape = (events: { type: string; t: number }[]) => events.map((event) => [event.type, event.t]);
    expect(shape(replayed.result["data"]["events"])).toEqual(shape(stored));
    expect(stored[0]?.type).toBe("RUN_START");
    expect(stored.at(-1)?.type).toBe("RUN_END");
  });

  it("captures a stored Godot session's replay through the full capture pipeline", async () => {
    const recorded = await runCli(harness, ["record", "--duration", "1"]);
    const sessionId = recorded.result["data"]["session"]["id"] as string;
    const stored = JSON.parse(await readFile(path.join(harness.project, ".cappy/sessions", sessionId, "timeline.json"), "utf8")) as {
      type: string;
      t: number;
    }[];

    const { code, result } = await runCli(harness, ["replay", sessionId]);
    expect(code).toBe(0);
    expect(result["data"]).toMatchObject({ captured: true, state: "succeeded", take: 1, source: { kind: "replay", sessionId } });
    const manifest = JSON.parse(await readFile(path.join(harness.project, ".cappy", result["data"]["manifest"]), "utf8")) as Record<
      string,
      any
    >;
    expect(manifest["status"]).toBe("succeeded");
    // Game events on the master clock, shifted back, match the recording exactly.
    const offset = manifest["timing"]["sync"]["adapterOffsetMs"] as number;
    const game = (manifest["timing"]["timeline"] as { source: string; type: string; t: number }[]).filter(
      (event) => event.source === "adapter",
    );
    expect(game.map((event) => event.type)).toEqual(stored.map((event) => event.type));
    game.forEach((event, index) => expect(event.t - offset).toBeCloseTo(stored[index]?.t ?? NaN, 2));
  });

  it("runs the demo's variant as a second named build and compares the two builds", async () => {
    const configPath = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    config["builds"] = { b: { game: { args: ["--headless", "--path", demo, "--", "--variant=b"] } } };
    await import("node:fs/promises").then(({ writeFile }) => writeFile(configPath, JSON.stringify(config)));

    const listed = await runCli(harness, ["scenarios", "--build", "b"]);
    expect(listed.result["data"]["adapter"]["build"]).toBe("0.1.0+b");
    const { code, result } = await runCli(harness, [
      "compare-builds",
      "orb_launch",
      "base",
      "b",
      "-pa",
      "power=4",
      "--require-same-events",
    ]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    const { a, b, comparison } = result["data"];
    expect([a.state, b.state, comparison.status]).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect([comparison.a.gameBuild, comparison.b.gameBuild]).toEqual(["0.1.0", "0.1.0+b"]);
    const manifestB = JSON.parse(await readFile(path.join(harness.project, ".cappy", b.manifest), "utf8")) as Record<string, any>;
    expect(manifestB["build"]).toMatchObject({ name: "b", gameBuild: "0.1.0+b" });
    // Same simulation, different look: the variant only marks itself in the launch event.
    expect(manifestB["timing"]["timeline"].find((event: { type: string }) => event.type === "LAUNCH")["payload"]).toEqual({
      power: 4,
      variant: "b",
    });
  });

  it("replays a recorded session at half speed through the close camera, as the same simulation", async () => {
    const configPath = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    config["presets"] = {
      ...config["presets"],
      slowmo: { presentation: { timeScale: 0.5, camera: "close" } },
      drone: { presentation: { camera: "drone" } },
    };
    await import("node:fs/promises").then(({ writeFile }) => writeFile(configPath, JSON.stringify(config)));

    const recorded = await runCli(harness, ["record", "--duration", "1"]);
    const sessionId = recorded.result["data"]["session"]["id"] as string;
    const stored = JSON.parse(await readFile(path.join(harness.project, ".cappy/sessions", sessionId, "timeline.json"), "utf8")) as {
      type: string;
      t: number;
    }[];
    const replayed = await runCli(harness, ["replay", sessionId, "-p", "slowmo"]);
    expect(replayed.code, JSON.stringify(replayed.result["error"])).toBe(0);
    const manifest = JSON.parse(
      await readFile(path.join(harness.project, ".cappy", replayed.result["data"]["manifest"]), "utf8"),
    ) as Record<string, any>;
    const offset = manifest["timing"]["sync"]["adapterOffsetMs"] as number;
    const game = (manifest["timing"]["timeline"] as { source: string; type: string; t: number; payload?: { simT?: number } }[]).filter(
      (event) => event.source === "adapter",
    );
    expect(game.map((event) => event.type)).toEqual(stored.map((event) => event.type));
    game.forEach((event, index) => {
      expect(event.payload?.simT).toBeCloseTo(stored[index]?.t ?? NaN, 2);
      expect(event.t - offset).toBeCloseTo((stored[index]?.t ?? NaN) * 2, 1);
    });
    const unknown = await runCli(harness, ["replay", sessionId, "-p", "drone"]);
    expect(unknown.result["error"]).toMatchObject({ code: "ADAPTER_OPERATION_FAILED", details: { adapterCode: "UNKNOWN_CAMERA" } });
  });

  // Userinfo would make WebSocketPeer connect to the host after the "@".
  it.each([
    "ws://192.0.2.1:9",
    "ws://127.0.0.1:1@192.0.2.1:9/",
    "ws://127.0.0.1.example.com:9",
    "ws://localhost.example.com:9",
    "ws://[::1]@192.0.2.1:9",
  ])("refuses the non-loopback controller endpoint %s", async (endpoint) => {
    const env = { ...process.env, CAPPY_ENDPOINT: endpoint, CAPPY_SESSION_TOKEN: "token" };
    const { stdout, stderr } = await promisify(execFile)(godot ?? "godot", ["--headless", "--path", demo, "--quit-after", "30"], { env });
    expect(`${stdout}${stderr}`).toContain(`Cappy: refusing non-loopback endpoint ${endpoint}`);
  });
});

/*
 * Godot Movie Maker under the movie recorder. Opt-in with CAPPY_REAL_TOOLS=1
 * and CAPPY_GODOT_MOVIE=1: Movie Maker needs a real renderer, so Godot opens
 * a window, which headless hosts cannot do.
 */
describe.runIf(godot !== undefined && process.env["CAPPY_GODOT_MOVIE"] === "1")("Godot Movie Maker", { timeout: 180_000 }, () => {
  let demo: string;
  let harness: Harness;

  beforeAll(async () => {
    const holder: Harness = await createHarness("cappy-godot-movie-demo-");
    demo = path.join(holder.project, "demo");
    await cp(path.join(repoRoot, "fixtures/godot-demo"), demo, {
      recursive: true,
      filter: (source: string): boolean => !source.split(path.sep).includes(".godot"),
    });
    const install: Awaited<ReturnType<typeof runCli>> = await runCli(holder, ["addon", "install", "demo"]);
    expect(install.result).toMatchObject({ kind: "succeeded", data: { version: CAPPY_VERSION, lock: "addons/cappy.lock.json" } });
  });

  afterAll(async () => {
    await import("node:fs/promises").then(({ rm }) => rm(path.dirname(demo), { recursive: true, force: true }));
  });

  beforeEach(async () => {
    harness = await createHarness("cappy-godot-movie-");
    await configure(
      harness,
      {},
      {
        project: { id: "godot-demo", name: "Cappy Godot Demo" },
        obs: undefined,
        tools: {},
        game: { command: godot, args: ["--path", demo, "--position", "-10000,-10000"] },
        presets: {
          movie: {
            recorder: { kind: "movie", fps: 30, lossless: true, launchArgs: ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"] },
            // The demo makes no sound.
            check: { sound: false },
            derivatives: [{ kind: "still", role: "settled", options: { at: { event: "SETTLED" } } }],
          },
        },
        timeouts: { connectMs: 60_000, readyMs: 30_000, processMs: 120_000 },
      },
    );
  });

  afterEach(async () => {
    await disposeHarness(harness);
  });

  it("renders the demo scenario frame-exactly, with identical frames every time", async () => {
    const first = await runCli(harness, ["run", "orb_launch", "-pa", "power=4", "-p", "movie"]);
    expect(first.code, JSON.stringify(first.result["error"])).toBe(0);
    const second = await runCli(harness, ["run", "orb_launch", "-pa", "power=4", "-p", "movie"]);
    expect(second.code, JSON.stringify(second.result["error"])).toBe(0);
    const manifestOf = async (data: Record<string, any>) =>
      JSON.parse(await readFile(path.join(harness.project, ".cappy", data["manifest"]), "utf8")) as Record<string, any>;
    const [a, b] = await Promise.all([manifestOf(first.result["data"]), manifestOf(second.result["data"])]);
    expect(a["build"]["capabilities"]).toContain("frame_exact");
    expect(a["movie"]).toMatchObject({ fps: 30, width: 960, height: 540 });
    expect(b["movie"]["frameCount"]).toBe(a["movie"]["frameCount"]);
    expect(b["movie"]["frameHashes"]["frames"]).toEqual(a["movie"]["frameHashes"]["frames"]);
    type MasterArtifact = { role: string; sha256: string };
    const firstMaster: MasterArtifact | undefined = (a["artifacts"] as MasterArtifact[]).find(
      (artifact: MasterArtifact): boolean => artifact.role === "master",
    );
    const secondMaster: MasterArtifact | undefined = (b["artifacts"] as MasterArtifact[]).find(
      (artifact: MasterArtifact): boolean => artifact.role === "master",
    );
    expect(firstMaster?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(secondMaster?.sha256).toBe(firstMaster?.sha256);
    // The demo times events by its 60 Hz tick, two per frame, so every event lands on its frame exactly.
    const events = (a["timing"]["timeline"] as { source: string; type: string; t: number; frame?: number }[]).filter(
      (event) => event.source === "adapter",
    );
    expect(events[0]).toMatchObject({ type: "LAUNCH", t: 0, frame: 0 });
    for (const event of events) {
      expect(Math.abs(event.t - (event.frame ?? 0) * (1000 / 30))).toBeLessThan(1000 / 30);
    }
    expect(a["result"]["warnings"]).toEqual([]);
    expect(a["videoCheck"]).toMatchObject({
      black: { verdict: "passed", blackMs: 0 },
      frozen: { verdict: "passed", maxMs: 5_000 },
      sound: { verdict: "off", tracks: 1 },
    });
  });

  it("fails a movie with frames that Godot did not draw, which Movie Maker fills with the last picture", async () => {
    // Stops the drawing for ten frames of the flight, as macOS does with a hidden window. Godot draws even then
    // while a game uploads new data, which the demo's redraw does in every frame, so this copy doesn't redraw.
    const hidden: string = path.join(harness.project, "hidden-demo");
    await cp(demo, hidden, { recursive: true });
    const gameFile: string = path.join(hidden, "main.gd");
    const game: string = await readFile(gameFile, "utf8");
    const still: string = game.replace("\tqueue_redraw()\n", "");
    expect(still).not.toBe(game);
    await writeFile(gameFile, still);
    await writeFile(
      path.join(hidden, "hide.gd"),
      [
        "extends Node",
        "var _frames: int = 0",
        "func _process(_delta: float) -> void:",
        "\tvar game: Node = get_tree().current_scene",
        '\tvar orb: RefCounted = game.get("_orb") if game != null else null',
        '\tif orb != null and not orb.get_meta("waiting", true):',
        "\t\t_frames += 1",
        "\tRenderingServer.render_loop_enabled = _frames < 5 or _frames >= 15",
        "",
      ].join("\n"),
    );
    const projectFile: string = path.join(hidden, "project.godot");
    const settings: string = await readFile(projectFile, "utf8");
    await writeFile(projectFile, settings.replace("[autoload]\n", '[autoload]\n\nHide="*res://hide.gd"\n'));
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config: Record<string, any> = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    config["game"]["args"][1] = hidden;
    await writeFile(configPath, JSON.stringify(config));

    const { code, result } = await runCli(harness, ["run", "orb_launch", "-pa", "power=4", "-p", "movie"]);
    expect(code).toBe(1);
    expect(result["error"]).toMatchObject({
      code: "ADAPTER_OPERATION_FAILED",
      message: expect.stringMatching(/Godot skipped drawing 10 of the operation's \d+ frames/),
      details: { adapterCode: "MOVIE_FRAMES_NOT_DRAWN" },
    });
  });

  it("fails the demo's movie, which has a silent track, when the preset has no check key", async () => {
    const configPath: string = path.join(harness.project, "cappy.config.json");
    const config: Record<string, any> = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;
    delete config["presets"]["movie"]["check"];
    await writeFile(configPath, JSON.stringify(config));
    const { code, result } = await runCli(harness, ["run", "orb_launch", "-pa", "power=4", "-p", "movie"]);
    expect(code).toBe(1);
    expect(result["error"]).toMatchObject({
      code: "VIDEO_SILENT",
      message: "the finished video has no sound: its loudest sample is -91 dBFS",
      details: { failed: ["VIDEO_SILENT"] },
    });
  });
});
