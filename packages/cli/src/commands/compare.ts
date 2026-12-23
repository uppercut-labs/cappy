import { readFile } from "node:fs/promises";
import {
  type Artifact,
  type ArtifactManifest,
  type CappyError,
  type CaptureSource,
  type CommandResult,
  type ComparisonGates,
  type ComparisonManifest,
  type ComparisonStatus,
  type GateName,
  type LoadedConfig,
  type Result,
  type TimelineDiffEntry,
  type TimelineEvent,
  COMPARISON_MANIFEST_VERSION,
  cappyError,
  commandFailure,
  commandSuccess,
  comparisonManifestSchema,
  diffTimelines,
  err,
  evaluateGates,
  manifestSchema,
  newId,
  ok,
} from "@uppercut-labs/cappy-internal-core";
import {
  type ComparisonOutput,
  type ComparisonScores,
  DEFAULT_COMPARISON_FRAME_RATE,
  type MediaInfo,
  type Normalization,
  type ToolInfo,
  locateTool,
  probeMedia,
  produceComparison,
} from "@uppercut-labs/cappy-internal-media";
import { type FileDigest, type ManagedFile, ManagedWorkspace, hashFile } from "@uppercut-labs/cappy-internal-workspace";
import type { z } from "zod";
import type { CommandContext, CommandFlags } from "../context.js";
import { CommandLog, acquireRunLock } from "../log.js";
import { type VerificationCheck, canonicalJson, sourceKey } from "../manifest.js";
import { loadProjectConfig } from "../project.js";
import { roundMs } from "../timeline-clock.js";

const COMMAND = "compare" as const;
const CAPTURE_ID: RegExp = /^cap_[A-Za-z0-9-]+$/;

export type ComparedCapture = {
  readonly captureId: string;
  readonly take: number;
  readonly gameBuild?: string;
  readonly master: { readonly path: string; readonly sha256: string };
  readonly alignedStartMs: number;
};

type Alignment = { readonly event: string; readonly spanMs: number };
type ComparedFormat = Normalization & { readonly scaledB: boolean };
type ReportedWorstFrame = ComparisonOutput["worstFrames"][number];

export type CompareReport = {
  readonly comparisonId?: string;
  readonly status?: ComparisonStatus;
  readonly source: CaptureSource;
  readonly a: ComparedCapture;
  readonly b: ComparedCapture;
  readonly alignment: Alignment;
  readonly normalization?: ComparedFormat;
  readonly scores?: ComparisonScores;
  readonly gates: ComparisonGates;
  readonly failedGates?: readonly GateName[];
  readonly worstFrames?: readonly ReportedWorstFrame[];
  readonly timelineDiff: readonly TimelineDiffEntry[];
  readonly artifacts: readonly Artifact[];
  readonly manifest?: string;
  readonly log?: string;
};

/** One capture of the comparison: its verified master, and where its operation starts. */
type ComparisonSide = {
  readonly masterFile: string;
  readonly aligned: Aligned;
  /** How long the operation lasts on the master, as far as the master shows it. */
  readonly spanMs: number;
  readonly compared: ComparedCapture;
};

function usage(message: string, correlationId: string): CommandResult<CompareReport> {
  return commandFailure(
    COMMAND,
    cappyError("USAGE_INVALID", message, COMMAND, {
      details: { usage: "cappy compare <capture-a> <capture-b> [--min-ssim <score>]" },
      retryable: false,
    }),
    { correlationId },
  );
}

type ValidGates = { readonly ok: true; readonly value: ComparisonGates };
type InvalidGates = { readonly ok: false; readonly error: string };
export type ParsedGates = ValidGates | InvalidGates;

