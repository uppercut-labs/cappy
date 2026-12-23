import {
  type CappyConfig,
  type Result,
  type RunResult,
  cappyError,
  err,
  ok,
  resolveExecutable,
  runProcess,
} from "@uppercut-labs/cappy-internal-core";

export type MediaTool = "ffmpeg" | "ffprobe";

export type ToolInfo = {
  readonly tool: MediaTool;
  /** Resolved executable path. */
  readonly path: string;
  readonly version: string;
};

/** The oldest FFmpeg release Cappy supports: the first with the movie recorder's `-fps_mode`. */
export const OLDEST_FFMPEG = "5.1" as const;

/**
 * Whether a version is a release older than `OLDEST_FFMPEG`. Development
 * builds, such as `N-118000-g1a2b3c`, name no release and count as current.
 */
export function isFfmpegTooOld(version: string): boolean {
  const release: RegExpExecArray | null = /^n?(\d+)\.(\d+)/.exec(version);
  const [oldestMajor = 0, oldestMinor = 0]: readonly number[] = OLDEST_FFMPEG.split(".").map(Number);
  const major: number = Number(release?.[1]);
  return release !== null && (major < oldestMajor || (major === oldestMajor && Number(release[2]) < oldestMinor));
}

/**
 * Find FFmpeg or ffprobe (a configured override, else PATH) and read its
 * version. Cappy never downloads or installs these tools.
 */
export async function locateTool(
  tool: MediaTool,
  tools: CappyConfig["tools"],
  options: { projectDir: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<Result<ToolInfo>> {
  const configured: string | undefined = tools[tool];
  const command: string = configured ?? tool;
  const env: NodeJS.ProcessEnv = options.env ?? process.env;
  const executable: string | undefined = await resolveExecutable(command, { cwd: options.projectDir, env });
  if (executable === undefined) {
    return err(
      cappyError(
        "TOOL_NOT_FOUND",
        configured === undefined
          ? `${tool} was not found on PATH`
          : `configured ${tool} "${configured}" does not exist or is not executable`,
        "media.locate",
        { details: { tool, command }, retryable: false },
      ),
    );
  }
  const run: RunResult = await runProcess(executable, ["-hide_banner", "-version"], { env, timeoutMs: options.timeoutMs ?? 10_000 });
  const match: RegExpExecArray | null = new RegExp(`^${tool} version (\\S+)`, "m").exec(run.stdout);
  if (run.exitCode !== 0 || match?.[1] === undefined) {
    return err(
      cappyError("TOOL_FAILED", `${executable} did not report a ${tool} version`, "media.locate", {
        details: {
          tool,
          path: executable,
          exitCode: run.exitCode,
          timedOut: run.timedOut,
          ...(run.spawnError === undefined ? {} : { spawnError: run.spawnError }),
          stderr: run.stderr.slice(-500),
        },
      }),
    );
  }
  return ok({ tool, path: executable, version: match[1] });
}
