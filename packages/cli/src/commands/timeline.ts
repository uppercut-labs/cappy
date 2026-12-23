import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type ArtifactManifest,
  type CommandResult,
  type LoadedConfig,
  type Result,
  TIMELINE_EXPORT_VERSION,
  type TimelineEvent,
  type TimelineExport,
  cappyError,
  commandFailure,
  commandSuccess,
  err,
  manifestSchema,
  ok,
  timelineEventSchema,
  timelineExportSchema,
} from "@uppercut-labs/cappy-internal-core";
import { type ManagedFile, ManagedWorkspace, resolveWorkspaceRoot } from "@uppercut-labs/cappy-internal-workspace";
import { z } from "zod";
import { assertNever } from "../assert-never.js";
import { type CommandContext, type CommandFlags, textFlag } from "../context.js";
import { loadProjectConfig } from "../project.js";
import { errorCode } from "../thrown.js";

const COMMAND = "timeline" as const;
type Format = "json" | "csv" | "vtt";
const FORMATS: readonly Format[] = ["json", "csv", "vtt"];

function isFormat(value: unknown): value is Format {
  return FORMATS.some((format: Format): boolean => format === value);
}

export type TimelineExportReport = {
  readonly format: Format;
  readonly source: TimelineExport["source"];
  readonly events: number;
  /** The export itself, when it was not written to a file. */
  readonly content?: string;
  /** Where the export was written with `--out`. */
  readonly path?: string;
};

function usage(message: string, correlationId: string): CommandResult<TimelineExportReport> {
  return commandFailure(
    COMMAND,
    cappyError("USAGE_INVALID", message, COMMAND, {
      details: { usage: "cappy timeline export <capture-id | session-id> [--format json|csv|vtt] [--out <path>]" },
      retryable: false,
    }),
    { correlationId },
  );
}

function unavailable(id: string, reason: string): Result<never> {
  return err(
    cappyError("TIMELINE_UNAVAILABLE", `no readable timeline for ${id}: ${reason}`, COMMAND, { details: { id }, retryable: false }),
  );
}

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    (): boolean => true,
    (): boolean => false,
  );
}

/** Read the timeline a capture's manifest or a session's timeline.json holds. */
async function readTimeline(workspace: ManagedWorkspace, id: string): Promise<Result<TimelineExport>> {
  const isCapture: boolean = id.startsWith("cap_");
  const file: ManagedFile | undefined = workspace.managed(isCapture ? `captures/${id}/manifest.json` : `sessions/${id}/timeline.json`);
  if (file === undefined) {
    if (!(await exists(path.join(workspace.root, isCapture ? "captures" : "sessions", id)))) {
      return err(
        cappyError(
          isCapture ? "CAPTURE_NOT_FOUND" : "SESSION_NOT_FOUND",
          `no ${isCapture ? "capture" : "session"} ${id} in ${workspace.root}`,
          COMMAND,
          {
            details: { id },
            retryable: false,
          },
        ),
      );
    }
    return unavailable(id, isCapture ? "it has no manifest" : "it has no timeline.json");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file.hostPath, "utf8"));
  } catch (cause) {
    return unavailable(id, String(cause));
  }
  if (isCapture) {
    const manifest: z.ZodSafeParseResult<ArtifactManifest> = manifestSchema.safeParse(raw);
    if (!manifest.success) {
      return unavailable(id, "its manifest is invalid");
    }
    const { timeline, sync }: ArtifactManifest["timing"] = manifest.data.timing;
    if (!Array.isArray(timeline)) {
      return unavailable(id, "its manifest references an external timeline");
    }
    return ok({
      timelineExportVersion: TIMELINE_EXPORT_VERSION,
      source: { kind: "capture", id },
      clock: "master",
      ...(sync === undefined ? {} : { sync }),
      events: timeline,
    });
  }
  const events: z.ZodSafeParseResult<TimelineEvent[]> = z.array(timelineEventSchema).safeParse(raw);
  return events.success
    ? ok({ timelineExportVersion: TIMELINE_EXPORT_VERSION, source: { kind: "session", id }, clock: "session", events: events.data })
    : unavailable(id, "its timeline.json is invalid");
}

