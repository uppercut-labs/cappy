import { type Stats, constants } from "node:fs";
import path from "node:path";
import { access, stat } from "node:fs/promises";
import {
  type CappyError,
  type CappyConfig,
  type CapturePreset,
  type CommandResult,
  type LoadedConfig,
  type Result,
  cappyError,
  commandFailure,
  commandSuccess,
  recorderOf,
  resolveExecutable,
  selectBuild,
} from "@uppercut-labs/cappy-internal-core";
import { OLDEST_FFMPEG, type ToolInfo, isFfmpegTooOld, locateTool } from "@uppercut-labs/cappy-internal-media";
import {
  type ObsProbe,
  type PortableObsHost,
  type PortableObsState,
  expectedScenes,
  inspectPortableObs,
  portableMissing,
  portableObsHost,
  portableObsInUse,
  probeObs,
  unsupportedHost,
} from "@uppercut-labs/cappy-internal-obs";
import { type HelperCommand, prepareWindowHelper } from "@uppercut-labs/cappy-internal-window";
import { ManagedWorkspace, checkGitIgnore, resolveWorkspaceRoot, unsafeRootReason } from "@uppercut-labs/cappy-internal-workspace";
import { type AddonFinding, inspectAddon } from "../addon.js";
import { gameWorkingDirectory } from "../game.js";
import type { CommandContext } from "../context.js";
import { loadProjectConfig } from "../project.js";

export type CheckStatus = "pass" | "warn" | "fail" | "skip";

