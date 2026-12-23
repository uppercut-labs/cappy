import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BASE_BUILD,
  type CommandResult,
  type ErrorCode,
  cappyError,
  commandFailure,
  commandSuccess,
  exitCodeFor,
  loadConfig,
  newCorrelationId,
  selectBuild,
} from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";
import { selectPreset } from "../capture.js";
import type { CommandContext } from "../context.js";
import { type ReplayReport, replay } from "./replay.js";
import { type RunReport, run } from "./run.js";

const COMMAND = "batch" as const;
export const BATCH_VERSION = 1 as const;

const parameterValue = z.union([z.string(), z.number(), z.boolean()]);

const jobSchema = z
  .strictObject({
    /** A label for the summary. */
    name: z.string().min(1).max(128).optional(),
    /** An authored scenario to capture, as `cappy run`. */
    scenario: z.string().min(1).optional(),
    /** A stored session to capture as a replay, as `cappy replay`. */
    session: z.string().regex(/^ses_/, "use a session ID (ses_…)").optional(),
    params: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), parameterValue).default({}),
    preset: z.string().min(1).optional(),
    build: z.string().min(1).optional(),
  })
  .refine((job) => (job.scenario === undefined) !== (job.session === undefined), { message: "give exactly one of scenario or session" })
  .refine((job) => job.session === undefined || Object.keys(job.params).length === 0, {
    message: "params apply to scenarios, not replays",
    path: ["params"],
  });

/** A batch file: a list of capture jobs, or an object holding one. */
export const batchFileSchema = z.union([
  z.array(jobSchema).min(1),
  z.strictObject({
    batchVersion: z.literal(BATCH_VERSION).optional(),
    /** Run every job even when one fails; `--keep-going` sets this too. */
    continueOnFailure: z.boolean().default(false),
    /** Fields every job gets unless it sets its own; `params` are merged. */
    defaults: z
      .strictObject({
        params: z.record(z.string(), parameterValue).default({}),
        preset: z.string().min(1).optional(),
        build: z.string().min(1).optional(),
      })
      .default({ params: {} }),
    jobs: z.array(jobSchema).min(1),
  }),
]);

export type BatchJob = z.output<typeof jobSchema>;

export type BatchJobReport = {
  readonly index: number;
  readonly name?: string;
  readonly kind: "scenario" | "replay";
  readonly scenario?: string;
  readonly session?: string;
  readonly params: Readonly<Record<string, string | number | boolean>>;
  readonly preset?: string;
  readonly build?: string;
  readonly status: "succeeded" | "failed" | "cancelled" | "skipped";
  readonly exitCode?: number;
  readonly captureId?: string;
  readonly take?: number;
  readonly manifest?: string;
  readonly error?: { readonly code: ErrorCode; readonly message: string };
  readonly warnings?: readonly string[];
};

export type BatchReport = {
  readonly batchVersion: typeof BATCH_VERSION;
  readonly file: string;
  readonly continueOnFailure: boolean;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly counts: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly skipped: number;
  };
  readonly jobs: readonly BatchJobReport[];
  /** Where `--out` wrote this summary. */
  readonly out?: string;
};

function usage(message: string, correlationId: string, details: Record<string, unknown> = {}): CommandResult<BatchReport> {
  return commandFailure(
    COMMAND,
    cappyError("BATCH_INVALID", message, COMMAND, {
      details: { usage: "cappy batch <file.json> [--keep-going] [--out <path>]", ...details },
      retryable: false,
    }),
    { correlationId },
  );
}

/** The scenario parameter flags (`key=value`) for a job. */
function parameterFlags(params: Readonly<Record<string, string | number | boolean>>): string[] {
  return Object.entries(params).map(([key, value]) => `${key}=${String(value)}`);
}

