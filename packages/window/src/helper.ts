import { constants } from "node:fs";
import { access, chmod, copyFile } from "node:fs/promises";
import { release } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CappyError,
  type ErrorCode,
  type Result,
  type RunResult,
  cappyError,
  err,
  ok,
  runProcess,
} from "@uppercut-labs/cappy-internal-core";
import type { ZodSafeParseResult } from "zod";
import { type CheckMessage, checkSchema, parseLine } from "./messages.js";

const HELPER_NAME: string = "cappy-window-recorder";
const CHECK_TIMEOUT_MS: number = 15_000;
/** The kernel release of macOS 14, the first that tells a recorder a window's pixel scale. */
const FIRST_DARWIN_RELEASE: number = 23;

/** How to start the helper program. */
export type HelperCommand = {
  readonly command: string;
  readonly args: readonly string[];
  /** Whether each recording runs a copy of the program at a path of its own; see `ownCopy`. */
  readonly copyPerRecording?: boolean;
};

export type HostPlatform = {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** The kernel release, such as `27.2.0`. */
  readonly release: string;
};

export function windowError(code: ErrorCode, message: string, details: Record<string, unknown> = {}): CappyError {
  return cappyError(code, message, "window.record", { details });
}

export function screenRecordingDenied(): CappyError {
  return windowError("SCREEN_RECORDING_DENIED", "macOS does not let Cappy record the screen", {
    hint: "in System Settings, open Privacy & Security, then Screen & System Audio Recording; allow the application Cappy runs in (your terminal or editor), then restart that application",
  });
}

/** Why this machine cannot record a window, or undefined when it can. */
export function unsupportedReason(host: HostPlatform): string | undefined {
  if (host.platform !== "darwin") {
    return `the window recorder needs Apple silicon macOS; this is ${host.platform}`;
  }
  if (host.arch !== "arm64") {
    return `the window recorder needs Apple silicon and an arm64 Node.js; this Node.js is ${host.arch}`;
  }
  if (Number.parseInt(host.release, 10) < FIRST_DARWIN_RELEASE) {
    return "the window recorder needs macOS 14 or later";
  }
  return undefined;
}

async function isAccessible(file: string, mode: number): Promise<boolean> {
  return access(file, mode).then(
    (): boolean => true,
    (): boolean => false,
  );
}

/** The helper that ships with this Cappy: beside the bundled CLI, or in this repository. */
async function shippedHelper(): Promise<Result<HelperCommand>> {
  const candidates: readonly string[] = [
    fileURLToPath(new URL(`../native/window-recorder/${HELPER_NAME}`, import.meta.url)),
    fileURLToPath(new URL(`../prebuilt/${HELPER_NAME}`, import.meta.url)),
  ];
  for (const file of candidates) {
    if (!(await isAccessible(file, constants.F_OK))) {
      continue;
    }
    // A package packed on Windows loses the executable bit.
    if (!(await isAccessible(file, constants.X_OK))) {
      await chmod(file, 0o755).catch((): undefined => undefined);
      if (!(await isAccessible(file, constants.X_OK))) {
        return err(
          windowError("TOOL_FAILED", `the window recorder is not executable: ${file}`, {
            path: file,
            hint: "make it executable with chmod +x",
          }),
        );
      }
    }
    return ok({ command: file, args: [], copyPerRecording: true });
  }
  return err(
    windowError("TOOL_NOT_FOUND", "this Cappy installation has no window recorder; reinstall the package", { looked: candidates }),
  );
}

/**
 * The helper to record with, copied into `directory` when it asks for that.
 * macOS takes two processes of one program file for one client: when either
 * leaves ScreenCaptureKit, the stream of the other ends with it. A path of its
 * own keeps a recording apart from captures of other projects.
 */
export async function ownCopy(helper: HelperCommand, directory: string): Promise<Result<HelperCommand>> {
  if (helper.copyPerRecording !== true) {
    return ok(helper);
  }
  const copy: string = path.join(directory, HELPER_NAME);
  try {
    await copyFile(helper.command, copy);
    await chmod(copy, 0o755);
  } catch (cause) {
    return err(windowError("TOOL_FAILED", `cannot copy the window recorder into the capture: ${String(cause)}`, { path: copy }));
  }
  return ok({ command: copy, args: helper.args });
}

/**
 * Find the helper and check that it can record here: the platform, the program,
 * and the Screen Recording permission. The permission is only looked up, so
 * macOS never shows its prompt. `helper` replaces the shipped program, for tests.
 */
export async function prepareWindowHelper(
  helper?: HelperCommand,
  host: HostPlatform = { platform: process.platform, arch: process.arch, release: release() },
): Promise<Result<HelperCommand>> {
  const reason: string | undefined = helper === undefined ? unsupportedReason(host) : undefined;
  if (reason !== undefined) {
    return err(windowError("RECORDER_UNSUPPORTED", reason, { platform: host.platform, arch: host.arch }));
  }
  const located: Result<HelperCommand> = helper === undefined ? await shippedHelper() : ok(helper);
  if (located.kind === "failed") {
    return located;
  }
  const { command, args }: HelperCommand = located.value;
  const run: RunResult = await runProcess(command, [...args, "check"], { timeoutMs: CHECK_TIMEOUT_MS });
  const answer: ZodSafeParseResult<CheckMessage> = checkSchema.safeParse(parseLine(run.stdout));
  if (!answer.success) {
    return err(
      windowError("TOOL_FAILED", "the window recorder did not answer its check", {
        path: command,
        exitCode: run.exitCode,
        signal: run.signal,
        spawnError: run.spawnError,
        stderr: run.stderr.slice(-500),
      }),
    );
  }
  return answer.data.screenRecording ? located : err(screenRecordingDenied());
}
