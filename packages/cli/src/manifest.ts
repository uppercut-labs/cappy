import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  type ArtifactManifest,
  type CapturePreset,
  type CaptureSource,
  type Result,
  cappyError,
  err,
  manifestSchema,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import type { ManagedFile, ManagedWorkspace } from "@uppercut-labs/cappy-internal-workspace";

/** One verification of a capture, as its manifest lists it. */
export type VerificationCheck = ArtifactManifest["result"]["checks"][number];

/** JSON with object keys sorted, so equal values serialize identically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const fields: [string, unknown][] = Object.entries(value);
    const entries: [string, unknown][] = fields
      .filter(([, item]: [string, unknown]): boolean => item !== undefined)
      .sort(([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]: [string, unknown]): string => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Stable SHA-256 of a capture preset's effective configuration. */
export function presetFingerprint(preset: CapturePreset): string {
  return createHash("sha256").update(canonicalJson(preset)).digest("hex");
}

/** Groups captures of the same intended moment for take numbering. */
export function sourceKey(source: CaptureSource): string {
  return source.kind === "scenario" ? `scenario:${source.scenarioId}:${canonicalJson(source.parameters)}` : `replay:${source.sessionId}`;
}

type ParsedManifest = ReturnType<typeof manifestSchema.safeParse>;

async function readManifest(file: ManagedFile): Promise<ArtifactManifest | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(file.hostPath, "utf8"));
    const parsed: ParsedManifest = manifestSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Successful manifests in this workspace. Unreadable or invalid manifests are ignored. */
export async function successfulManifests(workspace: ManagedWorkspace): Promise<ArtifactManifest[]> {
  const files: ManagedFile[] = workspace
    .listManaged("captures/")
    .filter((file: ManagedFile): boolean => file.path.endsWith("/manifest.json"));
  const manifests: (ArtifactManifest | undefined)[] = await Promise.all(files.map(readManifest));
  return manifests.filter((manifest: ArtifactManifest | undefined): manifest is ArtifactManifest => manifest?.status === "succeeded");
}

/** The next take number for a source: one past the highest successful or retired take. */
export async function nextTake(workspace: ManagedWorkspace, source: CaptureSource): Promise<number> {
  const key: string = sourceKey(source);
  const takes: number[] = (await successfulManifests(workspace))
    .filter((manifest: ArtifactManifest): boolean => sourceKey(manifest.identity.source) === key)
    .map((manifest: ArtifactManifest): number => manifest.identity.take);
  return Math.max(0, ...takes, ...(await workspace.retiredTakes(key))) + 1;
}

/**
 * Validate and write `captures/<id>/manifest.json`. The manifest is refused
 * if it fails schema validation or contains any supplied secret value.
 */
export async function writeManifest(
  workspace: ManagedWorkspace,
  directory: string,
  manifest: ArtifactManifest,
  secrets: readonly string[],
): Promise<Result<ArtifactManifest>> {
  const parsed: ParsedManifest = manifestSchema.safeParse(manifest);
  if (!parsed.success) {
    return err(
      cappyError("MANIFEST_INVALID", "capture manifest failed validation", "manifest", { details: { reason: parsed.error.message } }),
    );
  }
  const text: string = `${JSON.stringify(parsed.data, null, 2)}\n`;
  if (secrets.some((secret: string): boolean => secret.length > 0 && text.includes(secret))) {
    return err(cappyError("MANIFEST_INVALID", "refusing to write a manifest that contains a secret value", "manifest"));
  }
  const written: Result<ManagedFile> = await workspace.writeManaged(`${directory}/manifest.json`, text, { role: "manifest" });
  return written.kind === "succeeded" ? ok(parsed.data) : written;
}
