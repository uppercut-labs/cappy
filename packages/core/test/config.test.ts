import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CappyConfig,
  type ConfigIssue,
  gameArguments,
  livenessTimeout,
  loadConfig,
  parseConfig,
  recorderOf,
  selectBuild,
} from "@uppercut-labs/cappy-internal-core";

const minimal = {
  schemaVersion: 1,
  project: { id: "demo", name: "Demo Game" },
  game: { command: "demo-game" },
  adapter: { port: 47100 },
};

function issuesOf(raw: unknown): ConfigIssue[] {
  const result = parseConfig(raw);
  if (result.kind === "succeeded") {
    throw new Error("expected configuration to be invalid");
  }
  expect(result.error.code).toBe("CONFIG_INVALID");
  expect(result.error.operation).toBe("config.load");
  return result.error.details?.["issues"] as ConfigIssue[];
}

describe("parseConfig", () => {
  it("accepts a minimal configuration and applies defaults", () => {
    const result = parseConfig(minimal);
    expect(result.kind).toBe("succeeded");
    if (result.kind === "failed") return;
    expect(result.value.adapter.host).toBe("127.0.0.1");
    expect(result.value.game.args).toEqual([]);
    expect(result.value.presets).toEqual({});
    expect(result.value.timeouts).toEqual({ connectMs: 30_000, readyMs: 60_000, obsMs: 10_000, processMs: 300_000 });
  });

  it("accepts a full configuration with OBS, tools, and presets", () => {
    const result = parseConfig({
      ...minimal,
      game: { command: "demo-game", args: ["--path", "fixtures/demo"], cwd: "." },
      workspace: { root: "/captures/demo" },
      obs: { url: "ws://127.0.0.1:4455", passwordEnv: "CAPPY_OBS_PASSWORD", scene: "Capture" },
      tools: { ffmpeg: "/opt/ffmpeg/bin/ffmpeg" },
      presets: {
        trailer: {
          scene: "Capture",
          derivatives: [
            { kind: "mp4", role: "delivery" },
            { kind: "thumbnail", role: "thumb", required: false },
          ],
        },
      },
      defaultPreset: "trailer",
    });
    expect(result.kind).toBe("succeeded");
    if (result.kind === "failed") return;
    expect(result.value.obs?.switchScene).toBe(false);
    expect(result.value.presets["trailer"]?.derivatives[0]?.required).toBe(true);
  });

  it("reports every invalid field with a structured path", () => {
    const issues = issuesOf({
      schemaVersion: 2,
      project: { id: "Not Valid", name: "" },
      game: {},
      adapter: { port: 70000 },
    });
    const paths = issues.map((issue) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(["schemaVersion", "project.id", "project.name", "game.command", "adapter.port"]));
    for (const issue of issues) {
      expect(issue.message).toEqual(expect.any(String));
    }
  });

  it("rejects unknown keys so typos are not silently ignored", () => {
    const paths = issuesOf({ ...minimal, adaptor: { port: 1 } }).map((issue) => issue.path);
    expect(paths).toContain("(root)");
  });

  it("rejects a non-loopback adapter listener", () => {
    const issues = issuesOf({ ...minimal, adapter: { host: "0.0.0.0", port: 47100 } });
    expect(issues).toEqual([expect.objectContaining({ path: "adapter.host", message: expect.stringContaining("loopback") })]);
  });

  it("refuses to store an OBS password in configuration", () => {
    const issues = issuesOf({ ...minimal, obs: { password: "hunter2" } });
    expect(issues).toEqual([expect.objectContaining({ path: "obs.password", message: expect.stringContaining("passwordEnv") })]);
    expect(JSON.stringify(issues)).not.toContain("hunter2");
  });

  it("rejects a default preset that is not defined", () => {
    const issues = issuesOf({ ...minimal, defaultPreset: "missing" });
    expect(issues).toEqual([expect.objectContaining({ path: "defaultPreset" })]);
  });

  it("rejects duplicate derivative roles within a preset", () => {
    const issues = issuesOf({
      ...minimal,
      presets: {
        trailer: {
          derivatives: [
            { kind: "mp4", role: "out" },
            { kind: "clip", role: "out" },
          ],
        },
      },
    });
    expect(issues).toEqual([expect.objectContaining({ path: "presets.trailer.derivatives[1].role" })]);
  });
});

function valid(raw: unknown): CappyConfig {
  const result = parseConfig(raw);
  if (result.kind === "failed") {
    throw new Error(JSON.stringify(result.error.details));
  }
  return result.value;
}