/**
 * Run a list of captures one after another (scenarios as `cappy run`,
 * sessions as `cappy replay`), each with its own params, preset, and build.
 * Every job is the standalone command, so each capture is an ordinary item.
 * The batch stops at the first failed job unless `--keep-going` or the
 * file's `continueOnFailure` is set; a cancelled job always stops it.
 */
export async function batch(context: CommandContext): Promise<CommandResult<BatchReport>> {
  const { correlationId } = context;
  const [file, ...extra] = context.positionals;
  if (file === undefined || extra.length > 0) {
    return usage("batch takes one batch file", correlationId);
  }
  for (const flag of ["param", "preset", "build", "take", "no-capture"] as const) {
    if (context.flags[flag] !== undefined && context.flags[flag] !== false) {
      return usage(`--${flag} does not apply to batch; set it per job in the batch file`, correlationId);
    }
  }
  const source: string = path.resolve(context.projectDir, file);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(source, "utf8"));
  } catch (cause) {
    return usage(`cannot read batch file ${source}: ${cause instanceof Error ? cause.message : String(cause)}`, correlationId, {
      file: source,
    });
  }
  const parsed = batchFileSchema.safeParse(raw);
  if (!parsed.success) {
    return usage(`batch file ${source} is invalid`, correlationId, {
      file: source,
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join(".") || "(root)", message: issue.message })),
    });
  }
  const shape = Array.isArray(parsed.data) ? { continueOnFailure: false, defaults: { params: {} }, jobs: parsed.data } : parsed.data;
  const defaults = shape.defaults as { params: Record<string, string | number | boolean>; preset?: string; build?: string };
  const jobs = shape.jobs.map((job) => ({
    ...job,
    params: job.scenario === undefined ? {} : { ...defaults.params, ...job.params },
    ...(job.preset === undefined && defaults.preset !== undefined ? { preset: defaults.preset } : {}),
    ...(job.build === undefined && defaults.build !== undefined ? { build: defaults.build } : {}),
  }));
  const continueOnFailure: boolean = context.flags["keep-going"] === true || shape.continueOnFailure;

  // Every preset and build must exist before anything launches.
  const loaded = await loadConfig({
    projectDir: context.projectDir,
    ...(context.configPath === undefined ? {} : { configPath: context.configPath }),
  });
  if (!loaded.ok) {
    return commandFailure(COMMAND, loaded.error, { correlationId });
  }
  for (const [index, job] of jobs.entries()) {
    const build = selectBuild(loaded.value.config, job.build);
    const preset = selectPreset(loaded.value.config, job.preset);
    const problem = !build.ok ? build.error : !preset.ok ? preset.error : undefined;
    if (problem !== undefined) {
      return commandFailure(COMMAND, { ...problem, details: { ...problem.details, job: index + 1 } }, { correlationId });
    }
  }
  const out: string | undefined =
    typeof context.flags["out"] === "string" ? path.resolve(context.projectDir, context.flags["out"]) : undefined;

  const startedAt: string = new Date().toISOString();
  const reports: BatchJobReport[] = [];
  const warnings: string[] = [];
  let stopped: boolean = false;
  for (const [index, job] of jobs.entries()) {
    const base = {
      index: index + 1,
      ...(job.name === undefined ? {} : { name: job.name }),
      kind: job.scenario === undefined ? ("replay" as const) : ("scenario" as const),
      ...(job.scenario === undefined ? {} : { scenario: job.scenario }),
      ...(job.session === undefined ? {} : { session: job.session }),
      params: job.params,
      ...(job.preset === undefined ? {} : { preset: job.preset }),
      ...(job.build === undefined ? {} : { build: job.build }),
    };
    if (stopped) {
      reports.push({ ...base, status: "skipped" });
      continue;
    }
    const subject: string = job.scenario === undefined ? `replay of ${job.session ?? ""}` : `scenario ${job.scenario}`;
    context.progress(
      `Job ${index + 1}/${jobs.length}: ${job.name ?? subject}${job.preset === undefined ? "" : `, preset ${job.preset}`}${job.build === undefined ? "" : `, build ${job.build}`}\n`,
    );
    const step: CommandContext = {
      ...context,
      correlationId: newCorrelationId(),
      positionals: [job.scenario ?? job.session ?? ""],
      flags: {
        json: context.flags["json"],
        ...(job.preset === undefined ? {} : { preset: job.preset }),
        ...(job.build === undefined || job.build === BASE_BUILD ? {} : { build: job.build }),
        ...(job.scenario === undefined ? {} : { param: parameterFlags(job.params) }),
      },
    };
    const result = job.scenario === undefined ? ((await replay(step)) as CommandResult<RunReport | ReplayReport>) : await run(step);
    const data = result.data as (RunReport | ReplayReport | undefined) & { captureId?: string; take?: number; manifest?: string };
    const captured = {
      ...(data?.captureId === undefined ? {} : { captureId: data.captureId }),
      ...(data?.take === undefined ? {} : { take: data.take }),
      ...(data?.manifest === undefined ? {} : { manifest: data.manifest }),
      ...(result.warnings.length === 0 ? {} : { warnings: result.warnings }),
    };
    warnings.push(...result.warnings.map((warning: string) => `job ${index + 1}: ${warning}`));
    if (result.ok) {
      reports.push({ ...base, status: "succeeded", exitCode: 0, ...captured });
      continue;
    }
    const cancelled: boolean = result.error.code === "OPERATION_CANCELLED";
    reports.push({
      ...base,
      status: cancelled ? "cancelled" : "failed",
      exitCode: exitCodeFor(result),
      ...captured,
      error: { code: result.error.code, message: result.error.message },
    });
    stopped = cancelled || !continueOnFailure;
  }

  const count = (status: BatchJobReport["status"]): number => reports.filter((entry: BatchJobReport) => entry.status === status).length;
  const summary: BatchReport = {
    batchVersion: BATCH_VERSION,
    file: source,
    continueOnFailure,
    startedAt,
    endedAt: new Date().toISOString(),
    counts: {
      total: reports.length,
      succeeded: count("succeeded"),
      failed: count("failed"),
      cancelled: count("cancelled"),
      skipped: count("skipped"),
    },
    jobs: reports,
  };
  const report: BatchReport = out === undefined ? summary : { ...summary, out };
  if (out !== undefined) {
    try {
      // The summary belongs to the user, like a timeline export: a new file, never an overwrite.
      await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    } catch (cause) {
      const code: string | undefined =
        typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
      return commandFailure(
        COMMAND,
        cappyError(code === "EEXIST" ? "EXPORT_TARGET_EXISTS" : "INTERNAL_ERROR", `could not write the batch summary to ${out}`, COMMAND, {
          details: { out, cause: code ?? String(cause) },
        }),
        { correlationId, warnings, data: summary },
      );
    }
  }
  const unfinished: BatchJobReport[] = reports.filter((entry: BatchJobReport) => entry.status !== "succeeded");
  if (unfinished.length === 0) {
    return commandSuccess(COMMAND, report, { correlationId, warnings });
  }
  const cancelled: boolean = reports.some((entry: BatchJobReport) => entry.status === "cancelled");
  return commandFailure(
    COMMAND,
    cancelled
      ? cappyError("OPERATION_CANCELLED", "the batch was cancelled", COMMAND, {
          details: { job: reports.find((entry: BatchJobReport) => entry.status === "cancelled")?.index },
        })
      : cappyError(
          "BATCH_INCOMPLETE",
          `${count("failed")} of ${reports.length} job(s) failed${count("skipped") === 0 ? "" : `, ${count("skipped")} skipped`}`,
          COMMAND,
          {
            details: {
              failed: reports
                .filter((entry: BatchJobReport) => entry.status === "failed")
                .map((entry: BatchJobReport) => ({ job: entry.index, code: entry.error?.code })),
            },
          },
        ),
    { correlationId, warnings, data: report },
  );
}