/** RFC 4180: quote a field that holds a comma, a quote, or a line break, doubling its quotes. */
function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function toCsv(events: readonly TimelineEvent[]): string {
  const rows: string[][] = [["seq", "t_ms", "type", "source", "duration_ms", "id", "payload"]];
  for (const event of events) {
    rows.push([
      String(event.seq),
      String(event.t),
      event.type,
      event.source,
      event.durationMs === undefined ? "" : String(event.durationMs),
      event.id,
      event.payload === undefined ? "" : JSON.stringify(event.payload),
    ]);
  }
  return `${rows.map((row: string[]): string => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}

/** WebVTT timestamp `HH:MM:SS.mmm`. */
function vttTime(ms: number): string {
  const total: number = Math.max(0, Math.round(ms));
  const pad = (value: number, width: number = 2): string => String(value).padStart(width, "0");
  return `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor(total / 60_000) % 60)}:${pad(Math.floor(total / 1000) % 60)}.${pad(total % 1000, 3)}`;
}

/** Cue text must not contain "-->" or markup; payload values are shown as `key=value`. */
function vttText(event: TimelineEvent): string {
  const payload: string[] =
    event.payload !== null && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? Object.entries(event.payload).map(
          ([key, value]: [string, unknown]): string => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
        )
      : event.payload === undefined
        ? []
        : [JSON.stringify(event.payload)];
  return [event.type, ...payload].join(" ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\s+/g, " ");
}

export function toVtt(events: readonly TimelineEvent[]): string {
  const cues: string[] = events.map(
    (event: TimelineEvent): string =>
      `${event.id}\n${vttTime(event.t)} --> ${vttTime(event.t + Math.max(event.durationMs ?? 0, 1000))}\n${vttText(event)}\n`,
  );
  return `WEBVTT\n\n${cues.join("\n")}`;
}

function formatTimeline(exported: TimelineExport, format: Format): string {
  switch (format) {
    case "json":
      return `${JSON.stringify(exported, null, 2)}\n`;
    case "csv":
      return toCsv(exported.events);
    case "vtt":
      return toVtt(exported.events);
    default:
      return assertNever(format);
  }
}

/**
 * Export a capture's or session's timeline as JSON, CSV, or WebVTT (SPEC
 * 11.10), to standard output or to a new file that Cappy never manages.
 */
export async function timeline(context: CommandContext): Promise<CommandResult<TimelineExportReport>> {
  const { correlationId }: CommandContext = context;
  const [action, id, ...extra]: readonly string[] = context.positionals;
  if (action !== "export" || id === undefined || extra.length > 0) {
    return usage("usage: cappy timeline export <capture-id | session-id>", correlationId);
  }
  if (!id.startsWith("cap_") && !id.startsWith("ses_")) {
    return usage(`"${id}" is not a capture (cap_…) or session (ses_…) ID`, correlationId);
  }
  const format: CommandFlags[string] = context.flags["format"] ?? "json";
  if (!isFormat(format)) {
    return usage(`--format must be one of ${FORMATS.join(", ")}`, correlationId);
  }

  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (!loaded.ok) {
    return commandFailure(COMMAND, loaded.error, { correlationId });
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const root: string = resolveWorkspaceRoot(projectDir, config).root;
  const kind: "capture" | "session" = id.startsWith("cap_") ? "capture" : "session";
  if (!(await exists(root))) {
    return commandFailure(
      COMMAND,
      cappyError(
        kind === "capture" ? "CAPTURE_NOT_FOUND" : "SESSION_NOT_FOUND",
        `no ${kind} ${id}: this project has no workspace yet`,
        COMMAND,
        { retryable: false },
      ),
      { correlationId },
    );
  }
  const opened: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config, readOnly: true });
  if (!opened.ok) {
    return commandFailure(COMMAND, opened.error, { correlationId });
  }
  const read: Result<TimelineExport> = await readTimeline(opened.value, id);
  if (!read.ok) {
    return commandFailure(COMMAND, read.error, { correlationId });
  }
  const exported: TimelineExport = timelineExportSchema.parse(read.value);
  const content: string = formatTimeline(exported, format);
  const base: Pick<TimelineExportReport, "format" | "source" | "events"> = {
    format,
    source: exported.source,
    events: exported.events.length,
  };

  const out: string | undefined = textFlag(context, "out");
  if (out === undefined) {
    return commandSuccess(COMMAND, { ...base, content }, { correlationId });
  }
  const target: string = path.resolve(projectDir, out);
  try {
    // A new file that belongs to the user: never overwritten, never registered as managed.
    await writeFile(target, content, { flag: "wx" });
  } catch (cause) {
    const code: string | undefined = errorCode(cause);
    return commandFailure(
      COMMAND,
      code === "EEXIST"
        ? cappyError("EXPORT_TARGET_EXISTS", `${target} already exists; exports never overwrite a file`, COMMAND, {
            details: { path: target },
            retryable: false,
          })
        : cappyError("WORKSPACE_WRITE_FAILED", `could not write ${target}`, COMMAND, {
            details: { path: target, cause: code ?? String(cause) },
          }),
      { correlationId },
    );
  }
  return commandSuccess(COMMAND, { ...base, path: target }, { correlationId });
}
