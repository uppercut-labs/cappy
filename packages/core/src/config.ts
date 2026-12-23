import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { capabilityNameSchema } from "./capabilities.js";
import { errorCode } from "./error-code.js";
import { type CappyError, cappyError } from "./errors.js";
import { type Result, err, ok } from "./result.js";

export const CONFIG_FILENAME = "cappy.config.json" as const;
export const CONFIG_SCHEMA_VERSION = 1 as const;
export const DEFAULT_WORKSPACE_DIR = ".cappy" as const;

const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "::1", "localhost"];

const idSchema: z.ZodString = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "use 1-64 lowercase letters, digits, '-' or '_'");

const nonEmpty: z.ZodString = z.string().trim().min(1);

/**
 * Environment variables Cappy sets for every launched game. Configuration may
 * not override them: they carry the endpoint, the per-launch token, and the
 * movie recorder's frame rate.
 */
export const RESERVED_GAME_ENV = ["CAPPY_ENDPOINT", "CAPPY_SESSION_TOKEN", "CAPPY_FRAME_RATE"] as const;

function isReservedGameEnv(name: string): boolean {
  return RESERVED_GAME_ENV.some((reserved: string): boolean => reserved === name.toUpperCase());
}

const envSchema = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "use an environment variable name"), z.string())
  .superRefine((env: Record<string, string>, ctx: z.RefinementCtx<Record<string, string>>): void => {
    for (const name of Object.keys(env)) {
      if (isReservedGameEnv(name)) {
        ctx.addIssue({ code: "custom", path: [name], message: `${name} is set by Cappy for every launch and cannot be configured` });
      }
    }
  });

const gameSchema = z.strictObject({
  command: nonEmpty,
  args: z.array(z.string()).default([]),
  cwd: nonEmpty.optional(),
  /** Extra environment for the game, over the environment Cappy runs in. */
  env: envSchema.optional(),
});

/** A named build overrides these fields of the base `game` (SPEC 6, ADR-019). */
const gameOverrideSchema = z.strictObject({
  command: nonEmpty.optional(),
  args: z.array(z.string()).optional(),
  cwd: nonEmpty.optional(),
});

/** The build name that always means the base `game`. */
export const BASE_BUILD = "base" as const;

const adapterSchema = z.strictObject({
  host: z
    .string()
    .refine((host: string): boolean => LOOPBACK_HOSTS.includes(host), {
      message: `the adapter listener must bind to loopback (${LOOPBACK_HOSTS.join(", ")})`,
    })
    .default("127.0.0.1"),
  /** Port for the adapter listener; 0 picks a free port for each launch. */
  port: z.int().min(0).max(65535),
  /** The adapter name the launched game must report; a launch that reaches another adapter fails. */
  expectedAdapter: nonEmpty.optional(),
  requiredCapabilities: z.array(capabilityNameSchema).default([]),
});

const workspaceSchema = z.strictObject({
  /** Overrides the default project-local `.cappy/` managed root. */
  root: nonEmpty.optional(),
});

const obsSchema = z.strictObject({
  url: z
    .string()
    .regex(/^wss?:\/\//, "use a ws:// or wss:// URL")
    .default("ws://127.0.0.1:4455"),
  /** Name of the environment variable that holds the OBS WebSocket password. */
  passwordEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "use an environment variable name")
    .optional(),
  password: z.never({ error: "do not store the OBS password in config; set obs.passwordEnv to an environment variable name" }).optional(),
  scene: nonEmpty.optional(),
  /** Switch OBS to `scene` before recording. Off unless explicitly enabled. */
  switchScene: z.boolean().default(false),
  /**
   * Record with Cappy's own portable OBS (Windows only, installed with
   * `cappy obs install`) instead of the OBS at `url`; `url` and `passwordEnv`
   * are then not used.
   */
  portable: z.boolean().default(false),
});

const toolsSchema = z.strictObject({
  ffmpeg: nonEmpty.optional(),
  ffprobe: nonEmpty.optional(),
});

export const DERIVATIVE_KINDS = ["mp4", "clip", "thumbnail", "still"] as const;

/** x264 speed presets, for the movie recorder's master and the H.264 derivatives. */
export const X264_PRESETS = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"] as const;

/**
 * The window an OBS preset records (SPEC 12.2), named by any of its title,
 * executable, and class. All the given fields must match.
 */