describe("recorders", () => {
  it("records with OBS unless a preset names the movie recorder, which gets defaults", () => {
    const config = valid({
      ...minimal,
      presets: { live: {}, movie: { recorder: { kind: "movie", fps: 30, launchArgs: ["--write-movie", "{movieFile}"] } } },
    });
    expect(recorderOf(config.presets["live"] ?? {})).toEqual({ kind: "obs" });
    expect(config.presets["live"]).not.toHaveProperty("recorder");
    expect(recorderOf(config.presets["movie"] ?? {})).toEqual({
      kind: "movie",
      fps: 30,
      crf: 16,
      preset: "medium",
      audio: true,
      lossless: false,
      launchArgs: ["--write-movie", "{movieFile}"],
    });
  });

  it("reads the OBS recorder's window, picture, and managed options", () => {
    const config = valid({
      ...minimal,
      obs: { portable: true },
      presets: {
        plain: { recorder: { kind: "obs" } },
        window: { recorder: { kind: "obs", window: { executable: "demo.exe" }, blackAfterMs: 2_000 } },
        managed: { recorder: { kind: "obs", window: { title: "Demo", class: "Engine", waitMs: 500 }, managed: true, audio: "none" } },
      },
    });
    expect(config.obs).toMatchObject({ portable: true });
    // Nothing is filled in here, so an existing preset keeps its fingerprint.
    expect(config.presets["plain"]?.recorder).toEqual({ kind: "obs" });
    expect(config.presets["window"]?.recorder).toEqual({
      kind: "obs",
      window: { executable: "demo.exe", waitMs: 10_000 },
      blackAfterMs: 2_000,
    });
    expect(config.presets["managed"]?.recorder).toEqual({
      kind: "obs",
      window: { title: "Demo", class: "Engine", waitMs: 500 },
      managed: true,
      audio: "none",
    });
    expect(valid({ ...minimal, obs: {} }).obs?.portable).toBe(false);
  });

  it("rejects OBS recorder options that cannot work", () => {
    const paths: string[] = issuesOf({
      ...minimal,
      presets: {
        nameless: { recorder: { kind: "obs", window: { waitMs: 500 } } },
        sourceless: { recorder: { kind: "obs", managed: true } },
        unmanaged: { recorder: { kind: "obs", window: { title: "Demo" }, audio: "game" } },
        instant: { recorder: { kind: "obs", blackAfterMs: 0 } },
        movie: { recorder: { kind: "movie", fps: 30, window: { title: "Demo" } } },
      },
    }).map((issue: ConfigIssue) => issue.path);
    expect(paths).toEqual([
      "presets.nameless.recorder.window",
      "presets.sourceless.recorder.window",
      "presets.unmanaged.recorder.audio",
      "presets.instant.recorder.blackAfterMs",
      "presets.movie.recorder",
    ]);
  });

  it("gives the window recorder its defaults and refuses what it cannot use", () => {
    const config = valid({ ...minimal, presets: { window: { recorder: { kind: "window", application: "PPSSPP" } } } });
    expect(recorderOf(config.presets["window"] ?? {})).toEqual({
      kind: "window",
      application: "PPSSPP",
      waitMs: 10_000,
      fps: 60,
      audio: true,
    });
    const issues = issuesOf({
      ...minimal,
      presets: {
        nameless: { recorder: { kind: "window" } },
        blank: { recorder: { kind: "window", application: " ", fps: 0, waitMs: -1 } },
        scene: { scene: "Capture", recorder: { kind: "window", application: "PPSSPP" } },
      },
    });
    expect(issues.map((issue) => issue.path)).toEqual([
      "presets.nameless.recorder.application",
      "presets.blank.recorder.application",
      "presets.blank.recorder.waitMs",
      "presets.blank.recorder.fps",
      "presets.scene.scene",
    ]);
  });

  it("validates the movie recorder", () => {
    const paths: string[] = issuesOf({
      ...minimal,
      presets: {
        fast: { recorder: { kind: "movie", fps: 0 } },
        slow: { recorder: { kind: "movie", fps: 30, preset: "glacial", crf: 60 } },
        scene: { scene: "Capture", recorder: { kind: "movie", fps: 30 } },
        other: { recorder: { kind: "vhs" } },
      },
    }).map((issue: ConfigIssue) => issue.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "presets.fast.recorder.fps",
        "presets.slow.recorder.preset",
        "presets.slow.recorder.crf",
        "presets.scene.scene",
        "presets.other.recorder.kind",
      ]),
    );
  });

  it("defaults the liveness timeout by recorder, unless configured", () => {
    expect([livenessTimeout(valid(minimal)), livenessTimeout(valid(minimal), "movie")]).toEqual([6_000, 300_000]);
    const configured = valid({ ...minimal, timeouts: { livenessMs: 20_000 } });
    expect([livenessTimeout(configured), livenessTimeout(configured, "movie")]).toEqual([20_000, 20_000]);
    expect(issuesOf({ ...minimal, timeouts: { livenessMs: 500 } })).toEqual([expect.objectContaining({ path: "timeouts.livenessMs" })]);
  });
});

