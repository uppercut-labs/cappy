import { type CappyConfig, type LoadedConfig, type Result, loadConfig, ok, selectBuild } from "@uppercut-labs/cappy-internal-core";
import { type CommandContext, textFlag } from "./context.js";

/** The build named with `--build`, if any. */
export function requestedBuild(context: CommandContext): string | undefined {
  return textFlag(context, "build");
}

/** Load the project configuration, from `--config` when it was given. */
export function loadProjectConfig(context: Pick<CommandContext, "projectDir" | "configPath">): Promise<Result<LoadedConfig>> {
  return loadConfig({
    projectDir: context.projectDir,
    ...(context.configPath === undefined ? {} : { configPath: context.configPath }),
  });
}

/**
 * Load the project configuration for a command that launches the game, with
 * the build named by `--build` applied to `game` (SPEC 6). An unknown build
 * fails with `BUILD_NOT_FOUND` before anything launches.
 */
export async function loadCommandConfig(context: CommandContext): Promise<Result<LoadedConfig>> {
  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (loaded.kind === "failed") {
    return loaded;
  }
  const selected: Result<CappyConfig> = selectBuild(loaded.value.config, requestedBuild(context));
  return selected.kind === "succeeded" ? ok({ ...loaded.value, config: selected.value }) : selected;
}
