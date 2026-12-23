import path from "node:path";
import {
  CAPPY_VERSION,
  type CappyError,
  type CommandResult,
  cappyError,
  commandFailure,
  exitCodeFor,
  newCorrelationId,
  serializeCommandResult,
} from "@uppercut-labs/cappy-internal-core";
import { addon, renderAddon } from "./commands/addon.js";
import { batch } from "./commands/batch.js";
import { clean } from "./commands/clean.js";
import { compareBuilds } from "./commands/compare-builds.js";
import { compare } from "./commands/compare.js";
import { type TimelineExportReport, timeline } from "./commands/timeline.js";
import { doctor } from "./commands/doctor.js";
import { obs, renderObs } from "./commands/obs.js";
import { record } from "./commands/record.js";
import { type ReplayReport, replay } from "./commands/replay.js";
import { run } from "./commands/run.js";
import { type ScenariosReport, scenarios } from "./commands/scenarios.js";
import { type CliIO, type CommandContext, type Interrupts, type ListenOptions, noInterrupts } from "./context.js";
import { type ParsedFlags, type Translation, parseFlags, translateShorthands } from "./flags.js";
import {
  renderBatch,
  renderClean,
  renderCompare,
  renderCompareBuilds,
  renderDoctor,
  renderError,
  renderRecord,
  renderReplay,
  renderRun,
  renderScenarios,
} from "./render.js";
import { thrownMessage } from "./thrown.js";

export const HELP: string = `Usage: cappy <command> [options]

Commands:
  doctor               Check configuration, workspace, Godot addon, game, FFmpeg, and OBS without capturing
  addon install [path] Install or update the shipped Godot addon and write its lock file
  obs install          Download Cappy's own portable OBS for obs.portable (Windows only)
  mcp                  Serve local tools over MCP stdio (use -C and -c to select the project)
  scenarios            Launch the game and list the scenarios its adapter registers
  run <scenario>       Capture an authored scenario with OBS, FFmpeg derivatives, and a manifest
  record               Record a freeform, replayable session (Enter stops, Ctrl+C cancels)
  replay <session-id>  Capture a stored session's replay (or --no-capture to only play it)
  compare <a> <b>      Compare two captures of the same source: triptych video and SSIM/PSNR
  compare-builds <session|scenario> <build-a> <build-b>
                       Capture one session or scenario with two named builds, then compare them
  batch <file.json>    Capture a list of scenarios and replays one after another, with a summary
  timeline export <id> Export a capture's or session's timeline as JSON, CSV, or WebVTT
  clean [<id>...]      Delete captures, sessions, comparisons, or logs Cappy created (--dry-run previews)

Command options:
  -b,  --build <name>        run, replay, record, scenarios: launch a named build from builds (base = game)
  -pa, --param <key=value>   run: scenario parameter (repeatable)
  -p,  --preset <name>       run, replay, record --capture: capture preset (default: defaultPreset)
  -t,  --take <n>            run, replay: explicit take number; never overwrites an existing take
  -ca, --capture             record: also record an OBS master
  -d,  --duration <seconds>  record: stop automatically after this many seconds
  -nc, --no-capture          run, replay: run without recording video (the session and timeline are kept)
  -kg, --keep-going          batch: run every job even when one fails
  -f,  --failed              clean: failed, cancelled, and interrupted captures and sessions
  -ot, --older-than <age>    clean: only items older than an age such as 90m, 12h, 7d, 2w
  -l,  --logs                clean: command logs
  -a,  --all                 clean: every capture, session, comparison, and log
  -ms, --min-ssim <score>    compare: regress (exit 1) when the mean SSIM is below a score from 0 to 1
  -mfs, --min-frame-ssim <score>  compare: regress when any single frame's SSIM is below the score
  -mdm, --max-drift-ms <ms>  compare: regress when a matched game event drifts more than ms
  -rse, --require-same-events  compare: regress when any game event type occurs a different number of times
  -fo, --format <format>     timeline export: json (default), csv, or vtt
  -o,  --out <path>          timeline export, batch: write a new file (never overwrites)
  -dr, --dry-run             clean: report what would be removed without deleting anything

Options:
  -j,  --json                Print exactly one structured JSON result on stdout
  -C,  --project <dir>       Project directory (default: current directory)
  -c,  --config <path>       Configuration file, relative to the project (default: cappy.config.json)
  -h,  --help                Show this help
  -v,  --version             Show the Cappy version

Shorthands are whole tokens: -nc is --no-capture, never -n -c.

Exit codes: 0 success, 1 operation failed, 2 invalid usage, 3 configuration,
4 missing dependency, 70 internal error, 130 cancelled.
`;

/** A finished command: its result, and the text that shows it to a person. */
type Finished = {
  readonly result: CommandResult<unknown>;
  text(): string;
};

interface Command {
  run(context: CommandContext): Promise<Finished>;
}

/** Tie a command to the renderer of its own report. */
function rendered<T>(run: (context: CommandContext) => Promise<CommandResult<T>>, render: (result: CommandResult<T>) => string): Command {
  return {
    async run(context: CommandContext): Promise<Finished> {
      const result: CommandResult<T> = await run(context);
      return { result, text: (): string => render(result) };
    },
  };
}