/** Read the gate flags (SPEC 11.8); each must be a valid number where one is expected. */
export function parseGates(flags: CommandFlags): ParsedGates {
  const score = (flag: string): number | undefined | string => {
    const raw: CommandFlags[string] = flags[flag];
    if (typeof raw !== "string") {
      return undefined;
    }
    const value: number = Number(raw);
    return raw.trim() !== "" && Number.isFinite(value) && value >= 0 && value <= 1
      ? value
      : `--${flag} needs a score from 0 to 1, not "${raw}"`;
  };
  const minSsim: string | number | undefined = score("min-ssim");
  const minFrameSsim: string | number | undefined = score("min-frame-ssim");
  const rawDrift: CommandFlags[string] = flags["max-drift-ms"];
  const drift: number | undefined = typeof rawDrift === "string" ? Number(rawDrift) : undefined;
  for (const problem of [minSsim, minFrameSsim]) {
    if (typeof problem === "string") {
      return { ok: false, error: problem };
    }
  }
  if (typeof rawDrift === "string" && (rawDrift.trim() === "" || drift === undefined || !Number.isFinite(drift) || drift < 0)) {
    return { ok: false, error: `--max-drift-ms needs a non-negative number of milliseconds, not "${rawDrift}"` };
  }
  return {
    ok: true,
    value: {
      ...(typeof minSsim === "number" ? { minSsim } : {}),
      ...(typeof minFrameSsim === "number" ? { minFrameSsim } : {}),
      ...(drift === undefined ? {} : { maxDriftMs: drift }),
      ...(flags["require-same-events"] === true ? { requireSameEvents: true } : {}),
    },
  };
}

/** Read a capture's manifest; only a successful capture of this workspace can be compared. */
async function loadCapture(workspace: ManagedWorkspace, id: string): Promise<Result<ArtifactManifest>> {
  const file: ManagedFile | undefined = CAPTURE_ID.test(id) ? workspace.managed(`captures/${id}/manifest.json`) : undefined;
  if (file === undefined) {
    return err(
      cappyError("CAPTURE_NOT_FOUND", `no capture ${id} in ${workspace.root}`, COMMAND, { details: { captureId: id }, retryable: false }),
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file.hostPath, "utf8"));
  } catch (cause) {
    return err(
      cappyError("COMPARE_INPUT_INVALID", `capture ${id} has an unreadable manifest`, COMMAND, {
        details: { captureId: id, cause: String(cause) },
        retryable: false,
      }),
    );
  }
  const parsed: z.ZodSafeParseResult<ArtifactManifest> = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    return err(
      cappyError("COMPARE_INPUT_INVALID", `capture ${id} has an invalid manifest`, COMMAND, {
        details: { captureId: id, reason: parsed.error.message },
        retryable: false,
      }),
    );
  }
  if (parsed.data.status !== "succeeded") {
    return err(
      cappyError("COMPARE_INCOMPATIBLE", `capture ${id} is ${parsed.data.status}; only successful captures can be compared`, COMMAND, {
        details: { captureId: id, status: parsed.data.status },
        retryable: false,
      }),
    );
  }
  return ok(parsed.data);
}

type Aligned = {
  readonly event: string;
  readonly startMs: number;
  readonly operationMs: number;
  readonly timeline: readonly TimelineEvent[];
};

/** Find a capture's operation start and length on its master clock. */
function alignmentOf(manifest: ArtifactManifest): Result<Aligned> {
  const label: "SCENARIO" | "REPLAY" = manifest.identity.source.kind === "scenario" ? "SCENARIO" : "REPLAY";
  const timeline: ArtifactManifest["timing"]["timeline"] = manifest.timing.timeline;
  const invalid = (message: string): Result<never> =>
    err(
      cappyError("COMPARE_INPUT_INVALID", `capture ${manifest.identity.captureId} ${message}`, COMMAND, {
        details: { captureId: manifest.identity.captureId },
        retryable: false,
      }),
    );
  if (!Array.isArray(timeline)) {
    return invalid("references an external timeline, which comparison does not read");
  }
  const started: TimelineEvent | undefined = timeline.find(
    (event: TimelineEvent): boolean => event.source === "cappy" && event.type === `${label}_STARTED`,
  );
  const completed: TimelineEvent | undefined = timeline.find(
    (event: TimelineEvent): boolean => event.source === "cappy" && event.type === `${label}_COMPLETED`,
  );
  if (started === undefined || completed === undefined) {
    return invalid(`has no ${label}_STARTED/${label}_COMPLETED events to align on`);
  }
  return ok({ event: `${label}_STARTED`, startMs: started.t, operationMs: completed.t - started.t, timeline });
}

function masterOf(manifest: ArtifactManifest): Artifact | undefined {
  return manifest.artifacts.find((artifact: Artifact): boolean => artifact.role === "master");
}