const windowFieldsSchema = z.strictObject({
  /** Text the window title contains, in any letter case. */
  title: nonEmpty.optional(),
  /** The program's file name, such as `game.exe`, in any letter case. */
  executable: nonEmpty.optional(),
  /** The window class, in any letter case. */
  class: nonEmpty.optional(),
  /** How long after recording starts the window may take to appear. */
  waitMs: z.int().positive().default(10_000),
});
type WindowFields = z.output<typeof windowFieldsSchema>;

function namesWindow(window: WindowFields): boolean {
  return window.title !== undefined || window.executable !== undefined || window.class !== undefined;
}

const windowSchema = windowFieldsSchema.refine(namesWindow, { message: "name the window by title, executable, or class" });

/** The scene a managed preset records in when neither it nor `obs` names one. */
export const DEFAULT_MANAGED_SCENE = "Cappy" as const;
/** How long a named window's picture may stay black before the capture fails. */
export const DEFAULT_BLACK_AFTER_MS: 5000 = 5_000;

/** The OBS recorder's options. Defaults that depend on `window` and `managed` are applied where they are read. */
const obsRecorderFieldsSchema = z.strictObject({
  kind: z.literal("obs"),
  window: windowSchema.optional(),
  /** Fail once the live picture has stayed black this long. Defaults to 5 s with `window`; otherwise nothing is sampled. */
  blackAfterMs: z.int().positive().optional(),
  /** Let Cappy create the scene and the inputs it records. */
  managed: z.boolean().optional(),
  /** Managed only: record the game's own sound (the default), or none. */
  audio: z.enum(["game", "none"]).optional(),
});
type ObsRecorderFields = z.output<typeof obsRecorderFieldsSchema>;

function refineObsRecorder(recorder: ObsRecorderFields, ctx: z.RefinementCtx<ObsRecorderFields>): void {
  if (recorder.managed === true && recorder.window === undefined) {
    ctx.addIssue({ code: "custom", path: ["window"], message: "a managed recorder needs the window to record" });
  }
  if (recorder.audio !== undefined && recorder.managed !== true) {
    ctx.addIssue({ code: "custom", path: ["audio"], message: "audio is a setting of a managed recorder; set managed to true" });
  }
}

const obsRecorderSchema = obsRecorderFieldsSchema.superRefine(refineObsRecorder);

const movieRecorderSchema = z.strictObject({
  kind: z.literal("movie"),
  /** Frames per second the game renders and the master plays at. */
  fps: z.int().min(1).max(240),
  /** x264 quality of the master; lower is better. */
  crf: z.int().min(0).max(51).default(16),
  preset: z.enum(X264_PRESETS).default("medium"),
  /** Mux the game's trimmed audio (`frame.wav`) into the master when it wrote some. */
  audio: z.boolean().default(true),
  /** Also keep the trimmed frames losslessly, as `sequence.mkv` (FFV1). */
  lossless: z.boolean().default(false),
  /**
   * Arguments added to the game launch, before its first `--` (or at the
   * end), with movie tokens substituted. They tell the game to render
   * offline into `{movieFile}` at `{fps}`.
   */
  launchArgs: z.array(z.string()).default([]),
});

const windowRecorderSchema = z.strictObject({
  kind: z.literal("window"),
  /** The application's name or bundle identifier, whole and in any case. */
  application: nonEmpty,
  /** Text the window's title contains, when the application has several windows. */
  title: nonEmpty.optional(),
  /** How long to wait for the window once the game is ready. */
  waitMs: z.int().min(0).max(3_600_000).default(10_000),
  /** Frames per second of the master. */
  fps: z.int().min(1).max(240).default(60),
  /** Record the application's own sound. */
  audio: z.boolean().default(true),
});

/**
 * How a preset records its master (SPEC 12, 12.1). `obs` (the default) records
 * in real time through OBS. `movie` has the game render every frame offline at
 * a fixed frame rate; Cappy trims the frames to the operation and encodes the
 * master, so the timeline is exact. `window` records one application window in
 * real time on Apple silicon macOS, without OBS (SPEC 12.5).
 */
export const recorderSchema = z.discriminatedUnion("kind", [obsRecorderSchema, movieRecorderSchema, windowRecorderSchema]);
export type ObsRecorderConfig = z.output<typeof obsRecorderSchema>;
export type MovieRecorderConfig = z.output<typeof movieRecorderSchema>;
export type WindowRecorderConfig = z.output<typeof windowRecorderSchema>;
export type RecorderConfig = ObsRecorderConfig | MovieRecorderConfig | WindowRecorderConfig;
export type WindowTarget = z.output<typeof windowSchema>;