describe("game launch arguments", () => {
  const movie = {
    movieFile: "/tmp/cap/.movie/frame.png",
    movieDir: "/tmp/cap/.movie",
    fps: 30,
    launchArgs: ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"],
  };

  it("puts the movie recorder's arguments before the game's first --, with tokens substituted", () => {
    const game = valid({ ...minimal, game: { command: "engine", args: ["--path", ".", "--", "--level={fps}fps"] } }).game;
    expect(gameArguments(game, movie)).toEqual({
      kind: "succeeded",
      value: ["--path", ".", "--write-movie", "/tmp/cap/.movie/frame.png", "--fixed-fps", "30", "--", "--level=30fps"],
    });
    const plain = valid({ ...minimal, game: { command: "engine", args: ["--path", "."] } }).game;
    expect(gameArguments(plain, movie)).toMatchObject({
      value: ["--path", ".", "--write-movie", "/tmp/cap/.movie/frame.png", "--fixed-fps", "30"],
    });
    expect(gameArguments(plain)).toEqual({ kind: "succeeded", value: ["--path", "."] });
  });

  it("accepts tokens in the game's own arguments", () => {
    const game = valid({ ...minimal, game: { command: "engine", args: ["--frames={movieDir}"] } }).game;
    expect(gameArguments(game, { ...movie, launchArgs: [] })).toMatchObject({ kind: "succeeded", value: ["--frames=/tmp/cap/.movie"] });
  });

  it("refuses a movie launch that never says where to write, and tokens outside one", () => {
    const game = valid(minimal).game;
    expect(gameArguments(game, { ...movie, launchArgs: ["--fixed-fps", "{fps}"] })).toMatchObject({
      kind: "failed",
      error: { code: "CONFIG_INVALID" },
    });
    const tokens = valid({ ...minimal, game: { command: "engine", args: ["--write-movie", "{movieFile}"] } }).game;
    expect(gameArguments(tokens)).toMatchObject({
      kind: "failed",
      error: { code: "CONFIG_INVALID", details: { argument: "{movieFile}" } },
    });
  });
});

describe("game environment", () => {
  it("merges a build's env over game.env", () => {
    const config = valid({
      ...minimal,
      game: { command: "demo-game", env: { LEVEL: "1", LOOK: "ps1" } },
      builds: { n64: { env: { LOOK: "n64" } }, plain: { game: { args: ["--plain"] } } },
    });
    expect(selectBuild(config, "n64")).toMatchObject({
      kind: "succeeded",
      value: { game: { command: "demo-game", env: { LEVEL: "1", LOOK: "n64" } } },
    });
    expect(selectBuild(config, "plain")).toMatchObject({
      kind: "succeeded",
      value: { game: { args: ["--plain"], env: { LEVEL: "1", LOOK: "ps1" } } },
    });
  });

  it("refuses to configure the variables Cappy sets for every launch", () => {
    const paths: string[] = issuesOf({
      ...minimal,
      game: { command: "demo-game", env: { CAPPY_ENDPOINT: "ws://example.com:1" } },
      builds: { a: { env: { CAPPY_FRAME_RATE: "60" } }, b: { env: { "BAD NAME": "x" } } },
    }).map((issue: ConfigIssue) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(["game.env.CAPPY_ENDPOINT", "builds.a.env.CAPPY_FRAME_RATE", "builds.b.env.BAD NAME"]));
  });
});