/** Verify a capture's master and find where its operation is on it. */
async function readSide(workspace: ManagedWorkspace, manifest: ArtifactManifest): Promise<Result<ComparisonSide>> {
  const id: string = manifest.identity.captureId;
  const master: Artifact | undefined = masterOf(manifest);
  const file: ManagedFile | undefined = master === undefined ? undefined : workspace.managed(master.path);
  const digest: FileDigest | undefined = file === undefined ? undefined : await hashFile(file.hostPath).catch((): undefined => undefined);
  if (master === undefined || file === undefined || digest?.sha256 !== master.sha256 || digest.bytes !== master.bytes) {
    return err(
      cappyError("COMPARE_INPUT_INVALID", `capture ${id}'s master is missing or no longer matches its manifest`, COMMAND, {
        details: { captureId: id, path: master?.path },
        retryable: false,
      }),
    );
  }
  const aligned: Result<Aligned> = alignmentOf(manifest);
  if (!aligned.ok) {
    return aligned;
  }
  const { startMs, operationMs }: Aligned = aligned.value;
  return ok({
    masterFile: file.hostPath,
    aligned: aligned.value,
    spanMs: Math.min(operationMs, master.durationMs === undefined ? Number.POSITIVE_INFINITY : master.durationMs - startMs),
    compared: {
      captureId: id,
      take: manifest.identity.take,
      ...(manifest.build.gameBuild === undefined ? {} : { gameBuild: manifest.build.gameBuild }),
      master: { path: master.path, sha256: master.sha256 },
      alignedStartMs: startMs,
    },
  });
}

/** The presentation a capture asked for, as text that is equal when the presentation is. */
function presentationOf(manifest: ArtifactManifest): string {
  return canonicalJson(manifest.identity.presentation ?? {});
}

/**
 * Compare two successful captures of the same source (SPEC 11.8): align them
 * on the operation start, normalize B to A, score every frame, and write a
 * triptych, per-frame scores, and a comparison manifest under
 * `comparisons/<comparison-id>/`.
 */
