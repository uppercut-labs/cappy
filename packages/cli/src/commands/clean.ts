import type { Dirent } from "node:fs";
import { lstat, readdir, rmdir } from "node:fs/promises";
import path from "node:path";
import {
  type CaptureSource,
  type CommandResult,
  type LoadedConfig,
  type Result,
  cappyError,
  commandFailure,
  commandSuccess,
  assertNever,
} from "@uppercut-labs/cappy-internal-core";
import { type CleanupReport, type ManagedFile, ManagedWorkspace, resolveWorkspaceRoot } from "@uppercut-labs/cappy-internal-workspace";
import { type CommandContext, textFlag } from "../context.js";
import { type ItemKind, type WorkspaceItem, filesOnDisk, readInventory } from "../inventory.js";
import { liveCorrelationIds } from "../log.js";
import { sourceKey } from "../manifest.js";
import { loadProjectConfig } from "../project.js";

type CleanedItem = { readonly id: string; readonly kind: ItemKind; readonly files: readonly string[]; readonly bytes: number };
type RefusedTarget = { readonly target: string; readonly reason: string };
type KeptFile = { readonly path: string; readonly reason: string };
type SkippedItem = { readonly id: string; readonly reason: string };
type RetiredTake = { readonly source: CaptureSource; readonly take: number };

export type CleanReport = {
  readonly dryRun: boolean;
  readonly items: readonly CleanedItem[];
  /** Paths removed, or with `dryRun` the paths that would be removed. */
  readonly removed: readonly string[];
  readonly missing: readonly string[];
  readonly refused: readonly RefusedTarget[];
  readonly kept: readonly KeptFile[];
  readonly skipped: readonly SkippedItem[];
  readonly retiredTakes: readonly RetiredTake[];
  readonly bytesFreed: number;
};

const COMMAND = "clean" as const;
const AGE: RegExp = /^([1-9][0-9]*)([mhdw])$/;
const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

type BulkSelection = { readonly failed: boolean; readonly logs: boolean; readonly all: boolean };

function usage(message: string, correlationId: string): CommandResult<CleanReport> {
  return commandFailure(
    COMMAND,
    cappyError("USAGE_INVALID", message, COMMAND, {
      details: { usage: "cappy clean [<id>...] [--failed] [--older-than <age>] [--logs] [--all] [--dry-run]" },
      retryable: false,
    }),
    { correlationId },
  );
}

/** Parse an age such as `90m`, `12h`, `7d`, or `2w` into milliseconds. */
export function parseAge(value: string): number | undefined {
  const [, count, unit]: readonly (string | undefined)[] = AGE.exec(value) ?? [];
  const unitMs: number | undefined = unit === undefined ? undefined : UNIT_MS[unit];
  return unitMs === undefined ? undefined : Number(count) * unitMs;
}

/** Whether `--failed` selects an item: it did not succeed, or its command never recorded how it ended. */
function isFailed(item: WorkspaceItem): boolean {
  switch (item.kind) {
    case "capture":
      return item.record.kind === "none" || (item.record.kind === "read" && item.record.status !== "succeeded");
    case "session":
      return item.record.kind === "read" && item.record.status !== "completed";
    case "comparison":
      return item.record.kind === "none" || (item.record.kind === "read" && item.record.status === "failed");
    case "log":
      return false;
    default:
      return assertNever(item);
  }
}

/**
 * Delete selected managed items immediately, or with `--dry-run` report what
 * would happen. Ownership and hash checks come from the workspace; this
 * command decides what is selected and what is protected (SPEC 11.7).
 */