export type DoctorCheck = {
  readonly id: string;
  readonly status: CheckStatus;
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type DoctorReport = {
  readonly project?: { readonly id: string; readonly name: string };
  readonly checks: readonly DoctorCheck[];
};

function check(id: string, status: CheckStatus, summary: string, details?: Record<string, unknown>): DoctorCheck {
  return { id, status, summary, ...(details === undefined ? {} : { details }) };
}

function fromError(id: string, error: CappyError): DoctorCheck {
  return check(id, "fail", error.message, { code: error.code, ...(error.details ?? {}) });
}

/**
 * Check configuration, workspace, game command, Godot addon files,
 * FFmpeg/ffprobe, OBS, and the window recorder without launching the game or
 * recording anything.
 */
export async function doctor(context: CommandContext): Promise<CommandResult<DoctorReport>> {
  const checks: DoctorCheck[] = [];
  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (loaded.kind === "failed") {
    checks.push(fromError("config", loaded.error));
    return commandFailure("doctor", loaded.error, { correlationId: context.correlationId, data: { checks } });
  }
  const { config, configPath, projectDir }: LoadedConfig = loaded.value;
  checks.push(check("config", "pass", `${configPath} is valid`, { configPath }));

  // Managed workspace.
  const { root, isDefault }: ReturnType<typeof resolveWorkspaceRoot> = resolveWorkspaceRoot(projectDir, config);
  const unsafe: string | undefined = unsafeRootReason(projectDir, root);
  if (unsafe !== undefined) {
    checks.push(check("workspace.root", "fail", unsafe, { root }));
    checks.push(check("workspace", "skip", "skipped because the managed root is unsafe"));
  } else {
    checks.push(check("workspace.root", "pass", `managed root is ${root}`, { root, default: isDefault }));
    const opened: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config });
    if (opened.kind === "failed") {
      checks.push(fromError("workspace", opened.error));
    } else {
      try {
        await access(opened.value.root, constants.W_OK);
        checks.push(check("workspace", "pass", `${opened.value.root} is writable`));
      } catch {
        checks.push(check("workspace", "fail", `${opened.value.root} is not writable`));
      }
      if (isDefault) {
        const ignored: Awaited<ReturnType<typeof checkGitIgnore>> = await checkGitIgnore(projectDir, opened.value.root);
        checks.push(
          ignored.warning === undefined
            ? check("workspace.gitignore", "pass", `Git ignore status: ${ignored.status.replaceAll("_", " ")}`)
            : check("workspace.gitignore", "warn", ignored.warning),
        );
      }
    }
  }

  // An explicit Godot --path takes precedence over the game working directory.
  const gameRoots: Set<string> = new Set([projectDir, godotProjectDir(config, projectDir)]);

  // Game launch command: the base game, then every named build (SPEC 6).
  const gameCheck = async (id: string, launched: CappyConfig): Promise<DoctorCheck> => {
    const cwd: string = gameWorkingDirectory(launched, projectDir);
    const cwdOk: boolean = await stat(cwd).then(
      (stats: Stats): boolean => stats.isDirectory(),
      (): boolean => false,
    );
    const executable: string | undefined = cwdOk ? await resolveExecutable(launched.game.command, { cwd, env: context.env }) : undefined;
    return !cwdOk
      ? check(id, "fail", `game working directory ${cwd} does not exist`, { cwd })
      : executable === undefined
        ? check(id, "fail", `game command "${launched.game.command}" was not found`, { command: launched.game.command, cwd })
        : check(id, "pass", `game command resolves to ${executable}`, { path: executable });
  };
  checks.push(await gameCheck("game", config));
  for (const name of Object.keys(config.builds)) {
    const selected: Result<CappyConfig> = selectBuild(config, name);
    if (selected.kind === "succeeded") {
      checks.push(await gameCheck(`game.${name}`, selected.value));
      gameRoots.add(godotProjectDir(selected.value, projectDir));
    }
  }

  for (const directory of gameRoots) {
    const findings: readonly AddonFinding[] = await inspectAddon(directory);
    checks.push(...findings);
  }

  // FFmpeg and ffprobe.
  for (const tool of ["ffmpeg", "ffprobe"] as const) {
    const located: Result<ToolInfo> = await locateTool(tool, config.tools, { projectDir, env: context.env });
    if (located.kind === "failed") {
      checks.push(fromError(tool, located.error));
      continue;
    }
    const { path: executable, version }: ToolInfo = located.value;
    const isTooOld: boolean = isFfmpegTooOld(version);
    const summary: string = isTooOld ? `${tool} ${version} is older than ${OLDEST_FFMPEG}, which Cappy needs` : `${tool} ${version}`;
    checks.push(check(tool, isTooOld ? "warn" : "pass", summary, { path: executable, version }));
  }

  // OBS.
  const scenes: string[] = expectedScenes(config);
  if (config.obs === undefined) {
    checks.push(check("obs", "skip", "OBS is not configured"));
  } else if (config.obs.portable) {
    checks.push(...(await portableChecks(portableObsHost(context.env), scenes)));
  } else {
    const probe: Result<ObsProbe> = await probeObs(config.obs, { env: context.env, timeoutMs: config.timeouts.obsMs });
    if (probe.kind === "failed") {
      checks.push(fromError("obs", probe.error));
      if (scenes.length > 0) {
        checks.push(check("obs.scenes", "skip", "skipped because OBS is unavailable"));
      }
    } else {
      checks.push(
        check("obs", "pass", `OBS ${probe.value.obsVersion} (WebSocket ${probe.value.obsWebSocketVersion}) at ${config.obs.url}`, {
          obsVersion: probe.value.obsVersion,
          obsWebSocketVersion: probe.value.obsWebSocketVersion,
        }),
      );
      if (scenes.length > 0) {
        const missing: string[] = scenes.filter((scene: string): boolean => !probe.value.scenes.includes(scene));
        checks.push(
          missing.length === 0
            ? check(
                "obs.scenes",
                "pass",
                `OBS has scene${scenes.length === 1 ? "" : "s"} ${scenes.map((scene: string): string => `"${scene}"`).join(", ")}`,
              )
            : check(
                "obs.scenes",
                "fail",
                `OBS is missing scene${missing.length === 1 ? "" : "s"} ${missing.map((scene: string): string => `"${scene}"`).join(", ")}`,
                {
                  missing,
                  available: probe.value.scenes,
                },
              ),
        );
      }
    }
  }

  const windowCheck: DoctorCheck | undefined = await checkWindowRecorder(config, context);
  if (windowCheck !== undefined) {
    checks.push(windowCheck);
  }

  const report: DoctorReport = { project: { id: config.project.id, name: config.project.name }, checks };
  const failed: DoctorCheck[] = checks.filter((entry: DoctorCheck): boolean => entry.status === "fail");
  const warnings: string[] = checks
    .filter((entry: DoctorCheck): boolean => entry.status === "warn")
    .map((entry: DoctorCheck): string => entry.summary);
  if (failed.length > 0) {
    const error: CappyError = cappyError(
      "DOCTOR_CHECKS_FAILED",
      `${failed.length} check(s) failed: ${failed.map((entry: DoctorCheck): string => entry.id).join(", ")}`,
      "doctor",
      {
        details: { failed: failed.map((entry: DoctorCheck): string => entry.id) },
      },
    );
    return commandFailure("doctor", error, { correlationId: context.correlationId, warnings, data: report });
  }
  return commandSuccess("doctor", report, { correlationId: context.correlationId, warnings });
}

