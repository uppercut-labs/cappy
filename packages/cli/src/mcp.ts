import { lstat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  CAPPY_VERSION,
  type CommandResult,
  type LoadedConfig,
  type Result,
  cappyError,
  commandFailure,
  commandSuccess,
  newCorrelationId,
  serializeCommandResult,
  errorCode,
} from "@uppercut-labs/cappy-internal-core";
import { type ManagedFile, ManagedWorkspace, resolveWorkspaceRoot } from "@uppercut-labs/cappy-internal-workspace";
import { z } from "zod";
import { addon } from "./commands/addon.js";
import { clean } from "./commands/clean.js";
import { compare } from "./commands/compare.js";
import { compareBuilds } from "./commands/compare-builds.js";
import { doctor } from "./commands/doctor.js";
import { record } from "./commands/record.js";
import { replay } from "./commands/replay.js";
import { run } from "./commands/run.js";
import { scenarios } from "./commands/scenarios.js";
import { timeline } from "./commands/timeline.js";
import type { AddonReport } from "./addon.js";
import { type CommandContext, type CommandFlags, type Interrupts, noInterrupts } from "./context.js";
import { type WorkspaceItem, readInventory } from "./inventory.js";
import { loadProjectConfig } from "./project.js";
import { thrownMessage } from "./thrown.js";

export type LocalMcpOptions = {
  readonly projectDir: string;
  readonly configPath?: string;
  readonly env: NodeJS.ProcessEnv;
  /** Diagnostic output must go to stderr, never the JSON-RPC stdout stream. */
  progress?(text: string): void;
};

const name = z.string().min(1);
const captureOptions = { build: name.optional(), preset: name.optional(), take: z.int().positive().optional() };
const parameterValue = z.union([z.string(), z.number(), z.boolean()]);
const parameters = z.record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean()])).optional();
const gates = {
  minSsim: z.number().min(0).max(1).optional(),
  minFrameSsim: z.number().min(0).max(1).optional(),
  maxDriftMs: z.number().nonnegative().optional(),
  requireSameEvents: z.boolean().optional(),
};
const selectors = {
  ids: z.array(name).optional(),
  failed: z.boolean().optional(),
  logs: z.boolean().optional(),
  all: z.boolean().optional(),
  olderThan: z
    .string()
    .regex(/^[1-9][0-9]*[mhdw]$/)
    .optional(),
};

/** What each tool accepts. */
const doctorInput = z.object({}).strict();
const addonInput = z.object({ path: name.optional() }).strict();
const scenariosInput = z.object({ build: name.optional() }).strict();
const inventoryInput = z.object({ kind: z.enum(["capture", "session", "comparison", "log"]).optional() }).strict();
const runInput = z.object({ scenario: name, parameters, noCapture: z.boolean().optional(), ...captureOptions }).strict();
const recordInput = z
  .object({
    durationSeconds: z.number().min(0.001).max(3600),
    capture: z.boolean().optional(),
    build: name.optional(),
    preset: name.optional(),
  })
  .strict();
const replayInput = z.object({ sessionId: name, noCapture: z.boolean().optional(), ...captureOptions }).strict();
const compareInput = z.object({ captureA: name, captureB: name, ...gates }).strict();
const compareBuildsInput = z.object({ source: name, buildA: name, buildB: name, preset: name.optional(), parameters, ...gates }).strict();
const timelineInput = z.object({ id: name, format: z.enum(["json", "csv", "vtt"]).optional() }).strict();
const cleanInput = z.object(selectors).strict();
const deleteInput = z.object({ ...selectors, confirmDelete: z.literal(true) }).strict();

/** Tool inputs whose flag has another name than the input. */
const FLAG_NAMES: ReadonlyMap<string, string> = new Map<string, string>([
  ["noCapture", "no-capture"],
  ["durationSeconds", "duration"],
  ["minSsim", "min-ssim"],
  ["minFrameSsim", "min-frame-ssim"],
  ["maxDriftMs", "max-drift-ms"],
  ["requireSameEvents", "require-same-events"],
  ["olderThan", "older-than"],
]);

type ToolInput = Readonly<Record<string, unknown>>;
type ToolExtra = Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, "signal">;
type ToolCommand = (context: CommandContext) => Promise<CommandResult<unknown>>;

