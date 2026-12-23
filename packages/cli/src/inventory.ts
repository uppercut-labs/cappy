import type { Dirent, Stats } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { type CaptureSource, captureSourceSchema } from "@uppercut-labs/cappy-internal-core";
import type { ManagedFile, ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";
import { z } from "zod";

/** The units `cappy clean` selects (SPEC 11.7). */
export type ItemKind = "capture" | "session" | "comparison" | "log";

type AbsentRecord = { readonly kind: "none" };
type UnreadableRecord = { readonly kind: "unreadable" };

type ReadCaptureRecord = {
  readonly kind: "read";
  readonly status: "succeeded" | "failed" | "cancelled";
  readonly source: CaptureSource;
  readonly take: number;
  readonly sessionId: string;
  readonly startedAt: string;
};

type ReadSessionRecord = {
  readonly kind: "read";
  readonly status: "active" | "completed" | "failed" | "cancelled";
  readonly origin: "scenario" | "freeform";
  readonly startedAt: string;
  readonly correlationId: string;
};

type ReadComparisonRecord = {
  readonly kind: "read";
  readonly status: "succeeded" | "regressed" | "failed";
  readonly createdAt: string;
};

/** What a capture's manifest says, read loosely so a newer or damaged manifest is still recognized. */
export type CaptureRecord = AbsentRecord | UnreadableRecord | ReadCaptureRecord;
export type SessionRecord = AbsentRecord | UnreadableRecord | ReadSessionRecord;
export type ComparisonRecord = AbsentRecord | UnreadableRecord | ReadComparisonRecord;

type ItemBase = {
  readonly id: string;
  /** Root-relative directory of a capture or session; logs have none. */
  readonly directory?: string;
  /** Managed files that belong to the item. */
  readonly files: readonly ManagedFile[];
  /** When Cappy created the item, for `--older-than`. */
  readonly createdAt: Date;
};

type CaptureItem = ItemBase & { readonly kind: "capture"; readonly directory: string; readonly record: CaptureRecord };
type SessionItem = ItemBase & { readonly kind: "session"; readonly directory: string; readonly record: SessionRecord };
type ComparisonItem = ItemBase & { readonly kind: "comparison"; readonly directory: string; readonly record: ComparisonRecord };
type LogItem = ItemBase & { readonly kind: "log" };
export type WorkspaceItem = CaptureItem | SessionItem | ComparisonItem | LogItem;

const isoTimestamp: z.ZodISODateTime = z.iso.datetime({ offset: true });

const captureManifest = z.object({
  status: z.enum(["succeeded", "failed", "cancelled"]),
  identity: z.object({ take: z.int().positive(), source: captureSourceSchema, sessionId: z.string().min(1) }),
  timing: z.object({ startedAt: isoTimestamp }),
});

const comparisonManifest = z.object({
  status: z.enum(["succeeded", "regressed", "failed"]),
  createdAt: isoTimestamp,
});

type SessionMetadata = Omit<ReadSessionRecord, "kind">;

const sessionStatus = z.enum(["active", "completed", "failed", "cancelled"]);
const sessionOrigin = z.enum(["scenario", "freeform"]);
const sessionMetadataBase = { startedAt: isoTimestamp, correlationId: z.string().min(1) };
const sessionMetadataV2 = z.object({
  ...sessionMetadataBase,
  state: z.object({ kind: sessionStatus }),
  origin: z.object({ kind: sessionOrigin }),
});

/** A session's metadata, from the file of any version so far. */
const sessionMetadata: z.ZodType<SessionMetadata> = z.union([
  z.object({ ...sessionMetadataBase, status: sessionStatus, origin: sessionOrigin }),
  sessionMetadataV2.transform(({ state, origin, ...rest }: z.output<typeof sessionMetadataV2>): SessionMetadata => ({
    ...rest,
    status: state.kind,
    origin: origin.kind,
  })),
]);

type ReadDocument<T> = { readonly kind: "read"; readonly document: T };

/** Read one of Cappy's JSON documents, as far as `schema` describes it. */
async function readDocument<T>(
  file: ManagedFile | undefined,
  schema: z.ZodType<T>,
): Promise<AbsentRecord | UnreadableRecord | ReadDocument<T>> {
  if (file === undefined) {
    return { kind: "none" };
  }
  try {
    const raw: unknown = JSON.parse(await readFile(file.hostPath, "utf8"));
    const parsed: z.ZodSafeParseResult<T> = schema.safeParse(raw);
    return parsed.success ? { kind: "read", document: parsed.data } : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}

const ITEM_PREFIX = { captures: "cap", sessions: "ses", comparisons: "cmp" } as const;
const UUID: string = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Item directories under an area: those on disk plus those the registry
 * still lists. Only names Cappy itself generates (`cap_<uuid>` and so on)
 * are items, so a folder someone else put there is never selected.
 */
async function itemIds(workspace: ManagedWorkspace, area: keyof typeof ITEM_PREFIX): Promise<string[]> {
  const shaped: RegExp = new RegExp(`^${ITEM_PREFIX[area]}_${UUID}$`);
  const ids: Set<string> = new Set<string>();
  const entries: Dirent[] = await readdir(workspace.area(area), { withFileTypes: true }).catch((): Dirent[] => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      ids.add(entry.name);
    }
  }
  for (const file of workspace.listManaged(`${area}/`)) {
    const id: string | undefined = file.path.split("/")[1];
    if (id !== undefined && file.path.split("/").length > 2) {
      ids.add(id);
    }
  }
  return [...ids].filter((id: string): boolean => shaped.test(id)).sort();
}

/** Earliest registry creation time among the files, else the directory's modification time. */
async function fallbackCreatedAt(workspace: ManagedWorkspace, files: readonly ManagedFile[], directory?: string): Promise<Date> {
  const times: number[] = files
    .map((file: ManagedFile): number => Date.parse(file.entry.createdAt))
    .filter((time: number): boolean => !Number.isNaN(time));
  if (times.length > 0) {
    return new Date(Math.min(...times));
  }
  if (directory !== undefined) {
    const stats: Stats | undefined = await lstat(path.join(workspace.root, directory)).catch((): undefined => undefined);
    if (stats !== undefined) {
      return stats.mtime;
    }
  }
  return new Date();
}

async function readCapture(file: ManagedFile | undefined): Promise<CaptureRecord> {
  const read: AbsentRecord | UnreadableRecord | ReadDocument<z.output<typeof captureManifest>> = await readDocument(file, captureManifest);
  if (read.kind !== "read") {
    return read;
  }
  const { status, identity, timing }: z.output<typeof captureManifest> = read.document;
  return {
    kind: "read",
    status,
    source: identity.source,
    take: identity.take,
    sessionId: identity.sessionId,
    startedAt: timing.startedAt,
  };
}

async function readSession(file: ManagedFile | undefined): Promise<SessionRecord> {
  const read: AbsentRecord | UnreadableRecord | ReadDocument<SessionMetadata> = await readDocument(file, sessionMetadata);
  return read.kind === "read" ? { kind: "read", ...read.document } : read;
}

async function readComparison(file: ManagedFile | undefined): Promise<ComparisonRecord> {
  const read: AbsentRecord | UnreadableRecord | ReadDocument<z.output<typeof comparisonManifest>> = await readDocument(
    file,
    comparisonManifest,
  );
  return read.kind === "read" ? { kind: "read", ...read.document } : read;
}

/** Every capture, session, comparison, and command log in the workspace. */
export async function readInventory(workspace: ManagedWorkspace): Promise<WorkspaceItem[]> {
  const items: WorkspaceItem[] = [];
  for (const id of await itemIds(workspace, "captures")) {
    const directory: string = `captures/${id}`;
    const files: readonly ManagedFile[] = workspace.listManaged(`${directory}/`);
    const record: CaptureRecord = await readCapture(workspace.managed(`${directory}/manifest.json`));
    const createdAt: Date = record.kind === "read" ? new Date(record.startedAt) : await fallbackCreatedAt(workspace, files, directory);
    items.push({ id, kind: "capture", directory, files, createdAt, record });
  }
  for (const id of await itemIds(workspace, "sessions")) {
    const directory: string = `sessions/${id}`;
    const files: readonly ManagedFile[] = workspace.listManaged(`${directory}/`);
    const record: SessionRecord = await readSession(workspace.managed(`${directory}/session.json`));
    const createdAt: Date = record.kind === "read" ? new Date(record.startedAt) : await fallbackCreatedAt(workspace, files, directory);
    items.push({ id, kind: "session", directory, files, createdAt, record });
  }
  for (const id of await itemIds(workspace, "comparisons")) {
    const directory: string = `comparisons/${id}`;
    const files: readonly ManagedFile[] = workspace.listManaged(`${directory}/`);
    const record: ComparisonRecord = await readComparison(workspace.managed(`${directory}/manifest.json`));
    const createdAt: Date = record.kind === "read" ? new Date(record.createdAt) : await fallbackCreatedAt(workspace, files, directory);
    items.push({ id, kind: "comparison", directory, files, createdAt, record });
  }
  for (const file of workspace.listManaged("logs/")) {
    const name: string = file.path.slice("logs/".length);
    if (name.endsWith(".jsonl") && !name.includes("/")) {
      items.push({
        id: name.slice(0, -".jsonl".length),
        kind: "log",
        files: [file],
        createdAt: await fallbackCreatedAt(workspace, [file]),
      });
    }
  }
  return items;
}

/**
 * Files on disk under a directory, without following links; links are listed
 * but not entered. Callers first confirm the directory itself is not reached
 * through a link (`ManagedWorkspace.linkedDirectoryReason`).
 */
export async function filesOnDisk(root: string, directory: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries: Dirent[] = await readdir(path.join(root, relative), { withFileTypes: true }).catch((): Dirent[] => []);
    for (const entry of entries) {
      const child: string = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(child);
      } else {
        found.push(child);
      }
    }
  };
  await walk(directory);
  return found.sort();
}