/** The state of Cappy's portable OBS. It runs only during a capture, so doctor does not start it. */
async function portableChecks(host: PortableObsHost, scenes: readonly string[]): Promise<readonly DoctorCheck[]> {
  const unsupported: CappyError | undefined = unsupportedHost(host);
  if (unsupported !== undefined) {
    return [fromError("obs", unsupported)];
  }
  const { version }: PortableObsHost["release"] = host.release;
  const state: PortableObsState = await inspectPortableObs(host);
  if (state.kind !== "installed") {
    return [fromError("obs", portableMissing(state, version))];
  }
  const ownerPid: number | undefined = await portableObsInUse(host, { endAbandoned: false });
  const use: string = ownerPid === undefined ? "Cappy starts it for each capture" : `process ${ownerPid} is recording with it now`;
  const installed: DoctorCheck = check("obs", "pass", `portable OBS ${version} is installed in ${state.directory}; ${use}`, {
    portable: true,
    obsVersion: version,
    directory: state.directory,
    ...(ownerPid === undefined ? {} : { ownerPid }),
  });
  if (scenes.length === 0) {
    return [installed];
  }
  const names: string = scenes.map((scene: string): string => `"${scene}"`).join(", ");
  return [
    installed,
    check(
      "obs.scenes",
      "warn",
      `the portable OBS has only the scenes Cappy manages; set recorder.managed on the presets that record ${names}`,
      { scenes },
    ),
  ];
}

/**
 * Whether the window recorder can work here, when a preset uses it. A project
 * may hold presets for several platforms, so on a platform without the
 * recorder only a default preset that needs it fails.
 */
async function checkWindowRecorder(config: CappyConfig, context: CommandContext): Promise<DoctorCheck | undefined> {
  const id: string = "recorder.window";
  const presets: string[] = Object.entries(config.presets).flatMap(([name, preset]: [string, CapturePreset]): string[] =>
    recorderOf(preset).kind === "window" ? [name] : [],
  );
  if (presets.length === 0) {
    return undefined;
  }
  const prepared: Result<HelperCommand> = await prepareWindowHelper(context.windowHelper);
  if (prepared.kind === "succeeded") {
    return check(id, "pass", "the window recorder can record here", { presets });
  }
  const { code, message, details }: CappyError = prepared.error;
  const isNeeded: boolean =
    code !== "RECORDER_UNSUPPORTED" || (config.defaultPreset !== undefined && presets.includes(config.defaultPreset));
  const hint: unknown = details?.["hint"];
  return check(id, isNeeded ? "fail" : "warn", typeof hint === "string" ? `${message}: ${hint}` : message, { code, ...details, presets });
}

function godotProjectDir(config: CappyConfig, projectDir: string): string {
  const cwd: string = gameWorkingDirectory(config, projectDir);
  for (const [index, arg] of config.game.args.entries()) {
    if (arg === "--") {
      break;
    }
    if (arg === "--path") {
      const directory: string | undefined = config.game.args[index + 1];
      if (directory !== undefined && !directory.startsWith("-")) {
        return path.resolve(cwd, directory);
      }
    }
  }
  return cwd;
}