const derivativeSchema = z.strictObject({
  kind: z.enum(DERIVATIVE_KINDS),
  /** Role recorded in the manifest, unique within a preset. */
  role: idSchema,
  required: z.boolean().default(true),
  /** Kind-specific options interpreted by the media pipeline. */
  options: z.record(z.string(), z.unknown()).default({}),
});
export type DerivativeSpec = z.output<typeof derivativeSchema>;

/** How long the picture may stand still unless a preset says otherwise. */
export const DEFAULT_FROZEN_MAX_MS: 5000 = 5_000;

/**
 * The finished-video check of a preset (SPEC 30). Every check that is not
 * `false` fails the capture.
 */
const videoCheckRulesSchema = z.strictObject({
  black: z.boolean().default(true),
  frozen: z
    .union([z.literal(false), z.strictObject({ maxMs: z.int().positive().default(DEFAULT_FROZEN_MAX_MS) })])
    .default({ maxMs: DEFAULT_FROZEN_MAX_MS }),
  sound: z.boolean().default(true),
});

const presetFieldsSchema = z.strictObject({
  scene: nonEmpty.optional(),
  derivatives: z.array(derivativeSchema).default([]),
  requiredCapabilities: z.array(capabilityNameSchema).default([]),
  /** Game-side presentation parameters, passed only when the adapter supports them. */
  presentation: z.record(z.string(), z.unknown()).default({}),
  /** How the master is recorded; OBS when absent. */
  recorder: recorderSchema.optional(),
  /** Absent means the same as `{}`. No default is filled in here, because the manifest's preset fingerprint covers what was written. */
  check: videoCheckRulesSchema.optional(),
});
type PresetFields = z.output<typeof presetFieldsSchema>;

/** The settings of a preset that depend on each other. */
function refinePreset(preset: PresetFields, ctx: z.RefinementCtx<PresetFields>): void {
  const timeScale: unknown = preset.presentation["timeScale"];
  const camera: unknown = preset.presentation["camera"];
  if (timeScale !== undefined && (typeof timeScale !== "number" || !Number.isFinite(timeScale) || timeScale < 0.1 || timeScale > 4)) {
    ctx.addIssue({ code: "custom", path: ["presentation", "timeScale"], message: "use a number from 0.1 to 4 (0.5 is half speed)" });
  }
  if (camera !== undefined && (typeof camera !== "string" || camera.trim() === "")) {
    ctx.addIssue({ code: "custom", path: ["presentation", "camera"], message: "use an adapter-defined camera name" });
  }
  if ((preset.recorder?.kind === "movie" || preset.recorder?.kind === "window") && preset.scene !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["scene"],
      message: `scene is an OBS setting; a preset with the ${preset.recorder.kind} recorder does not use OBS`,
    });
  }
  const seen: Set<string> = new Set<string>();
  preset.derivatives.forEach((derivative: DerivativeSpec, index: number): void => {
    if (seen.has(derivative.role)) {
      ctx.addIssue({ code: "custom", path: ["derivatives", index, "role"], message: `duplicate role "${derivative.role}"` });
    }
    seen.add(derivative.role);
  });
}

const presetSchema = presetFieldsSchema.superRefine(refinePreset);

const timeoutsSchema = z.strictObject({
  connectMs: z.int().positive().default(30_000),
  readyMs: z.int().positive().default(60_000),
  obsMs: z.int().positive().default(10_000),
  /** Each FFmpeg or ffprobe run, including the movie recorder's master encode. */
  processMs: z.int().positive().default(300_000),
  /**
   * How long the adapter may go without answering a heartbeat before it is
   * dropped. Defaults to 6 s, or 5 minutes with the movie recorder, whose
   * frames can take far longer than real time to render.
   */
  livenessMs: z.int().min(1_000).optional(),
});

/** Default liveness timeouts (SPEC 9.3): real-time recording, and the offline movie recorder. */
export const DEFAULT_LIVENESS_MS: 6000 = 6_000;
export const DEFAULT_MOVIE_LIVENESS_MS: 300000 = 300_000;

