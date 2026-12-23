import {
  BASE_BUILD,
  type CappyConfig,
  type CommandResult,
  type ComparisonGates,
  type LoadedConfig,
  type Result,
  cappyError,
  commandFailure,
  commandSuccess,
  newCorrelationId,
  selectBuild,
} from "@uppercut-labs/cappy-internal-core";
import type { CommandContext, CommandFlags } from "../context.js";
import { loadProjectConfig, requestedBuild } from "../project.js";
import { type CompareReport, compare, parseGates } from "./compare.js";
import { type ReplayReport, replay } from "./replay.js";
import { type RunReport, run } from "./run.js";

const COMMAND = "compare-builds" as const;
const SESSION_ID: RegExp = /^ses_/;
const GATE_FLAGS: readonly string[] = ["min-ssim", "min-frame-ssim", "max-drift-ms", "require-same-events"];

type BuildNames = { readonly a: string; readonly b: string };
/** What one step captured with one build. */
type StepReport = RunReport | ReplayReport;

export type CompareBuildsReport = {
  readonly builds: BuildNames;
  readonly a?: StepReport;
  readonly b?: StepReport;
  readonly comparison?: CompareReport;
};

function usage(message: string, correlationId: string): CommandResult<CompareBuildsReport> {
  return commandFailure(
    COMMAND,
    cappyError("USAGE_INVALID", message, COMMAND, {
      details: { usage: "cappy compare-builds <session-id | scenario> <build-a> <build-b> [--param key=value]... [--preset name] [gates]" },
      retryable: false,
    }),
    { correlationId },
  );
}

function captureIdOf(report: StepReport): string | undefined {
  return "captureId" in report ? report.captureId : undefined;
}

/**
 * Capture one session (as replays) or scenario (as runs) with two named
 * builds, then compare the captures (SPEC 11.9). Each step is the standalone
 * command, so every artifact is an ordinary capture or comparison; the first
 * failed step ends the command.
 */
export async function compareBuilds(context: CommandContext): Promise<CommandResult<CompareBuildsReport>> {
  const { correlationId }: CommandContext = context;
  const [source, buildA, buildB, ...extra]: readonly string[] = context.positionals;
  if (source === undefined || buildA === undefined || buildB === undefined || extra.length > 0) {
    return usage("compare-builds takes a session ID or scenario and two build names", correlationId);
  }
  if (buildA === buildB) {
    return usage("compare-builds needs two different builds", correlationId);
  }
  if (requestedBuild(context) !== undefined) {
    return usage("compare-builds names its builds as arguments; --build does not apply", correlationId);
  }
  if (context.flags["no-capture"] === true) {
    return usage("compare-builds compares captures, so --no-capture does not apply", correlationId);
  }
  const gates: Result<ComparisonGates, string> = parseGates(context.flags);
  if (gates.kind === "failed") {
    return usage(gates.error, correlationId);
  }
  const builds: BuildNames = { a: buildA, b: buildB };

  // Both builds must exist before anything launches.
  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure(COMMAND, loaded.error, { correlationId, data: { builds } });
  }
  for (const name of [buildA, buildB]) {
    const selected: Result<CappyConfig> = selectBuild(loaded.value.config, name);
    if (selected.kind === "failed") {
      return commandFailure(COMMAND, selected.error, { correlationId, data: { builds } });
    }
  }

  const isReplay: boolean = SESSION_ID.test(source);
  // Gates belong to the comparison, not to the captures.
  const captureFlags: CommandFlags = Object.fromEntries(
    Object.entries(context.flags).filter(([name]: [string, CommandFlags[string]]): boolean => !GATE_FLAGS.includes(name)),
  );
  const captureWith = async (build: string): Promise<CommandResult<StepReport>> => {
    const step: CommandContext = {
      ...context,
      correlationId: newCorrelationId(),
      positionals: [source],
      flags: { ...captureFlags, build: build === BASE_BUILD ? undefined : build },
    };
    context.progress(`Capturing ${isReplay ? `a replay of ${source}` : `scenario ${source}`} with build ${build}.\n`);
    return isReplay ? replay(step) : run(step);
  };

  const a: CommandResult<StepReport> = await captureWith(buildA);
  if (a.kind === "failed") {
    return commandFailure(COMMAND, a.error, {
      correlationId,
      warnings: a.warnings,
      data: { builds, ...(a.data === undefined ? {} : { a: a.data }) },
    });
  }
  const b: CommandResult<StepReport> = await captureWith(buildB);
  if (b.kind === "failed") {
    return commandFailure(COMMAND, b.error, {
      correlationId,
      warnings: [...a.warnings, ...b.warnings],
      data: { builds, a: a.data, ...(b.data === undefined ? {} : { b: b.data }) },
    });
  }
  const idA: string | undefined = captureIdOf(a.data);
  const idB: string | undefined = captureIdOf(b.data);
  if (idA === undefined || idB === undefined) {
    return commandFailure(COMMAND, cappyError("INTERNAL_ERROR", "a build capture produced no capture ID", COMMAND), {
      correlationId,
      data: { builds, a: a.data, b: b.data },
    });
  }

  const compared: CommandResult<CompareReport> = await compare({
    ...context,
    correlationId: newCorrelationId(),
    positionals: [idA, idB],
    flags: Object.fromEntries(GATE_FLAGS.map((gate: string): [string, CommandFlags[string]] => [gate, context.flags[gate]])),
  });
  const data: CompareBuildsReport = { builds, a: a.data, b: b.data, ...(compared.data === undefined ? {} : { comparison: compared.data }) };
  const warnings: string[] = [...a.warnings, ...b.warnings, ...compared.warnings];
  return compared.kind === "succeeded"
    ? commandSuccess(COMMAND, data, { correlationId, warnings })
    : commandFailure(COMMAND, compared.error, { correlationId, warnings, data });
}