/** Translate the typed tool input into the existing command's flag contract. */
function flagsFor(input: ToolInput): CommandFlags {
  const mapped: Record<string, CommandFlags[string]> = {};
  for (const [key, value] of Object.entries(input)) {
    const flag: string = FLAG_NAMES.get(key) ?? key;
    if (key === "parameters") {
      const parsed: Readonly<Record<string, string | number | boolean>> = z.record(z.string(), parameterValue).parse(value);
      mapped["param"] = Object.entries(parsed).map(
        ([parameter, entry]: [string, string | number | boolean]): string => `${parameter}=${entry}`,
      );
    } else if (typeof value === "string" || typeof value === "boolean") {
      mapped[flag] = value;
    } else if (typeof value === "number") {
      mapped[flag] = String(value);
    }
  }
  return mapped;
}

function toolResult(result: CommandResult<unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: serializeCommandResult(result) }],
    structuredContent: { ...result },
    isError: result.kind === "failed",
  };
}

/** Read managed IDs without creating a workspace when none exists. */
async function inventory(context: CommandContext): Promise<CommandResult<unknown>> {
  const options: { readonly correlationId: string } = { correlationId: context.correlationId };
  const loaded: Result<LoadedConfig> = await loadProjectConfig(context);
  if (loaded.kind === "failed") {
    return commandFailure("inventory", loaded.error, options);
  }
  const { config, projectDir }: LoadedConfig = loaded.value;
  const root: string = resolveWorkspaceRoot(projectDir, config).root;
  try {
    await lstat(root);
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") {
      return commandSuccess("inventory", { items: [] }, options);
    }
    throw cause;
  }
  const opened: Result<ManagedWorkspace> = await ManagedWorkspace.open({ projectDir, config, readOnly: true });
  if (opened.kind === "failed") {
    return commandFailure("inventory", opened.error, options);
  }
  const kind: CommandFlags[string] = context.flags["kind"];
  const items: readonly WorkspaceItem[] = (await readInventory(opened.value)).filter(
    (item: WorkspaceItem): boolean => kind === undefined || item.kind === kind,
  );
  return commandSuccess("inventory", { items: items.map(inventoryEntry) }, options);
}

type InventoryFile = { readonly path: string; readonly bytes: number };

type InventoryEntry = {
  readonly id: string;
  readonly kind: WorkspaceItem["kind"];
  readonly createdAt: string;
  readonly record?: Exclude<WorkspaceItem, { readonly kind: "log" }>["record"];
  readonly files: readonly InventoryFile[];
};

function inventoryEntry(item: WorkspaceItem): InventoryEntry {
  return {
    id: item.id,
    kind: item.kind,
    createdAt: item.createdAt.toISOString(),
    ...(item.kind === "log" ? {} : { record: item.record }),
    files: item.files.map((file: ManagedFile): InventoryFile => ({ path: file.path, bytes: file.entry.bytes })),
  };
}

export interface LocalMcp {
  readonly server: McpServer;
  /** Cancel active capture work and wait for its existing cleanup before returning. */
  close(): Promise<void>;
}

/** The operation a server is running. */
type ActiveOperation = {
  cancel(): void;
  readonly completion: Promise<void>;
};

/**
 * Runs commands for one server, one at a time. A second call is refused while
 * one runs, and closing cancels the running one and waits for its cleanup.
 */
class ToolRunner {
  private isClosed: boolean = false;
  private active: ActiveOperation | undefined;

  constructor(private readonly options: LocalMcpOptions) {}

  async run(
    command: string,
    operation: ToolCommand,
    input: ToolInput,
    positionals: readonly string[],
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    const correlationId: string = newCorrelationId();
    if (this.isClosed || this.active !== undefined) {
      const message: string = this.isClosed
        ? "the MCP server is shutting down"
        : "another Cappy tool is running; wait for it to finish or cancel it";
      return toolResult(
        commandFailure(command, cappyError("OPERATION_BUSY", message, command, { retryable: !this.isClosed }), { correlationId }),
      );
    }
    const controller: AbortController = new AbortController();
    const cancel = (): void => controller.abort();
    let complete: () => void = (): void => undefined;
    const completion: Promise<void> = new Promise<void>((resolve: () => void): void => {
      complete = resolve;
    });
    this.active = { cancel, completion };
    const context: CommandContext = this.contextFor(correlationId, input, positionals, controller.signal);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
    }
    try {
      if (signal.aborted) {
        return toolResult(
          commandFailure(command, cappyError("OPERATION_CANCELLED", "request cancelled before starting", command), { correlationId }),
        );
      }
      const result: CommandResult<unknown> = await operation(context);
      if (controller.signal.aborted && result.kind === "succeeded") {
        return toolResult(
          commandFailure(
            command,
            cappyError("OPERATION_CANCELLED", "request cancelled; completed artifacts, if any, are included", command),
            { correlationId, data: result.data, warnings: result.warnings },
          ),
        );
      }
      return toolResult(result);
    } catch (cause) {
      return toolResult(
        commandFailure(command, cappyError("INTERNAL_ERROR", `unexpected failure: ${thrownMessage(cause)}`, command), { correlationId }),
      );
    } finally {
      signal.removeEventListener("abort", cancel);
      this.active = undefined;
      complete();
    }
  }

  /** Refuse further commands and cancel the running one. */
  shutDown(): void {
    this.isClosed = true;
    this.active?.cancel();
  }

  /** Shut down, and wait until the running command has cleaned up. */
  async close(): Promise<void> {
    const running: ActiveOperation | undefined = this.active;
    this.shutDown();
    await running?.completion;
  }

  private contextFor(correlationId: string, input: ToolInput, positionals: readonly string[], signal: AbortSignal): CommandContext {
    const cancelled: Promise<void> = new Promise<void>((resolve: () => void): void => {
      signal.addEventListener("abort", (): void => resolve(), { once: true });
    });
    const interrupts: Interrupts = { ...noInterrupts(), cancel: cancelled };
    return {
      projectDir: this.options.projectDir,
      ...(this.options.configPath === undefined ? {} : { configPath: this.options.configPath }),
      env: this.options.env,
      correlationId,
      positionals,
      flags: flagsFor(input),
      signal,
      progress: (text: string): void => this.options.progress?.(text),
      listenForInterrupts: (): Interrupts => interrupts,
    };
  }
}