export async function compare(context: CommandContext): Promise<CommandResult<CompareReport>> {
  const { correlationId }: CommandContext = context;
  const [idA, idB, ...extra]: readonly string[] = context.positionals;
  if (idA === undefined || idB === undefined || extra.length > 0) {
    return usage("compare takes exactly two capture IDs", correlationId);
  }
  if (idA === idB) {
    return usage("compare needs two different captures", correlationId);
  }
  const parsedGates: ParsedGates = parseGates(context.flags);
  if (!parsedGates.ok) {
    return usage(parsedGates.error, correlationId);
  }
  const gates: ComparisonGates = parsedGates.value;

  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (!loaded.ok) {
    return commandFailure(COMMAND, loaded.error, { correlationId });
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const opened: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config });
  if (!opened.ok) {
    return commandFailure(COMMAND, opened.error, { correlationId });
  }
  const workspace: ManagedWorkspace = opened.value;

  // Eligibility, before any media work.
  const manifestA: Result<ArtifactManifest> = await loadCapture(workspace, idA);
  if (!manifestA.ok) {
    return commandFailure(COMMAND, manifestA.error, { correlationId });
  }
  const manifestB: Result<ArtifactManifest> = await loadCapture(workspace, idB);
  if (!manifestB.ok) {
    return commandFailure(COMMAND, manifestB.error, { correlationId });
  }
  const source: CaptureSource = manifestA.value.identity.source;
  const sourceB: CaptureSource = manifestB.value.identity.source;
  if (sourceKey(source) !== sourceKey(sourceB)) {
    return commandFailure(
      COMMAND,
      cappyError(
        "COMPARE_INCOMPATIBLE",
        "the captures have different sources; compare captures of the same scenario and parameters, or of the same replayed session",
        COMMAND,
        {
          details: { a: source, b: sourceB },
          retryable: false,
        },
      ),
      { correlationId },
    );
  }
  const sideA: Result<ComparisonSide> = await readSide(workspace, manifestA.value);
  if (!sideA.ok) {
    return commandFailure(COMMAND, sideA.error, { correlationId });
  }
  const sideB: Result<ComparisonSide> = await readSide(workspace, manifestB.value);
  if (!sideB.ok) {
    return commandFailure(COMMAND, sideB.error, { correlationId });
  }
  const { compared: a, aligned: alignedA }: ComparisonSide = sideA.value;
  const { compared: b, aligned: alignedB }: ComparisonSide = sideB.value;
  const spanMs: number = roundMs(Math.min(sideA.value.spanMs, sideB.value.spanMs));
  const alignment: Alignment = { event: alignedA.event, spanMs };
  const timelineDiff: TimelineDiffEntry[] = diffTimelines(alignedA.timeline, alignedA.startMs, alignedB.timeline, alignedB.startMs);
  const report = (extra: Partial<CompareReport> = {}): CompareReport => ({
    source,
    a,
    b,
    alignment,
    gates,
    timelineDiff,
    artifacts: [],
    ...extra,
  });
  if (!(spanMs > 0)) {
    return commandFailure(
      COMMAND,
      cappyError("COMPARE_INPUT_INVALID", "the captures have no overlapping span to compare after alignment", COMMAND, {
        details: { spanMs },
        retryable: false,
      }),
      { correlationId, data: report() },
    );
  }
  const warnings: string[] = [];
  const presentationA: string = presentationOf(manifestA.value);
  const presentationB: string = presentationOf(manifestB.value);
  if (presentationA !== presentationB) {
    warnings.push(
      `the captures were made with different presentation (A ${presentationA}, B ${presentationB}), so their frames and timings are not expected to match`,
    );
  }
  for (const entry of timelineDiff.filter((difference: TimelineDiffEntry): boolean => difference.countA !== difference.countB)) {
    warnings.push(`timeline differs: ${entry.type} occurs ${entry.countA} time(s) in A and ${entry.countB} in B`);
  }
  if (a.gameBuild === b.gameBuild) {
    warnings.push(
      a.gameBuild === undefined
        ? "neither capture reports a game build, so this may not compare two builds"
        : `both captures report game build "${a.gameBuild}"`,
    );
  }

  const locatedFfmpeg: Result<ToolInfo> = await locateTool("ffmpeg", config.tools, { projectDir, env: context.env });
  if (!locatedFfmpeg.ok) {
    return commandFailure(COMMAND, locatedFfmpeg.error, { correlationId, warnings, data: report() });
  }
  const locatedFfprobe: Result<ToolInfo> = await locateTool("ffprobe", config.tools, { projectDir, env: context.env });
  if (!locatedFfprobe.ok) {
    return commandFailure(COMMAND, locatedFfprobe.error, { correlationId, warnings, data: report() });
  }
  const ffmpeg: ToolInfo = locatedFfmpeg.value;
  const ffprobe: ToolInfo = locatedFfprobe.value;

  // Media work: from here on, every outcome is recorded in a comparison manifest.
  const comparisonId: string = newId("cmp");
  const directory: string = `comparisons/${comparisonId}`;
  const createdAt: string = new Date().toISOString();
  const log: CommandLog = new CommandLog(correlationId);
  log.record("command.started", { command: COMMAND, a: a.captureId, b: b.captureId });
  const release: () => Promise<void> = await acquireRunLock(workspace, correlationId);
  const checks: VerificationCheck[] = [
    { name: "captures.eligible", passed: true },
    { name: "masters.verified", passed: true },
  ];
  const artifacts: Artifact[] = [];
  let normalization: ComparedFormat | undefined;
  let scores: ComparisonScores | undefined;
  let worstFrames: CompareReport["worstFrames"];
  let failedGates: GateName[] | undefined;

  const finish = async (status: ComparisonStatus, error?: CappyError): Promise<CommandResult<CompareReport>> => {
    const manifest: ComparisonManifest = {
      comparisonVersion: COMPARISON_MANIFEST_VERSION,
      status,
      identity: { comparisonId, project: { id: config.project.id, name: config.project.name }, source, correlationId },
      createdAt,
      a,
      b,
      alignment,
      ...(normalization === undefined ? {} : { normalization }),
      ...(scores === undefined ? {} : { scores }),
      gates,
      ...(failedGates === undefined ? {} : { failedGates: [...failedGates] }),
      ...(worstFrames === undefined ? {} : { worstFrames: [...worstFrames] }),
      timelineDiff,
      artifacts,
      tooling: { ffmpeg: { version: ffmpeg.version }, ffprobe: { version: ffprobe.version } },
      result: { warnings, checks, ...(error === undefined ? {} : { error: { code: error.code, message: error.message } }) },
    };
    const parsed: z.ZodSafeParseResult<ComparisonManifest> = comparisonManifestSchema.safeParse(manifest);
    let manifestPath: string | undefined;
    let writeError: CappyError | undefined;
    if (parsed.success) {
      const written: Result<ManagedFile> = await workspace.writeManaged(
        `${directory}/manifest.json`,
        `${JSON.stringify(parsed.data, null, 2)}\n`,
        {
          role: "manifest",
        },
      );
      if (written.ok) {
        manifestPath = written.value.path;
      } else {
        writeError = written.error;
      }
    }
    log.record(`comparison.${status}`, { comparisonId, ...(error === undefined ? {} : { code: error.code }) });
    await log.flush(workspace);
    await release();
    const data: CompareReport = report({
      comparisonId,
      status,
      ...(normalization === undefined ? {} : { normalization }),
      ...(scores === undefined ? {} : { scores }),
      ...(failedGates === undefined ? {} : { failedGates }),
      ...(worstFrames === undefined ? {} : { worstFrames }),
      artifacts,
      ...(manifestPath === undefined ? {} : { manifest: manifestPath }),
      log: log.path,
    });
    if (!parsed.success) {
      return commandFailure(
        COMMAND,
        cappyError("MANIFEST_INVALID", "comparison manifest failed validation", COMMAND, { details: { reason: parsed.error.message } }),
        {
          correlationId,
          warnings,
          data,
        },
      );
    }
    if (error !== undefined || writeError !== undefined) {
      return commandFailure(COMMAND, error ?? writeError ?? cappyError("INTERNAL_ERROR", "comparison failed", COMMAND), {
        correlationId,
        warnings,
        data,
      });
    }
    if (status === "regressed") {
      return commandFailure(
        COMMAND,
        cappyError(
          "COMPARISON_REGRESSED",
          `the comparison failed ${failedGates?.length ?? 0} gate(s): ${(failedGates ?? []).join(", ")}`,
          COMMAND,
          {
            details: { failedGates, gates, ssim: scores?.ssim, manifest: manifestPath },
            retryable: false,
          },
        ),
        { correlationId, warnings, data },
      );
    }
    return commandSuccess(COMMAND, data, { correlationId, warnings });
  };

  try {
    const [probeA, probeB]: readonly [Result<MediaInfo>, Result<MediaInfo>] = await Promise.all([
      probeMedia(ffprobe.path, sideA.value.masterFile, { timeoutMs: config.timeouts.processMs }),
      probeMedia(ffprobe.path, sideB.value.masterFile, { timeoutMs: config.timeouts.processMs }),
    ]);
    const refuseMasters = (error: CappyError): Promise<CommandResult<CompareReport>> => {
      checks.push({ name: "masters.probe", passed: false });
      return finish("failed", error);
    };
    if (!probeA.ok) {
      return await refuseMasters(probeA.error);
    }
    if (!probeB.ok) {
      return await refuseMasters(probeB.error);
    }
    const width: number | undefined = probeA.value.width;
    const height: number | undefined = probeA.value.height;
    if (width === undefined || height === undefined) {
      return await refuseMasters(cappyError("MEDIA_PROBE_FAILED", `capture ${a.captureId}'s master reports no video size`, COMMAND));
    }
    checks.push({ name: "masters.probe", passed: true });
    normalization = {
      width,
      height,
      frameRate: probeA.value.frameRate ?? DEFAULT_COMPARISON_FRAME_RATE,
      scaledB: probeB.value.width !== width || probeB.value.height !== height,
    };
    log.record("comparison.aligned", { ...alignment, ...normalization });

    const produced: Result<ComparisonOutput> = await produceComparison(
      { path: sideA.value.masterFile, startMs: a.alignedStartMs },
      { path: sideB.value.masterFile, startMs: b.alignedStartMs },
      spanMs,
      normalization,
      workspace,
      directory,
      { ffmpeg, ffprobe: ffprobe.path, timeoutMs: config.timeouts.processMs },
    );
    if (!produced.ok) {
      checks.push({ name: "comparison.media", passed: false, detail: produced.error.message });
      return await finish("failed", produced.error);
    }
    const { media: _media, ...triptych }: ComparisonOutput["triptych"] = produced.value.triptych;
    artifacts.push(triptych, produced.value.framesFile, ...produced.value.stills);
    scores = produced.value.scores;
    worstFrames = produced.value.worstFrames;
    checks.push({ name: "comparison.media", passed: true, detail: `${scores.frames} frame(s)` });
    failedGates = evaluateGates(gates, scores, timelineDiff);
    return await finish(failedGates.length > 0 ? "regressed" : "succeeded");
  } catch (cause) {
    await log.flush(workspace).catch((): undefined => undefined);
    await release();
    throw cause;
  }
}