const configFieldsSchema = z.strictObject({
  schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
  project: z.strictObject({ id: idSchema, name: nonEmpty }),
  game: gameSchema,
  adapter: adapterSchema,
  workspace: workspaceSchema.default({}),
  obs: obsSchema.optional(),
  tools: toolsSchema.default({}),
  presets: z.record(idSchema, presetSchema).default({}),
  /**
   * Named game launch overrides, selected with `--build <name>`. Each `game`
   * field replaces the base's; `env` is merged over `game.env`.
   */
  builds: z.record(idSchema, z.strictObject({ game: gameOverrideSchema.default({}), env: envSchema.optional() })).default({}),
  defaultPreset: idSchema.optional(),
  timeouts: timeoutsSchema.prefault({}),
});
type ConfigFields = z.output<typeof configFieldsSchema>;

/** The names a configuration uses must be defined, and none may be reserved. */
function refineConfig(config: ConfigFields, ctx: z.RefinementCtx<ConfigFields>): void {
  if (config.defaultPreset !== undefined && !Object.hasOwn(config.presets, config.defaultPreset)) {
    ctx.addIssue({ code: "custom", path: ["defaultPreset"], message: `preset "${config.defaultPreset}" is not defined` });
  }
  if (Object.hasOwn(config.builds, BASE_BUILD)) {
    ctx.addIssue({
      code: "custom",
      path: ["builds", BASE_BUILD],
      message: `"${BASE_BUILD}" is reserved for the base game and cannot name a build`,
    });
  }
}

export const configSchema = configFieldsSchema.superRefine(refineConfig);

export type CappyConfig = z.output<typeof configSchema>;
export type CappyConfigInput = z.input<typeof configSchema>;
export type CapturePreset = CappyConfig["presets"][string];
type BuildOverride = CappyConfig["builds"][string];

export type ConfigIssue = {
  /** Dotted path to the offending field, such as `adapter.port`. */
  readonly path: string;
  readonly message: string;
};

export type LoadedConfig = {
  readonly config: CappyConfig;
  readonly configPath: string;
  readonly projectDir: string;
};

type LoadConfigOptions = {
  readonly projectDir: string;
  readonly configPath?: string;
};

function formatPath(segments: readonly PropertyKey[]): string {
  if (segments.length === 0) {
    return "(root)";
  }
  return segments
    .map((segment: PropertyKey, index: number): string =>
      typeof segment === "number" ? `[${segment}]` : `${index === 0 ? "" : "."}${String(segment)}`,
    )
    .join("");
}

/**
 * The configuration to launch a named build with: the base `game`, with each
 * field the build gives replacing the base's. No name, or `base`, is the base
 * game unchanged.
 */
export function selectBuild(config: CappyConfig, name: string | undefined): Result<CappyConfig> {
  if (name === undefined || name === BASE_BUILD) {
    return ok(config);
  }
  // Only names the configuration gives: every object also has a "constructor".
  const build: BuildOverride | undefined = Object.hasOwn(config.builds, name) ? config.builds[name] : undefined;
  if (build === undefined) {
    return err(
      cappyError("BUILD_NOT_FOUND", `build "${name}" is not defined in builds`, "config.build", {
        details: { build: name, available: [BASE_BUILD, ...Object.keys(config.builds)] },
        retryable: false,
      }),
    );
  }
  const env: Record<string, string> | undefined = build.env === undefined ? config.game.env : { ...config.game.env, ...build.env };
  return ok({
    ...config,
    game: {
      ...config.game,
      command: build.game.command ?? config.game.command,
      args: build.game.args ?? config.game.args,
      ...(build.game.cwd === undefined ? {} : { cwd: build.game.cwd }),
      ...(env === undefined ? {} : { env }),
    },
  });
}

/** The recorder a preset uses: OBS unless it names another. */
export function recorderOf(preset: Pick<CapturePreset, "recorder">): RecorderConfig {
  return preset.recorder ?? { kind: "obs" };
}

/** The heartbeat timeout for a launch: `timeouts.livenessMs`, or the recorder's default. */
export function livenessTimeout(config: CappyConfig, recorder: RecorderConfig["kind"] = "obs"): number {
  return config.timeouts.livenessMs ?? (recorder === "movie" ? DEFAULT_MOVIE_LIVENESS_MS : DEFAULT_LIVENESS_MS);
}

/** Template tokens the movie recorder substitutes in game arguments (SPEC 12.1). */
export const MOVIE_TOKENS = ["{movieFile}", "{movieDir}", "{fps}"] as const;

