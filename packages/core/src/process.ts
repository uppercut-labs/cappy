import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { errorCode } from "./error-code.js";

/*
 * Subprocess abstraction for games, FFmpeg/ffprobe, and fixtures. Commands run
 * without a shell; arguments are passed as a list and never interpolated.
 */

const isWindows: boolean = process.platform === "win32";

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  return (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((extension: string): boolean => extension !== "");
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) {
      return false;
    }
    if (!isWindows) {
      await access(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

type ResolveOptions = {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * Resolve a command the way the OS would launch it: a path containing a
 * separator is resolved against `cwd`; a bare name is searched on PATH.
 */
export async function resolveExecutable(command: string, options: ResolveOptions): Promise<string | undefined> {
  const env: NodeJS.ProcessEnv = options.env ?? process.env;
  const extensions: readonly string[] = isWindows ? ["", ...windowsExtensions(env)] : [""];
  const hasSeparator: boolean = command.includes("/") || (isWindows && command.includes("\\"));

  if (hasSeparator || path.isAbsolute(command)) {
    const base: string = path.resolve(options.cwd, command);
    for (const extension of extensions) {
      if (await isExecutableFile(base + extension)) {
        return base + extension;
      }
    }
    return undefined;
  }

  const searchPath: string = env["PATH"] ?? env["Path"] ?? "";
  for (const directory of searchPath.split(path.delimiter).filter((entry: string): boolean => entry !== "")) {
    for (const extension of extensions) {
      const candidate: string = path.join(directory, command + extension);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/** What to hand to `spawn` for a command. */
type SpawnTarget = {
  readonly file: string;
  readonly args: readonly string[];
  /** Pass the arguments to Windows as written, already quoted. */
  readonly verbatim: boolean;
};

function quoteForCmd(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** Windows batch files cannot be spawned directly; run them through cmd.exe. */
function spawnTarget(executable: string, args: readonly string[]): SpawnTarget {
  if (isWindows && /\.(cmd|bat)$/i.test(executable)) {
    const line: string = [executable, ...args].map((value: string): string => quoteForCmd(value)).join(" ");
    return { file: process.env["ComSpec"] ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
  }
  return { file: executable, args, verbatim: false };
}

export type RunOptions = {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Cap on captured stdout/stderr, in bytes each. */
  readonly maxOutputBytes?: number;
};

export type RunResult = {
  /** Exit code, or null when the process was killed. */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Set when the process could not be started at all. */
  readonly spawnError?: string;
};

/** Signal the process group a child leads, or the child alone when it leads none. */
function signalGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Children that have not ended yet. */
const unfinished: Set<ChildProcess> = new Set<ChildProcess>();

function endUnfinished(): void {
  for (const child of unfinished) {
    if (isWindows || child.pid === undefined) {
      child.kill();
    } else {
      signalGroup(child, child.pid, "SIGKILL");
    }
  }
}

/** A command that listens for the signal itself decides what happens to its children. Otherwise they end with Cappy. */
function onStopSignal(signal: NodeJS.Signals): void {
  if (process.listenerCount(signal) > 1) {
    return;
  }
  endUnfinished();
  unfinished.clear();
  stopWatchingExit();
  process.kill(process.pid, signal);
}

function watchExit(): void {
  process.on("exit", endUnfinished);
  if (!isWindows) {
    process.on("SIGINT", onStopSignal);
    process.on("SIGTERM", onStopSignal);
    process.on("SIGHUP", onStopSignal);
  }
}

function stopWatchingExit(): void {
  process.off("exit", endUnfinished);
  process.off("SIGINT", onStopSignal);
  process.off("SIGTERM", onStopSignal);
  process.off("SIGHUP", onStopSignal);
}

/**
 * End a child if Cappy ends before it does. A child in its own process group
 * hears nothing of a Ctrl+C in the terminal, so it would go on alone.
 */
function endWithCappy(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (unfinished.size === 0) {
    watchExit();
  }
  unfinished.add(child);
  child.once("close", (): void => {
    if (unfinished.delete(child) && unfinished.size === 0) {
      stopWatchingExit();
    }
  });
}

/**
 * Run a command to completion and capture bounded output. On macOS and Linux
 * the command leads its own process group, and a timeout ends the whole group.
 */
export function runProcess(executable: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const limit: number = options.maxOutputBytes ?? 1024 * 1024;
  return new Promise<RunResult>((resolve: (result: RunResult) => void): void => {
    const target: SpawnTarget = spawnTarget(executable, args);
    let child: ChildProcess;
    try {
      child = spawn(target.file, [...target.args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWindows,
        windowsHide: true,
        windowsVerbatimArguments: target.verbatim,
      });
    } catch (cause) {
      resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, spawnError: String(cause) });
      return;
    }
    endWithCappy(child);
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    let outBytes: number = 0;
    let errBytes: number = 0;
    child.stdout?.on("data", (chunk: Buffer): void => {
      if (outBytes < limit) {
        out.push(chunk);
        outBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer): void => {
      if (errBytes < limit) {
        errOut.push(chunk);
        errBytes += chunk.length;
      }
    });
    let timedOut: boolean = false;
    const timer: NodeJS.Timeout | undefined =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout((): void => {
            timedOut = true;
            if (isWindows || child.pid === undefined) {
              terminateTree(child, 0);
            } else {
              // Also when the command itself has exited: what it started still holds its output open.
              signalGroup(child, child.pid, "SIGKILL");
            }
          }, options.timeoutMs);
    let spawnError: string | undefined;
    child.on("error", (cause: Error): void => {
      spawnError = errorCode(cause) ?? cause.message;
    });
    child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(out).toString("utf8").slice(0, limit),
        stderr: Buffer.concat(errOut).toString("utf8").slice(0, limit),
        timedOut,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    });
  });
}

/**
 * Terminate a child and its descendants. POSIX children are started in their
 * own process group; Windows uses `taskkill /T`.
 */
function terminateTree(child: ChildProcess, graceMs: number): void {
  const pid: number | undefined = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (isWindows) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", (): void => {
      child.kill();
    });
    return;
  }
  if (graceMs <= 0) {
    signalGroup(child, pid, "SIGKILL");
    return;
  }
  signalGroup(child, pid, "SIGTERM");
  setTimeout((): void => {
    if (child.exitCode === null && child.signalCode === null) {
      signalGroup(child, pid, "SIGKILL");
    }
  }, graceMs).unref();
}

export type ChildExit = {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError?: string;
  /** Last few KiB of stderr for diagnostics. */
  readonly stderrTail: string;
};

type StartOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};

/** A long-running child process owned by Cappy, such as a launched game. */
export class ManagedProcess {
  private stderrTail: string = "";
  readonly exited: Promise<ChildExit>;

  private constructor(private readonly child: ChildProcess) {
    child.stderr?.on("data", (chunk: Buffer): void => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    child.stdout?.resume();
    this.exited = new Promise<ChildExit>((resolve: (exit: ChildExit) => void): void => {
      let spawnError: string | undefined;
      child.on("error", (cause: Error): void => {
        spawnError = errorCode(cause) ?? cause.message;
        // A process that never started may not emit "close".
        if (child.pid === undefined) {
          resolve({ exitCode: null, signal: null, stderrTail: this.stderrTail, spawnError });
        }
      });
      child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        resolve({ exitCode, signal, stderrTail: this.stderrTail, ...(spawnError === undefined ? {} : { spawnError }) });
      });
    });
  }

  static start(executable: string, args: readonly string[], options: StartOptions): ManagedProcess {
    const target: SpawnTarget = spawnTarget(executable, args);
    const child: ChildProcess = spawn(target.file, [...target.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
      windowsVerbatimArguments: target.verbatim,
    });
    endWithCappy(child);
    return new ManagedProcess(child);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null && this.child.pid !== undefined;
  }

  /**
   * Stop the process tree: wait `graceMs` for a voluntary exit, then signal,
   * then force-kill.
   */
  async stop(graceMs: number = 2_000): Promise<ChildExit> {
    if (this.running) {
      const exitedInTime: boolean = await Promise.race<boolean>([
        this.exited.then((): boolean => true),
        new Promise<boolean>((resolve: (exited: boolean) => void): void => {
          setTimeout((): void => resolve(false), graceMs).unref();
        }),
      ]);
      if (!exitedInTime) {
        terminateTree(this.child, graceMs);
      }
    }
    return this.exited;
  }
}
