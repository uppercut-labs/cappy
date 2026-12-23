import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { boundDetails } from "@uppercut-labs/cappy-internal-core";
import type { ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { z } from "zod";
import { errorCode } from "./thrown.js";

export type LogEntry = {
  readonly at: string;
  readonly correlationId: string;
  readonly event: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

/**
 * Structured diagnostic log for one command, written to
 * `logs/<correlationId>.jsonl`. Entries carry only codes, IDs, paths, and
 * states that callers pass explicitly; never environment values or replay
 * contents.
 */
export class CommandLog {
  private readonly entries: LogEntry[] = [];

  constructor(readonly correlationId: string) {}

  record(event: string, details?: Record<string, unknown>): void {
    this.entries.push({
      at: new Date().toISOString(),
      correlationId: this.correlationId,
      event,
      ...(details === undefined ? {} : { details: boundDetails(details) }),
    });
  }

  get path(): string {
    return `logs/${this.correlationId}.jsonl`;
  }

  async flush(workspace: ManagedWorkspace): Promise<void> {
    if (this.entries.length === 0) {
      return;
    }
    await workspace.writeManaged(this.path, `${this.entries.map((entry: LogEntry): string => JSON.stringify(entry)).join("\n")}\n`, {
      role: "log",
    });
  }
}

type RunLock = {
  readonly correlationId: string;
  readonly pid: number;
  readonly host: string;
  readonly startedAt: string;
};

/** What reading a lock relies on; a lock from another version may hold more. */
const storedLockSchema = z.object({ correlationId: z.string(), pid: z.number(), host: z.string() });
type StoredLock = z.output<typeof storedLockSchema>;

/** Directory of run locks: one file per in-flight command that may leave active state behind. */
function lockDirectory(workspace: ManagedWorkspace): string {
  return path.join(workspace.area("cache"), "running");
}

/**
 * Mark a command as running so a later command can tell a crash from work in
 * progress. Locks are transient, unregistered bookkeeping inside the managed
 * cache; each command removes its own.
 */
export async function acquireRunLock(workspace: ManagedWorkspace, correlationId: string): Promise<() => Promise<void>> {
  const directory: string = lockDirectory(workspace);
  await mkdir(directory, { recursive: true });
  const file: string = path.join(directory, `${correlationId}.json`);
  const lock: RunLock = { correlationId, pid: process.pid, host: hostname(), startedAt: new Date().toISOString() };
  await writeFile(file, JSON.stringify(lock), { flag: "wx" });
  return (): Promise<void> => unlink(file).catch((): undefined => undefined);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return errorCode(cause) === "EPERM";
  }
}

type LiveOptions = { readonly prune?: boolean };

/**
 * Correlation IDs of commands that may still be running: live processes on
 * this host and every lock from another host. Dead local locks are removed
 * unless `prune` is false.
 */
export async function liveCorrelationIds(workspace: ManagedWorkspace, options: LiveOptions = {}): Promise<Set<string>> {
  const directory: string = lockDirectory(workspace);
  const live: Set<string> = new Set<string>();
  const names: string[] = await readdir(directory).catch((): string[] => []);
  for (const name of names.filter((entry: string): boolean => entry.endsWith(".json"))) {
    const file: string = path.join(directory, name);
    try {
      const lock: StoredLock = storedLockSchema.parse(JSON.parse(await readFile(file, "utf8")));
      // A lock from another host cannot be checked; treat it as live.
      if (lock.host !== hostname() || isAlive(lock.pid)) {
        live.add(lock.correlationId);
      } else if (options.prune !== false) {
        await unlink(file).catch((): undefined => undefined);
      }
    } catch {
      // Unreadable lock: leave it for inspection and do not reconcile against it.
      live.add(name.slice(0, -".json".length));
    }
  }
  return live;
}
