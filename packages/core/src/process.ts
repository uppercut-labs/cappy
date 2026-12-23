import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { errorCode } from "./error-code.js";
import { type TreeRoot, endTree, endsBefore, signalGroup, treeRoot } from "./process-tree.js";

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
    const startedAt: number = Date.now();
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
    const root: TreeRoot | undefined = treeRoot(child, startedAt);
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
            if (root !== undefined) {
              // Also when the command itself has exited: what it started still holds its output open.
              void endTree(child, root, Date.now(), 0).then(undefined, (): void => releaseOutput(child));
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

/** How long a stopped command's output may stay open. A process outside its tree can hold it open for good. */
const OUTPUT_DRAIN_MS: number = 1_000;

function releaseOutput(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
}

export type ChildExit = {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError?: string;
  /** Last few KiB of stderr for diagnostics. */
  readonly stderrTail: string;
};

/** How a stopped command ended. */
export type StoppedProcess = ChildExit & {
  /** Why Cappy could not find out what the command left running. */
  readonly cleanupError?: string;
};

type StartOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /**
   * The command may end before what it started, as a launcher does, so `stop`
   * looks for that too. On Windows it takes about half a second.
   */
  readonly mayLeaveChildren?: boolean;
};

/** A long-running child process owned by Cappy, such as a launched game. */
export class ManagedProcess {
  private stderrTail: string = "";
  readonly exited: Promise<ChildExit>;

  private constructor(
    private readonly child: ChildProcess,
    private readonly root: TreeRoot | undefined,
    private readonly mayLeaveChildren: boolean,
  ) {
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
    const startedAt: number = Date.now();
    const child: ChildProcess = spawn(target.file, [...target.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
      windowsVerbatimArguments: target.verbatim,
    });
    endWithCappy(child);
    return new ManagedProcess(child, treeRoot(child, startedAt), options.mayLeaveChildren === true);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null && this.child.pid !== undefined;
  }

  /**
   * Stop the process tree: wait `graceMs` for a voluntary exit, then signal,
   * then force-kill. Windows has no signal to send, so there it is force-killed
   * at once. A command that has already ended may have left a tree as well.
   */
  async stop(graceMs: number = 2_000): Promise<StoppedProcess> {
    const { child, root }: ManagedProcess = this;
    if (root === undefined) {
      return this.exited;
    }
    const deadline: number = Date.now() + graceMs;
    if (!this.mayLeaveChildren && (await endsBefore(deadline, (): boolean => root.exitedAt() !== undefined))) {
      return this.exited;
    }
    const cleanupError: string | undefined = await endTree(child, root, deadline, graceMs).then(
      (): undefined => undefined,
      (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause)),
    );
    const drain: NodeJS.Timeout = setTimeout(releaseOutput, OUTPUT_DRAIN_MS, child);
    const exit: ChildExit = await this.exited;
    clearTimeout(drain);
    return cleanupError === undefined ? exit : { ...exit, cleanupError };
  }
}