export async function clean(context: CommandContext): Promise<CommandResult<CleanReport>> {
  const flag = (name: string): boolean => context.flags[name] === true;
  const ids: string[] = [...new Set(context.positionals)];
  const olderThan: string | undefined = textFlag(context, "older-than");
  const bulk: BulkSelection = { failed: flag("failed"), logs: flag("logs"), all: flag("all") };
  const dryRun: boolean = flag("dry-run");
  if (ids.length === 0 && !bulk.failed && !bulk.logs && !bulk.all && olderThan === undefined) {
    return usage(
      "choose what to clean: capture, session, or comparison IDs, --failed, --logs, --all, or --older-than <age>",
      context.correlationId,
    );
  }
  let maxAgeMs: number | undefined;
  if (olderThan !== undefined) {
    if (ids.length > 0) {
      return usage("--older-than filters bulk selectors and cannot be combined with item IDs", context.correlationId);
    }
    maxAgeMs = parseAge(olderThan);
    if (maxAgeMs === undefined) {
      return usage(`--older-than needs a positive age such as 90m, 12h, 7d, or 2w, not "${olderThan}"`, context.correlationId);
    }
  }

  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure(COMMAND, loaded.error, { correlationId: context.correlationId });
  }
  // Cleaning never creates a workspace, and a dry run never creates anything in one.
  const { config, projectDir }: LoadedConfig = loaded.value;
  const root: string = resolveWorkspaceRoot(projectDir, config).root;
  if (
    !(await lstat(root).then(
      (): boolean => true,
      (): boolean => false,
    ))
  ) {
    const refused: readonly RefusedTarget[] = ids.map((id: string): RefusedTarget => ({ target: id, reason: "not_found" }));
    const report: CleanReport = {
      dryRun,
      items: [],
      removed: [],
      missing: [],
      refused,
      kept: [],
      skipped: [],
      retiredTakes: [],
      bytesFreed: 0,
    };
    return refused.length === 0
      ? commandSuccess(COMMAND, report, { correlationId: context.correlationId })
      : commandFailure(
          COMMAND,
          cappyError("CLEAN_INCOMPLETE", `${refused.length} target(s) were refused and left in place`, COMMAND, {
            details: { refused, removed: 0, dryRun },
            retryable: false,
          }),
          {
            correlationId: context.correlationId,
            data: report,
          },
        );
  }
  const opened: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config, readOnly: dryRun });
  if (opened.kind === "failed") {
    return commandFailure(COMMAND, opened.error, { correlationId: context.correlationId });
  }
  const workspace: ManagedWorkspace = opened.value;
  const live: Set<string> = await liveCorrelationIds(workspace, { prune: !dryRun });
  const inventory: WorkspaceItem[] = await readInventory(workspace);
  const byId: ReadonlyMap<string, WorkspaceItem> = new Map<string, WorkspaceItem>(
    inventory.map((item: WorkspaceItem): [string, WorkspaceItem] => [item.id, item]),
  );

  /** Whether a live command may still be writing this item. */
  const inProgress = (item: WorkspaceItem): boolean => {
    switch (item.kind) {
      case "session":
        // Any live command may be writing or reconciling an active session.
        return item.record.kind === "read" && item.record.status === "active" && live.size > 0;
      case "capture":
      case "comparison":
        return item.record.kind === "none" && live.size > 0;
      case "log":
        return live.has(item.id);
      default:
        return assertNever(item);
    }
  };

  const selected: Map<string, WorkspaceItem> = new Map<string, WorkspaceItem>();
  const refused: RefusedTarget[] = [];
  const skipped: SkippedItem[] = [];
  const warnings: string[] = [];

  for (const id of ids) {
    const item: WorkspaceItem | undefined = byId.get(id);
    if (item === undefined || item.kind === "log") {
      refused.push({ target: id, reason: "not_found" });
    } else if (inProgress(item)) {
      refused.push({ target: id, reason: "in_progress" });
    } else {
      selected.set(id, item);
    }
  }

  const everything: boolean = bulk.all || (maxAgeMs !== undefined && !bulk.failed && !bulk.logs);
  const now: number = Date.now();
  for (const item of inventory) {
    const chosen: boolean = everything || (bulk.failed && isFailed(item)) || (bulk.logs && item.kind === "log");
    if (!chosen || selected.has(item.id) || (maxAgeMs !== undefined && now - item.createdAt.getTime() <= maxAgeMs)) {
      continue;
    }
    if (inProgress(item)) {
      skipped.push({ id: item.id, reason: "in_progress" });
    } else {
      selected.set(item.id, item);
    }
  }
  const unreadable: WorkspaceItem[] = inventory.filter(
    (item: WorkspaceItem): boolean => bulk.failed && !bulk.all && item.kind === "capture" && item.record.kind === "unreadable",
  );
  if (unreadable.length > 0) {
    warnings.push(
      `--failed skipped capture(s) with an unreadable manifest: ${unreadable.map((item: WorkspaceItem): string => item.id).join(", ")}`,
    );
  }

  // A scenario capture takes the scenario session it created with it.
  for (const item of [...selected.values()]) {
    if (item.kind !== "capture" || item.record.kind !== "read" || item.record.source.kind !== "scenario") {
      continue;
    }
    const session: WorkspaceItem | undefined = byId.get(item.record.sessionId);
    if (session?.kind !== "session" || selected.has(session.id) || session.record.kind !== "read" || session.record.origin !== "scenario") {
      continue;
    }
    if (inProgress(session)) {
      skipped.push({ id: session.id, reason: "in_progress" });
    } else {
      selected.set(session.id, session);
    }
  }

  // An item reached through a link or junction is never walked, emptied, or deleted.
  for (const item of [...selected.values()]) {
    const reason: string | undefined = item.directory === undefined ? undefined : await workspace.linkedDirectoryReason(item.directory);
    if (reason !== undefined) {
      selected.delete(item.id);
      refused.push({ target: item.id, reason });
    }
  }

  // Replay captures of a removed session stay, but can no longer be re-captured.
  for (const item of selected.values()) {
    if (item.kind !== "session") {
      continue;
    }
    const replays: WorkspaceItem[] = inventory.filter(
      (other: WorkspaceItem): boolean =>
        other.kind === "capture" &&
        !selected.has(other.id) &&
        other.record.kind === "read" &&
        other.record.source.kind === "replay" &&
        other.record.source.sessionId === item.id,
    );
    if (replays.length > 0) {
      warnings.push(
        `session ${item.id} is replayed by ${replays.map((other: WorkspaceItem): string => other.id).join(", ")}, which remain but can no longer be re-captured`,
      );
    }
  }

  // Retire takes before anything is deleted, so a partial failure never frees a take number.
  const retiredTakes: RetiredTake[] = [];
  const retiring: Map<string, number[]> = new Map<string, number[]>();
  for (const item of selected.values()) {
    if (item.kind === "capture" && item.record.kind === "read" && item.record.status === "succeeded") {
      retiredTakes.push({ source: item.record.source, take: item.record.take });
      const key: string = sourceKey(item.record.source);
      retiring.set(key, [...(retiring.get(key) ?? []), item.record.take]);
    }
  }
  if (!dryRun) {
    for (const [key, takes] of retiring) {
      const retired: Result<readonly number[]> = await workspace.retireTakes(key, takes);
      if (retired.kind === "failed") {
        return commandFailure(COMMAND, retired.error, { correlationId: context.correlationId });
      }
    }
  }

  const items: WorkspaceItem[] = [...selected.values()].sort(
    (a: WorkspaceItem, b: WorkspaceItem): number => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
  );
  const outcome: CleanupReport = await workspace.remove(
    items.flatMap((item: WorkspaceItem): string[] => item.files.map((file: ManagedFile): string => file.path)),
    { dryRun },
  );
  refused.push(...outcome.rejected);

  // Unregistered leftovers stay; directories that end up empty go.
  const kept: KeptFile[] = [];
  for (const item of items) {
    if (item.directory === undefined) {
      continue;
    }
    const owned: Set<string> = new Set(item.files.map((file: ManagedFile): string => file.path));
    for (const file of await filesOnDisk(workspace.root, item.directory)) {
      if (!owned.has(file)) {
        kept.push({ path: file, reason: "not_managed" });
      }
    }
    if (!dryRun) {
      await removeEmptyDirectories(workspace.root, item.directory);
    }
  }
  if (kept.length > 0) {
    warnings.push(`kept ${kept.length} unregistered file(s) Cappy did not create; their directories stay`);
  }
  if (skipped.length > 0) {
    warnings.push(
      `skipped ${skipped.length} item(s) a running command may still be writing: ${skipped.map((entry: SkippedItem): string => entry.id).join(", ")}`,
    );
  }

  const removed: Set<string> = new Set(outcome.removed);
  const report: CleanReport = {
    dryRun,
    items: items.map((item: WorkspaceItem): CleanedItem => ({
      id: item.id,
      kind: item.kind,
      files: item.files.map((file: ManagedFile): string => file.path),
      bytes: item.files.reduce((total: number, file: ManagedFile): number => total + file.entry.bytes, 0),
    })),
    removed: outcome.removed,
    missing: outcome.missing,
    refused,
    kept,
    skipped,
    retiredTakes,
    bytesFreed: items
      .flatMap((item: WorkspaceItem): readonly ManagedFile[] => item.files)
      .reduce((total: number, file: ManagedFile): number => total + (removed.has(file.path) ? file.entry.bytes : 0), 0),
  };
  if (refused.length > 0) {
    return commandFailure(
      COMMAND,
      cappyError("CLEAN_INCOMPLETE", `${refused.length} target(s) were refused and left in place`, COMMAND, {
        details: { refused, removed: outcome.removed.length, dryRun },
        retryable: false,
      }),
      { correlationId: context.correlationId, warnings, data: report },
    );
  }
  return commandSuccess(COMMAND, report, { correlationId: context.correlationId, warnings });
}

/** Remove a directory tree's empty directories, deepest first; never a directory that still holds anything. */
async function removeEmptyDirectories(root: string, directory: string): Promise<void> {
  const walk = async (relative: string): Promise<void> => {
    const host: string = path.join(root, relative);
    const entries: Dirent[] | undefined = await readdir(host, { withFileTypes: true }).catch((): undefined => undefined);
    if (entries === undefined) {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await walk(`${relative}/${entry.name}`);
      }
    }
    await rmdir(host).catch((): undefined => undefined);
  };
  await walk(directory);
}