describe("loadConfig", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "cappy-config-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("loads cappy.config.json from the project directory", async () => {
    await writeFile(path.join(dir, "cappy.config.json"), JSON.stringify(minimal));
    const result = await loadConfig({ projectDir: dir });
    expect(result.kind).toBe("succeeded");
    if (result.kind === "failed") return;
    expect(result.value.projectDir).toBe(path.resolve(dir));
    expect(result.value.configPath).toBe(path.join(path.resolve(dir), "cappy.config.json"));
    expect(result.value.config.project.id).toBe("demo");
  });

  it("fails with CONFIG_NOT_FOUND when the file is missing", async () => {
    const result = await loadConfig({ projectDir: dir });
    expect(result.kind).toBe("failed");
    if (result.kind === "succeeded") return;
    expect(result.error).toMatchObject({ code: "CONFIG_NOT_FOUND", operation: "config.load", retryable: false });
  });

  it("fails with CONFIG_PARSE_ERROR for malformed JSON", async () => {
    await writeFile(path.join(dir, "cappy.config.json"), "{ not json");
    const result = await loadConfig({ projectDir: dir });
    expect(result.kind).toBe("failed");
    if (result.kind === "succeeded") return;
    expect(result.error.code).toBe("CONFIG_PARSE_ERROR");
  });

  it("fails with CONFIG_INVALID for schema-invalid content", async () => {
    await writeFile(path.join(dir, "custom.json"), JSON.stringify({ ...minimal, adapter: {} }));
    const result = await loadConfig({ projectDir: dir, configPath: "custom.json" });
    expect(result.kind).toBe("failed");
    if (result.kind === "succeeded") return;
    expect(result.error.code).toBe("CONFIG_INVALID");
    expect(result.error.details?.["issues"]).toEqual([expect.objectContaining({ path: "adapter.port" })]);
  });
});

describe("cappy.config.example.json", () => {
  it("is a valid configuration whose derivative options are accepted", async () => {
    const { readFile } = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../cappy.config.example.json");
    const parsed = parseConfig(JSON.parse(await readFile(file, "utf8")), file);
    expect(parsed.kind).toBe("succeeded");
    if (parsed.kind === "failed") return;
    expect(parsed.value.obs?.passwordEnv).toBe("CAPPY_OBS_PASSWORD");
    expect(Object.keys(parsed.value.presets)).toEqual(["trailer", "master-only", "background"]);
    expect(parsed.value.presets["background"]?.recorder).toMatchObject({ kind: "movie", fps: 30 });
  });
});

describe("names every object has", () => {
  // Every JavaScript object has these properties, so a lookup alone finds them.
  it("does not take one for a defined preset or build", () => {
    const name: string = "constructor";
    expect(parseConfig({ ...minimal, defaultPreset: name })).toMatchObject({
      kind: "failed",
      error: { code: "CONFIG_INVALID", details: { issues: [{ path: "defaultPreset", message: `preset "${name}" is not defined` }] } },
    });
    const config = parseConfig(minimal);
    if (config.kind === "failed") throw new Error(config.error.message);
    expect(selectBuild(config.value, name)).toMatchObject({ kind: "failed", error: { code: "BUILD_NOT_FOUND" } });
  });

  it("still finds a preset or build that has such a name", () => {
    const config = parseConfig({
      ...minimal,
      presets: { constructor: {} },
      defaultPreset: "constructor",
      builds: { constructor: { game: { command: "other" } } },
    });
    if (config.kind === "failed") throw new Error(JSON.stringify(config.error.details));
    expect(selectBuild(config.value, "constructor")).toMatchObject({ kind: "succeeded", value: { game: { command: "other" } } });
  });
});

describe("preset check", () => {
  const checkOf = (check: unknown) => {
    const result = parseConfig({ ...minimal, presets: { a: check === undefined ? {} : { check } } });
    return result.kind === "succeeded" ? result.value.presets["a"]?.check : result.error.code;
  };

  it("stays absent when a preset has none, so older configurations keep their preset", () => {
    expect(checkOf(undefined)).toBeUndefined();
    expect(parseConfig({ ...minimal, presets: { a: {} } })).toMatchObject({
      kind: "succeeded",
      value: { presets: { a: { derivatives: [] } } },
    });
  });

  it("turns every check on unless it is false, with a 5 s frozen limit", () => {
    expect(checkOf({})).toEqual({ black: true, frozen: { maxMs: 5_000 }, sound: true });
    expect(checkOf({ frozen: {} })).toEqual({ black: true, frozen: { maxMs: 5_000 }, sound: true });
    expect(checkOf({ black: false, frozen: false, sound: false })).toEqual({ black: false, frozen: false, sound: false });
    expect(checkOf({ frozen: { maxMs: 12_000 } })).toMatchObject({ frozen: { maxMs: 12_000 } });
  });

  it.each([{ frozen: true }, { frozen: { maxMs: 0 } }, { frozen: { maxMs: 1.5 } }, { black: "no" }, { silent: false }, false])(
    "rejects %j",
    (check) => {
      expect(checkOf(check)).toBe("CONFIG_INVALID");
    },
  );
});