/** Where and how fast a game launched for the movie recorder writes its frames. */
export type MovieLaunch = {
  /** Absolute path of the movie, `<movieDir>/frame.png`; frame n is written as `frame<n as 8 digits>.png`. */
  readonly movieFile: string;
  /** Absolute directory that holds the frames. */
  readonly movieDir: string;
  readonly fps: number;
  /** The recorder's `launchArgs`, before substitution. */
  readonly launchArgs: readonly string[];
};

function usesMovieToken(arg: string): boolean {
  return MOVIE_TOKENS.some((token: string): boolean => arg.includes(token));
}

/**
 * The game's launch arguments (SPEC 12.1). Without a movie launch, an
 * argument that uses a movie token is a configuration error. With one, the
 * recorder's `launchArgs` go before the first `--` of the game's arguments
 * (or at the end), and tokens are substituted in both. One of them must name
 * `{movieFile}` or `{movieDir}`, or nothing would tell the game where to
 * write its frames.
 */
export function gameArguments(game: CappyConfig["game"], movie?: MovieLaunch): Result<string[]> {
  if (movie === undefined) {
    const used: string | undefined = game.args.find(usesMovieToken);
    if (used !== undefined) {
      return err(
        cappyError("CONFIG_INVALID", `game argument "${used}" uses a movie token, which only the movie recorder provides`, "config.game", {
          details: { argument: used, tokens: [...MOVIE_TOKENS], hint: "put the arguments in the movie preset's recorder.launchArgs" },
          retryable: false,
        }),
      );
    }
    return ok([...game.args]);
  }
  const separator: number = game.args.indexOf("--");
  const template: string[] =
    separator === -1
      ? [...game.args, ...movie.launchArgs]
      : [...game.args.slice(0, separator), ...movie.launchArgs, ...game.args.slice(separator)];
  if (!template.some((arg: string): boolean => arg.includes("{movieFile}") || arg.includes("{movieDir}"))) {
    return err(
      cappyError(
        "CONFIG_INVALID",
        "the movie recorder needs the game to write its frames: name {movieFile} or {movieDir} in recorder.launchArgs or game.args",
        "config.game",
        {
          details: { tokens: [...MOVIE_TOKENS] },
          retryable: false,
        },
      ),
    );
  }
  return ok(
    template.map((arg: string): string =>
      arg.replaceAll("{movieFile}", movie.movieFile).replaceAll("{movieDir}", movie.movieDir).replaceAll("{fps}", String(movie.fps)),
    ),
  );
}

/** Validate an already-parsed configuration object. */
export function parseConfig(raw: unknown, source: string = CONFIG_FILENAME): Result<CappyConfig> {
  const parsed: z.ZodSafeParseResult<CappyConfig> = configSchema.safeParse(raw);
  if (parsed.success) {
    return ok(parsed.data);
  }
  const issues: ConfigIssue[] = parsed.error.issues.map((issue: z.core.$ZodIssue): ConfigIssue => ({
    path: formatPath(issue.path),
    message: issue.message,
  }));
  return err(
    cappyError("CONFIG_INVALID", `${source} is invalid: ${issues.length} problem(s) found`, "config.load", {
      details: { source, issues },
      retryable: false,
    }),
  );
}

/**
 * Read and validate `cappy.config.json` from a project directory, or from an
 * explicit file path.
 */
export async function loadConfig(options: LoadConfigOptions): Promise<Result<LoadedConfig>> {
  const projectDir: string = path.resolve(options.projectDir);
  const configPath: string = path.resolve(projectDir, options.configPath ?? CONFIG_FILENAME);

  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (cause) {
    const code: string | undefined = errorCode(cause);
    const error: CappyError =
      code === "ENOENT"
        ? cappyError("CONFIG_NOT_FOUND", `no Cappy configuration at ${configPath}`, "config.load", {
            details: { configPath },
            retryable: false,
          })
        : cappyError("CONFIG_UNREADABLE", `cannot read ${configPath}`, "config.load", {
            details: { configPath, cause: code ?? String(cause) },
          });
    return err(error);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return err(
      cappyError("CONFIG_PARSE_ERROR", `${configPath} is not valid JSON`, "config.load", {
        details: { configPath, cause: cause instanceof Error ? cause.message : String(cause) },
        retryable: false,
      }),
    );
  }

  const parsed: Result<CappyConfig> = parseConfig(raw, configPath);
  if (parsed.kind === "failed") {
    return parsed;
  }
  return ok({ config: parsed.value, configPath, projectDir });
}
