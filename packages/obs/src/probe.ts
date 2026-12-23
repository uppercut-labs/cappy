import {
  type CappyConfig,
  type CappyError,
  type CapturePreset,
  type RecorderConfig,
  type Result,
  cappyError,
  err,
  ok,
  recorderOf,
} from "@uppercut-labs/cappy-internal-core";
import type { z } from "zod";
import { ObsClient } from "./client.js";
import { sceneListReplySchema, sceneNames, versionReplySchema } from "./replies.js";

export type ObsProbe = {
  readonly obsVersion: string;
  readonly obsWebSocketVersion: string;
  readonly scenes: readonly string[];
  readonly currentScene?: string;
};

/** Where OBS listens and the environment variable that holds its password. */
export type ObsAddress = Pick<NonNullable<CappyConfig["obs"]>, "url" | "passwordEnv">;

/**
 * Read the OBS password from the environment variable named in config.
 * The value never leaves this function except to authenticate.
 */
export function resolveObsPassword(obs: ObsAddress, env: NodeJS.ProcessEnv): Result<string | undefined> {
  if (obs.passwordEnv === undefined) {
    return ok(undefined);
  }
  const value: string | undefined = env[obs.passwordEnv];
  if (value === undefined || value === "") {
    return err(
      cappyError("OBS_SECRET_MISSING", `environment variable ${obs.passwordEnv} is not set`, "obs", {
        details: { passwordEnv: obs.passwordEnv },
        retryable: false,
      }),
    );
  }
  return ok(value);
}

/** Connect to OBS, read versions and scenes, and disconnect. Never mutates OBS. */
export async function probeObs(obs: ObsAddress, options: { env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<Result<ObsProbe>> {
  const password: Result<string | undefined> = resolveObsPassword(obs, options.env);
  if (password.kind === "failed") {
    return password;
  }
  const connected: Result<ObsClient> = await ObsClient.connect({
    url: obs.url,
    timeoutMs: options.timeoutMs,
    eventSubscriptions: 0,
    ...(password.value === undefined ? {} : { password: password.value }),
  });
  if (connected.kind === "failed") {
    return connected;
  }
  const client: ObsClient = connected.value;
  try {
    const version: Result<unknown> = await client.request("GetVersion", undefined, options.timeoutMs);
    if (version.kind === "failed") {
      return version;
    }
    const scenes: Result<unknown> = await client.request("GetSceneList", undefined, options.timeoutMs);
    if (scenes.kind === "failed") {
      return scenes;
    }
    const versions: z.output<typeof versionReplySchema> = versionReplySchema.parse(version.value);
    const list: z.output<typeof sceneListReplySchema> = sceneListReplySchema.parse(scenes.value);
    return ok({
      obsVersion: versions.obsVersion ?? "unknown",
      obsWebSocketVersion: versions.obsWebSocketVersion ?? client.obsWebSocketVersion,
      scenes: sceneNames(list),
      ...(list.currentProgramSceneName === undefined ? {} : { currentScene: list.currentProgramSceneName }),
    });
  } finally {
    client.close();
  }
}

function isManaged(preset: Pick<CapturePreset, "recorder">): boolean {
  const recorder: RecorderConfig = recorderOf(preset);
  return recorder.kind === "obs" && recorder.managed === true;
}

/** Scenes the project config expects OBS to provide. Cappy creates the scenes of managed presets itself. */
export function expectedScenes(config: Pick<CappyConfig, "obs" | "presets">): string[] {
  const scenes: Set<string> = new Set();
  const presets: readonly CapturePreset[] = Object.values(config.presets);
  const obsPresets: readonly CapturePreset[] = presets.filter((preset: CapturePreset): boolean => recorderOf(preset).kind === "obs");
  if (config.obs?.scene !== undefined && (obsPresets.length === 0 || !obsPresets.every(isManaged))) {
    scenes.add(config.obs.scene);
  }
  for (const preset of presets) {
    if (preset.scene !== undefined && !isManaged(preset)) {
      scenes.add(preset.scene);
    }
  }
  return [...scenes];
}

export function missingScenesError(missing: readonly string[], available: readonly string[]): CappyError {
  return cappyError(
    "OBS_SCENE_MISSING",
    `OBS has no scene named ${missing.map((scene: string): string => `"${scene}"`).join(", ")}`,
    "obs",
    {
      details: { missing, available },
      retryable: false,
    },
  );
}