function annotations(readOnlyHint: boolean = false, destructiveHint: boolean = false, openWorldHint: boolean = true): ToolAnnotations {
  return { readOnlyHint, destructiveHint, idempotentHint: readOnlyHint, openWorldHint };
}

/** The tools that look at the project, or prepare it, without recording. */
function registerProjectTools(server: McpServer, runner: ToolRunner): void {
  server.registerTool(
    "cappy_doctor",
    {
      description:
        "Check this project's configuration, game, Godot addon and file hashes, workspace, FFmpeg, and OBS. May initialize the managed workspace; does not launch the game or capture.",
      inputSchema: doctorInput,
      annotations: annotations(),
    },
    (_input: z.output<typeof doctorInput>, extra: ToolExtra): Promise<CallToolResult> => runner.run("doctor", doctor, {}, [], extra.signal),
  );
  server.registerTool(
    "cappy_addon_install",
    {
      description:
        "Install or update the shipped Godot addon and its lock file. Replaces managed addon files. Target defaults to the configured project; an optional path must stay inside it.",
      inputSchema: addonInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ path }: z.output<typeof addonInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run(
        "addon",
        (context: CommandContext): Promise<CommandResult<AddonReport>> => addon(context, true),
        {},
        path === undefined ? ["install"] : ["install", path],
        extra.signal,
      ),
  );
  server.registerTool(
    "cappy_scenarios",
    {
      description: "Launch the configured local game, list its adapter's authored scenarios, then close the game. Records nothing.",
      inputSchema: scenariosInput,
      annotations: annotations(),
    },
    (input: z.output<typeof scenariosInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("scenarios", scenarios, input, [], extra.signal),
  );
  server.registerTool(
    "cappy_inventory",
    {
      description:
        "List managed capture, session, comparison, and log IDs and their files. An empty workspace returns an empty list without creating files.",
      inputSchema: inventoryInput,
      annotations: annotations(true, false, false),
    },
    (input: z.output<typeof inventoryInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("inventory", inventory, input, [], extra.signal),
  );
}

/** The tools that launch the game. */
function registerCaptureTools(server: McpServer, runner: ToolRunner): void {
  server.registerTool(
    "cappy_run",
    {
      description:
        "Capture an authored scenario using the configured local game and the preset's recorder (OBS, the offline movie recorder, or the macOS window recorder); create derivatives and a manifest. Set noCapture to run the scenario and store its timeline without video. Use cappy_scenarios to discover scenario IDs.",
      inputSchema: runInput,
      annotations: annotations(),
    },
    ({ scenario, ...input }: z.output<typeof runInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("run", run, input, [scenario], extra.signal),
  );
  server.registerTool(
    "cappy_record",
    {
      description:
        "Launch the game and record a replayable freeform session for a bounded duration (0.001 to 3600 seconds). Set capture to also create an OBS master. Cancel the request to abort.",
      inputSchema: recordInput,
      annotations: annotations(),
    },
    (input: z.output<typeof recordInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("record", record, input, [], extra.signal),
  );
  server.registerTool(
    "cappy_replay",
    {
      description:
        "Replay a stored session in the local game and capture it with the preset's recorder (OBS, the offline movie recorder, or the macOS window recorder), or set noCapture to verify playback without video.",
      inputSchema: replayInput,
      annotations: annotations(),
    },
    ({ sessionId, ...input }: z.output<typeof replayInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("replay", replay, input, [sessionId], extra.signal),
  );
}

/** The tools that work on what was recorded. */
function registerWorkspaceTools(server: McpServer, runner: ToolRunner): void {
  server.registerTool(
    "cappy_compare",
    {
      description:
        "Compare two compatible captures, write a triptych and SSIM/PSNR report, and evaluate optional regression gates. A regressed comparison returns isError with its report.",
      inputSchema: compareInput,
      annotations: annotations(false, false, false),
    },
    ({ captureA, captureB, ...input }: z.output<typeof compareInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("compare", compare, input, [captureA, captureB], extra.signal),
  );
  server.registerTool(
    "cappy_compare_builds",
    {
      description:
        "Capture a scenario or stored session with two configured named builds (base means the default game), then compare the results and optional regression gates.",
      inputSchema: compareBuildsInput,
      annotations: annotations(),
    },
    ({ source, buildA, buildB, ...input }: z.output<typeof compareBuildsInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("compare-builds", compareBuilds, input, [source, buildA, buildB], extra.signal),
  );
  server.registerTool(
    "cappy_timeline",
    {
      description: "Read a capture or session timeline as JSON, CSV, or WebVTT. Returns the content without writing an export file.",
      inputSchema: timelineInput,
      annotations: annotations(true, false, false),
    },
    ({ id, ...input }: z.output<typeof timelineInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("timeline", timeline, input, ["export", id], extra.signal),
  );
  server.registerTool(
    "cappy_clean",
    {
      description:
        "Preview cleanup of selected managed items and report protected or modified files. Always a dry run; use cappy_delete only after reviewing this report.",
      inputSchema: cleanInput,
      annotations: annotations(true, false, false),
    },
    ({ ids, ...input }: z.output<typeof cleanInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("clean", clean, { ...input, "dry-run": true }, ids ?? [], extra.signal),
  );
  server.registerTool(
    "cappy_delete",
    {
      description:
        "Delete the selected Cappy-managed items immediately. Requires explicit confirmDelete=true; preview the same selection with cappy_clean first. Unmanaged or modified files remain protected.",
      inputSchema: deleteInput,
      annotations: annotations(false, true, false),
    },
    ({ ids, confirmDelete: _confirmed, ...input }: z.output<typeof deleteInput>, extra: ToolExtra): Promise<CallToolResult> =>
      runner.run("clean", clean, input, ids ?? [], extra.signal),
  );
}

/** Build an isolated stdio-compatible server; transport selection stays with the caller. */
export function createLocalMcp(options: LocalMcpOptions): LocalMcp {
  const server: McpServer = new McpServer(
    { name: "cappy", version: CAPPY_VERSION },
    {
      instructions:
        "Cappy controls this server's configured local project. Run cappy_doctor first, then discover scenarios or inventory IDs. Recording launches the configured game and may use OBS. Hosted guidance cannot capture a visitor's machine. Clean previews by default; deletion requires cappy_delete with confirmDelete=true. Only one tool operation can run at a time. Cancel a request to cancel an active recording and wait for cleanup.",
    },
  );
  const runner: ToolRunner = new ToolRunner(options);
  registerProjectTools(server, runner);
  registerCaptureTools(server, runner);
  registerWorkspaceTools(server, runner);
  server.server.onclose = (): void => runner.shutDown();
  return {
    server,
    async close(): Promise<void> {
      await runner.close();
      await server.close();
    },
  };
}

/** Own stdio and process signals without installing a readline consumer on MCP stdin. */
export async function serveLocalMcp(options: LocalMcpOptions): Promise<number> {
  const local: LocalMcp = createLocalMcp(options);
  const transport: StdioServerTransport = new StdioServerTransport();
  let finish: () => void = (): void => undefined;
  const finished: Promise<void> = new Promise<void>((resolve: () => void): void => {
    finish = resolve;
  });
  let isShuttingDown: boolean = false;
  let exitCode: number = 0;
  const shutdown = (): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    void local.close().then(finish, (cause: unknown): void => {
      options.progress?.(`Cappy MCP shutdown failed: ${String(cause)}\n`);
      exitCode = 70;
      finish();
    });
  };
  const disconnected: McpServer["server"]["onclose"] = local.server.server.onclose;
  local.server.server.onclose = (): void => {
    disconnected?.();
    shutdown();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  try {
    await local.server.connect(transport);
    await finished;
    return exitCode;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    process.stdin.off("end", shutdown);
  }
}
