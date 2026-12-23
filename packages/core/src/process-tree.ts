import { type ChildProcess, execFile } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { errorCode } from "./error-code.js";

/*
 * Ends a command together with everything it started, also when the command
 * itself has ended first, as a launcher does once its game is up.
 */

/** A process whose tree is to end. Times are on the clock of `Date.now()`. */
export type TreeRoot = {
  readonly pid: number;
  readonly startedAt: number;
  /** When it ended, or undefined while it runs. */
  readonly exitedAt: () => number | undefined;
};

type WindowsChild = {
  readonly pid: number;
  readonly startedAt: number;
};

const POLL_MS: number = 25;
const WINDOWS_TOOL_TIMEOUT_MS: number = 30_000;
/** Windows and Node read the time from clocks that can differ by a tick or two. */
const CLOCK_SLACK_MS: number = 50;

/** Signal the process group a child leads, or the child alone when it leads none. */
export function signalGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Whether a process runs, or, for a negative ID, any process of that group. */
function runs(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (cause) {
    return errorCode(cause) !== "ESRCH";
  }
}

/** Follow a child from its start. Undefined for one that could not start. */
export function treeRoot(child: ChildProcess, startedAt: number): TreeRoot | undefined {
  if (child.pid === undefined) {
    return undefined;
  }
  let endedAt: number | undefined;
  child.once("exit", (): void => {
    endedAt = Date.now();
  });
  return { pid: child.pid, startedAt, exitedAt: (): number | undefined => endedAt };
}

export async function endsBefore(deadline: number, hasEnded: () => boolean): Promise<boolean> {
  while (!hasEnded()) {
    const remaining: number = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }
    await sleep(Math.min(remaining, POLL_MS));
  }
  return true;
}

/** End a process group that has until `deadline` to end by itself: with a request first, and by force `graceMs` later. */
async function endGroup(child: ChildProcess, pid: number, deadline: number, graceMs: number): Promise<void> {
  const hasEnded = (): boolean => !runs(-pid);
  if (await endsBefore(deadline, hasEnded)) {
    return;
  }
  if (graceMs > 0) {
    signalGroup(child, pid, "SIGTERM");
    if (await endsBefore(Date.now() + graceMs, hasEnded)) {
      return;
    }
  }
  signalGroup(child, pid, "SIGKILL");
}

function runWindowsTool(names: readonly string[], args: readonly string[]): Promise<string> {
  const program: string = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", ...names);
  return new Promise<string>((resolve: (output: string) => void, reject: (cause: Error) => void): void => {
    execFile(program, [...args], { windowsHide: true, timeout: WINDOWS_TOOL_TIMEOUT_MS }, (cause: Error | null, stdout: string): void => {
      if (cause === null) {
        resolve(stdout);
      } else {
        reject(cause);
      }
    });
  });
}

/** A process ID, then a local time with its minutes from UTC, as in `4321 20261224024321.872084-360`. */
const WINDOWS_CHILD: RegExp = /^(\d+) (\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d\.\d{3})\d{3}([+-]\d{3})$/;

function parseWindowsChild(line: string): WindowsChild {
  const [pid, localTime, offset]: readonly string[] = line.replace(WINDOWS_CHILD, "$1 $2-$3-$4T$5:$6:$7Z $8").split(" ");
  const startedAt: number = Date.parse(localTime ?? "") - Number(offset) * 60_000;
  if (Number.isNaN(startedAt)) {
    throw new Error(`Windows described a process as ${JSON.stringify(line)}`);
  }
  return { pid: Number(pid), startedAt };
}

/**
 * The running processes that name this one as their parent, which Windows
 * remembers after the parent has ended. No command lists them, except through
 * PowerShell, which takes about half a second.
 */
async function windowsChildren(pid: number): Promise<readonly WindowsChild[]> {
  const query: string = `SELECT ProcessId, CreationDate FROM Win32_Process WHERE ParentProcessId = ${pid}`;
  const script: string = `foreach ($p in ([wmisearcher]'${query}').Get()) { "$($p.ProcessId) $($p.CreationDate)" }`;
  const listed: string = await runWindowsTool(
    ["WindowsPowerShell", "v1.0", "powershell.exe"],
    ["-NoProfile", "-NonInteractive", "-Command", script],
  );
  return listed
    .split(/\r?\n/)
    .filter((line: string): boolean => line !== "")
    .map((line: string): WindowsChild => parseWindowsChild(line));
}

/** End a Windows process tree that has until `deadline` to end by itself. Windows can only end one by force. */
async function endWindowsTree(root: TreeRoot, deadline: number): Promise<void> {
  if (!(await endsBefore(deadline, (): boolean => root.exitedAt() !== undefined))) {
    const isEnded: boolean = await runWindowsTool(["taskkill.exe"], ["/PID", String(root.pid), "/T", "/F"]).then(
      (): boolean => true,
      (): boolean => false,
    );
    if (isEnded) {
      return;
    }
    // Some of the tree ended before taskkill got there, or Windows refused. The root does not stay either way.
    if (root.exitedAt() === undefined) {
      try {
        process.kill(root.pid, "SIGKILL");
      } catch {
        // It has ended.
      }
    }
  }
  // taskkill cannot start from a process that is gone. Windows reuses process IDs, so a child
  // that started before or after the root's own lifetime belongs to another process.
  const from: number = root.startedAt - CLOCK_SLACK_MS;
  const to: number = (root.exitedAt() ?? Date.now()) + CLOCK_SLACK_MS;
  const left: readonly WindowsChild[] = (await windowsChildren(root.pid)).filter(
    ({ startedAt }: WindowsChild): boolean => startedAt >= from && startedAt <= to,
  );
  await Promise.all(
    left.map(({ pid, startedAt }: WindowsChild): Promise<void> => {
      let endedAt: number | undefined;
      const exitedAt = (): number | undefined => {
        endedAt ??= runs(pid) ? undefined : Date.now();
        return endedAt;
      };
      return endWindowsTree({ pid, startedAt, exitedAt }, deadline);
    }),
  );
}

/**
 * End everything a child started, and the child, unless they end by
 * themselves before `deadline`. Rejects when Windows cannot say what a child
 * that ended first has left running.
 */
export async function endTree(child: ChildProcess, root: TreeRoot, deadline: number, graceMs: number): Promise<void> {
  if (process.platform === "win32") {
    await endWindowsTree(root, deadline);
  } else {
    await endGroup(child, root.pid, deadline, graceMs);
  }
}
