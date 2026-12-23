import { errorCode } from "@uppercut-labs/cappy-internal-core";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { REGISTRY_FILENAME } from "./paths.js";

const isoTimestamp: z.ZodISODateTime = z.iso.datetime({ offset: true });
const sha256: z.ZodString = z.string().regex(/^[a-f0-9]{64}$/);

/** A file Cappy created inside the managed root and may later delete. */
export const managedEntrySchema = z.strictObject({
  ownership: z.literal("managed"),
  sha256,
  bytes: z.int().nonnegative(),
  createdAt: isoTimestamp,
  role: z.string().min(1).optional(),
});
export type ManagedEntry = z.output<typeof managedEntrySchema>;

/** A file Cappy references but never deletes. */
export const referenceEntrySchema = z.strictObject({
  ownership: z.enum(["imported", "external"]),
  referencedAt: isoTimestamp,
  role: z.string().min(1).optional(),
  sha256: sha256.optional(),
  bytes: z.int().nonnegative().optional(),
});
export type ReferenceEntry = z.output<typeof referenceEntrySchema>;

export const REGISTRY_SCHEMA_VERSION = 2 as const;

/** A registry as it is stored, in either version. */
const storedRegistrySchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(REGISTRY_SCHEMA_VERSION)]),
  workspaceId: z.string().min(1),
  createdAt: isoTimestamp,
  /** Keyed by normalized path relative to the managed root. */
  managed: z.record(z.string(), managedEntrySchema),
  /** Keyed by absolute host path. */
  references: z.record(z.string(), referenceEntrySchema),
  /** Take numbers retired by cleanup, keyed by take group; never reissued. */
  retiredTakes: z.record(z.string(), z.array(z.int().positive())).default({}),
});
type StoredRegistry = z.output<typeof storedRegistrySchema>;
type CurrentRegistry = Omit<StoredRegistry, "schemaVersion"> & { schemaVersion: number };

/**
 * Version 2 adds `retiredTakes`. A version 1 registry reads as having none
 * and is written as version 2 on its next change.
 */
export const registrySchema = storedRegistrySchema.transform((registry: StoredRegistry): CurrentRegistry => ({
  ...registry,
  schemaVersion: REGISTRY_SCHEMA_VERSION,
}));
export type Registry = z.output<typeof registrySchema>;

export function emptyRegistry(now: string): Registry {
  return {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    workspaceId: `ws_${randomUUID()}`,
    createdAt: now,
    managed: {},
    references: {},
    retiredTakes: {},
  };
}

export function registryPath(root: string): string {
  return path.join(root, REGISTRY_FILENAME);
}

type MissingRegistry = { kind: "missing" };
type InvalidRegistry = { kind: "invalid"; reason: string };
type FoundRegistry = { kind: "ok"; registry: Registry };
export type RegistryRead = MissingRegistry | InvalidRegistry | FoundRegistry;

/**
 * Windows reports a file that another process is replacing or reading as
 * EPERM, EACCES, or EBUSY for a moment; those are retried briefly before
 * being treated as real failures.
 */
const TRANSIENT: ReadonlySet<string> = new Set<string>(["EPERM", "EACCES", "EBUSY"]);

export async function retryTransient<T>(operation: () => Promise<T>, attempts: number = 40): Promise<T> {
  for (let attempt: number = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (cause) {
      if (attempt >= attempts || !TRANSIENT.has(errorCode(cause) ?? "")) {
        throw cause;
      }
      await delay(10 + Math.random() * 15);
    }
  }
}

export async function readRegistry(root: string): Promise<RegistryRead> {
  let text: string;
  try {
    text = await retryTransient((): Promise<string> => readFile(registryPath(root), "utf8"));
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") {
      return { kind: "missing" };
    }
    throw cause;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return { kind: "invalid", reason: cause instanceof Error ? cause.message : String(cause) };
  }
  const parsed: z.ZodSafeParseResult<Registry> = registrySchema.safeParse(raw);
  return parsed.success ? { kind: "ok", registry: parsed.data } : { kind: "invalid", reason: parsed.error.message };
}

/** Replace the registry atomically: write a sibling temp file, then rename. */
export async function writeRegistry(root: string, registry: Registry): Promise<void> {
  const target: string = registryPath(root);
  const temp: string = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(registry, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await retryTransient((): Promise<void> => rename(temp, target));
}