function renderTimeline(result: CommandResult<TimelineExportReport>): string {
  if (result.kind === "failed") {
    return "";
  }
  const { content, events, path: file }: TimelineExportReport = result.data;
  return content ?? `Wrote ${events} event(s) to ${file ?? ""}\n`;
}

const COMMANDS: Readonly<Record<string, Command>> = {
  addon: rendered(addon, renderAddon),
  obs: rendered(obs, renderObs),
  doctor: rendered(doctor, renderDoctor),
  scenarios: rendered(scenarios, (result: CommandResult<ScenariosReport>): string =>
    result.kind === "succeeded" ? renderScenarios(result.data) : "",
  ),
  run: rendered(run, renderRun),
  record: rendered(record, renderRecord),
  replay: rendered(replay, (result: CommandResult<ReplayReport>): string => (result.kind === "succeeded" ? renderReplay(result.data) : "")),
  clean: rendered(clean, renderClean),
  compare: rendered(compare, renderCompare),
  timeline: rendered(timeline, renderTimeline),
  batch: rendered(batch, renderBatch),
  "compare-builds": rendered(compareBuilds, renderCompareBuilds),
};

/** Commands that take positional arguments after their name. */
const TAKES_ARGUMENTS: ReadonlySet<string> = new Set([
  "addon",
  "obs",
  "replay",
  "run",
  "clean",
  "compare",
  "compare-builds",
  "timeline",
  "batch",
]);

/** Run the CLI in-process and return the exit code. */
export async function main(argv: readonly string[], io: CliIO): Promise<number> {
  const translated: Translation = translateShorthands(argv);
  // Judged after translation, so a value such as `--config -j` is not mistaken for the flag.
  const json: boolean =
    translated.kind === "translated" ? translated.args.includes("--json") : argv.includes("--json") || argv.includes("-j");
  const emit = (result: CommandResult<unknown>, human: string): number => {
    if (json) {
      io.write(`${serializeCommandResult(result)}\n`);
    } else {
      if (human !== "") {
        (result.kind === "succeeded" ? io.write : io.writeError)(human);
      }
      if (result.kind === "failed") {
        io.writeError(renderError(result.error));
      }
      for (const warning of result.warnings) {
        io.writeError(`warning: ${warning}\n`);
      }
    }
    return exitCodeFor(result);
  };

  if (translated.kind === "unknown") {
    const error: CappyError = cappyError("USAGE_INVALID", `unknown option "${translated.token}"`, "cli", {
      details: { hint: "run cappy --help" },
    });
    return emit(commandFailure("cli", error), "");
  }
  let parsed: ParsedFlags;
  try {
    parsed = parseFlags(translated.args);
  } catch (cause) {
    const error: CappyError = cappyError("USAGE_INVALID", thrownMessage(cause), "cli", { details: { hint: "run cappy --help" } });
    return emit(commandFailure("cli", error), "");
  }

  const { values, positionals }: ParsedFlags = parsed;
  if (values.version === true) {
    io.write(`${CAPPY_VERSION}\n`);
    return 0;
  }
  const name: string | undefined = positionals[0];
  if (values.help === true || name === undefined) {
    (name === undefined && values.help !== true ? io.writeError : io.write)(HELP);
    return name === undefined && values.help !== true ? 2 : 0;
  }
  if (name === "mcp") {
    const unsupported: readonly string[] = Object.keys(values).filter((key: string): boolean => key !== "project" && key !== "config");
    if (positionals.length !== 1 || unsupported.length > 0) {
      io.writeError("cappy mcp accepts only --project and --config; stdout is reserved for MCP messages\n");
      return 2;
    }
    const { serveLocalMcp } = await import("./mcp.js");
    return serveLocalMcp({
      projectDir: path.resolve(io.cwd, values.project ?? "."),
      ...(values.config === undefined ? {} : { configPath: values.config }),
      env: io.env,
      progress: io.writeError,
    });
  }
  const command: Command | undefined = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (command === undefined || (positionals.length > 1 && !TAKES_ARGUMENTS.has(name))) {
    const message: string = command === undefined ? `unknown command "${name}"` : `unexpected argument "${positionals[1] ?? ""}"`;
    return emit(commandFailure(name, cappyError("USAGE_INVALID", message, "cli", { details: { hint: "run cappy --help" } })), "");
  }

  const context: CommandContext = {
    projectDir: path.resolve(io.cwd, values.project ?? "."),
    ...(values.config === undefined ? {} : { configPath: values.config }),
    env: io.env,
    correlationId: newCorrelationId(),
    positionals: positionals.slice(1),
    flags: values,
    ...(io.windowHelper === undefined ? {} : { windowHelper: io.windowHelper }),
    progress: (text: string): void => {
      if (!json) {
        io.writeError(text);
      }
    },
    listenForInterrupts: (options?: ListenOptions): Interrupts => io.listenForInterrupts?.(options) ?? noInterrupts(),
  };
  let finished: Finished;
  try {
    finished = await command.run(context);
  } catch (cause) {
    const failure: CommandResult<never> = commandFailure(
      name,
      cappyError("INTERNAL_ERROR", `unexpected failure: ${thrownMessage(cause)}`, name, {
        details: { stack: (cause instanceof Error ? cause.stack : undefined) ?? "" },
      }),
      { correlationId: context.correlationId },
    );
    return emit(failure, "");
  }
  return emit(finished.result, json ? "" : finished.text());
}
