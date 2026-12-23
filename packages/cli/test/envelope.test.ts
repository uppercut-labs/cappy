import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HELP, main } from "@uppercut-labs/cappy-internal-cli";
import { ok } from "@uppercut-labs/cappy-internal-core";
import type * as Obs from "@uppercut-labs/cappy-internal-obs";
import { type LocalMcp, createLocalMcp } from "../src/mcp.js";
import {
  type CommandEnvelope,
  type Harness,
  commandEnvelope,
  configure,
  createHarness,
  disposeHarness,
  repoRoot,
  simulatorBin,
} from "./support.js";

/*
 * The result envelope of every `--json` command and every MCP tool, once
 * succeeded and once failed. A new command or tool fails here until it has
 * its cases.
 */
vi.mock("@uppercut-labs/cappy-internal-obs", async (original) => ({
  ...(await original<typeof Obs>()),
  // `cappy obs install` downloads OBS; here it is already in place.
  installPortableObs: (host: Obs.PortableObsHost): ReturnType<typeof Obs.installPortableObs> =>
    Promise.resolve(ok({ version: host.release.version, directory: host.home, changed: false })),
}));

/** What the cases work on, recorded once. */
type Recorded = { readonly captures: readonly [string, string]; readonly session: string };
type CommandArguments = (recorded: Recorded) => readonly string[];
type ToolArguments = (recorded: Recorded) => Record<string, unknown>;
type FailingCase<T> = { readonly arguments: T; readonly code: string };

const MISSING_CONFIG: readonly string[] = ["-c", "missing.json"];

/** An invocation of each command that succeeds. */
const SUCCEEDING_COMMANDS: Readonly<Record<string, CommandArguments>> = {
  doctor: () => ["doctor"],
  addon: () => ["addon", "install", "godot"],
  obs: () => ["obs", "install"],
  scenarios: () => ["scenarios"],
  run: () => ["run", "boss_intro", "--no-capture"],
  record: () => ["record", "--duration", "0.05"],
  replay: ({ session }) => ["replay", session, "--no-capture"],
  clean: () => ["clean", "--all", "--dry-run"],
  compare: ({ captures }) => ["compare", ...captures],
  "compare-builds": () => ["compare-builds", "boss_intro", "base", "other"],
  timeline: ({ session }) => ["timeline", "export", session],
  batch: () => ["batch", "jobs.json"],
};

/** An invocation of each command that fails, and the error it gives. */
const FAILING_COMMANDS: Readonly<Record<string, FailingCase<CommandArguments>>> = {
  doctor: { arguments: () => ["doctor", ...MISSING_CONFIG], code: "CONFIG_NOT_FOUND" },
  addon: { arguments: () => ["addon", "install", "not-a-godot-project"], code: "ADDON_PROJECT_INVALID" },
  obs: { arguments: () => ["obs"], code: "USAGE_INVALID" },
  scenarios: { arguments: () => ["scenarios", ...MISSING_CONFIG], code: "CONFIG_NOT_FOUND" },
  run: { arguments: () => ["run", "no_such_scenario"], code: "SCENARIO_NOT_FOUND" },
  record: { arguments: () => ["record", "--duration", "soon"], code: "USAGE_INVALID" },
  replay: { arguments: () => ["replay", "ses_missing"], code: "SESSION_NOT_FOUND" },
  clean: { arguments: () => ["clean"], code: "USAGE_INVALID" },
  compare: { arguments: () => ["compare", "cap_missing", "cap_absent"], code: "CAPTURE_NOT_FOUND" },
  "compare-builds": { arguments: () => ["compare-builds", "boss_intro", "base", "no_such_build"], code: "BUILD_NOT_FOUND" },
  timeline: { arguments: () => ["timeline", "export", "ses_missing"], code: "SESSION_NOT_FOUND" },
  batch: { arguments: () => ["batch", "missing.json"], code: "BATCH_INVALID" },
};

/** The input of each MCP tool for a call that succeeds. */
const SUCCEEDING_TOOLS: Readonly<Record<string, ToolArguments>> = {
  cappy_doctor: () => ({}),
  cappy_addon_install: () => ({ path: "godot" }),
  cappy_scenarios: () => ({}),
  cappy_inventory: () => ({}),
  cappy_run: () => ({ scenario: "boss_intro", noCapture: true }),
  cappy_record: () => ({ durationSeconds: 0.05 }),
  cappy_replay: ({ session }) => ({ sessionId: session, noCapture: true }),
  cappy_compare: ({ captures: [captureA, captureB] }) => ({ captureA, captureB }),
  cappy_compare_builds: () => ({ source: "boss_intro", buildA: "base", buildB: "other" }),
  cappy_timeline: ({ session }) => ({ id: session }),
  cappy_clean: () => ({ all: true }),
  cappy_delete: () => ({ logs: true, confirmDelete: true }),
};

let harness: Harness;
let recorded: Recorded;

/** Check an envelope and return it as it was sent: parsing would reorder its keys. */
function validated(raw: unknown): CommandEnvelope {
  commandEnvelope.parse(raw);
  return raw as CommandEnvelope;
}

async function commandResult(args: readonly string[]): Promise<{ code: number; result: CommandEnvelope }> {
  let stdout: string = "";
  const code: number = await main([...args, "--json", "-C", harness.project], {
    cwd: repoRoot,
    env: { ...process.env, CAPPY_SIM_OPTIONS: "{}" },
    write: (text: string): void => {
      stdout += text;
    },
    writeError: (): void => undefined,
  });
  return { code, result: validated(JSON.parse(stdout)) };
}

async function callTools(configPath: string | undefined, use: (client: Client) => Promise<void>): Promise<void> {
  const local: LocalMcp = createLocalMcp({
    projectDir: harness.project,
    env: process.env,
    ...(configPath === undefined ? {} : { configPath }),
  });
  const client: Client = new Client({ name: "cappy-envelope-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await local.server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await use(client);
  } finally {
    await local.close();
    await client.close();
  }
}

/** A tool's envelope, after checking that its text and `isError` say the same. */
async function toolEnvelope(client: Client, name: string, input: Record<string, unknown>): Promise<CommandEnvelope> {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: input }));
  const envelope: CommandEnvelope = validated(result.structuredContent);
  expect(result.isError).toBe(envelope.kind === "failed");
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
  return envelope;
}

/** Every path in a result that ends in the 1.x key `ok`. */
function okKeys(value: unknown, where: string = "result"): string[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]: [string, unknown]): string[] => [
    ...(key === "ok" ? [`${where}.ok`] : []),
    ...okKeys(child, `${where}.${key}`),
  ]);
}

beforeAll(async () => {
  harness = await createHarness("cappy-envelope-");
  await configure(harness, {}, { builds: { other: { game: { args: [simulatorBin] } } } });
  await mkdir(path.join(harness.project, "godot"));
  await writeFile(path.join(harness.project, "godot/project.godot"), "config_version=5\n");
  await writeFile(path.join(harness.project, "jobs.json"), JSON.stringify([{ scenario: "boss_intro" }]));
  const idOf = async (args: readonly string[], read: (data: Record<string, any>) => unknown): Promise<string> => {
    const { result } = await commandResult(args);
    expect(result.kind, JSON.stringify(result)).toBe("succeeded");
    return String(read(result.data ?? {}));
  };
  recorded = {
    captures: [
      await idOf(["run", "boss_intro"], (data) => data["captureId"]),
      await idOf(["run", "boss_intro"], (data) => data["captureId"]),
    ],
    session: await idOf(["record", "--duration", "0.05"], (data) => data["session"]["id"]),
  };
}, 60_000);

afterAll(async () => {
  await disposeHarness(harness);
});

describe("the --json envelope", { timeout: 60_000 }, () => {
  it("is checked for every command the help lists", () => {
    const section: string = HELP.slice(HELP.indexOf("Commands:"), HELP.indexOf("Command options:"));
    const commands: string[] = [...new Set([...section.matchAll(/^ {2}([a-z][a-z-]*)/gm)].map((match) => match[1] ?? ""))];
    // `mcp` prints protocol messages, not a result.
    const expected: string[] = commands.filter((command: string): boolean => command !== "mcp").sort();
    expect(Object.keys(SUCCEEDING_COMMANDS).sort()).toEqual(expected);
    expect(Object.keys(FAILING_COMMANDS).sort()).toEqual(expected);
  });

  it.each(Object.entries(SUCCEEDING_COMMANDS))("of cappy %s says succeeded", async (command, args) => {
    const { code, result } = await commandResult(args(recorded));
    expect(result, JSON.stringify(result)).toMatchObject({ schemaVersion: 2, command, kind: "succeeded" });
    expect(code).toBe(0);
    expect(Object.keys(result)).toEqual(["schemaVersion", "command", "correlationId", "kind", "data", "warnings"]);
    expect(okKeys(result)).toEqual([]);
  });

  it.each(Object.entries(FAILING_COMMANDS))("of cappy %s says failed", async (command, failing) => {
    const { code, result } = await commandResult(failing.arguments(recorded));
    expect(result).toMatchObject({ schemaVersion: 2, command, kind: "failed", error: { code: failing.code } });
    expect(code).not.toBe(0);
    expect(okKeys(result)).toEqual([]);
  });

  it("says failed when Cappy can't read the command line", async () => {
    for (const args of [["doctor", "-zz"], ["doctor", "--nope"], ["bogus"]]) {
      const { code, result } = await commandResult(args);
      expect(result).toMatchObject({ kind: "failed", error: { code: "USAGE_INVALID" } });
      expect(code).toBe(2);
    }
  });
});

describe("the MCP envelope", { timeout: 60_000 }, () => {
  it("is checked for every tool the server lists", async () => {
    await callTools(undefined, async (client) => {
      const { tools } = await client.listTools();
      expect(Object.keys(SUCCEEDING_TOOLS).sort()).toEqual(tools.map((tool) => tool.name).sort());
    });
  });

  it.each(Object.entries(SUCCEEDING_TOOLS))("of %s says succeeded", async (name, input) => {
    await callTools(undefined, async (client) => {
      const result: CommandEnvelope = await toolEnvelope(client, name, input(recorded));
      expect(result.kind, JSON.stringify(result)).toBe("succeeded");
      expect(okKeys(result)).toEqual([]);
    });
  });

  it.each(Object.entries(SUCCEEDING_TOOLS))("of %s says failed", async (name, input) => {
    // Every tool but the addon's needs a configuration; that one needs a Godot project.
    const isAddon: boolean = name === "cappy_addon_install";
    await callTools("missing.json", async (client) => {
      const result: CommandEnvelope = await toolEnvelope(client, name, isAddon ? { path: "not-a-godot-project" } : input(recorded));
      expect(result).toMatchObject({ kind: "failed", error: { code: isAddon ? "ADDON_PROJECT_INVALID" : "CONFIG_NOT_FOUND" } });
      expect(okKeys(result)).toEqual([]);
    });
  });
});

describe("the MCP inventory's record", { timeout: 60_000 }, () => {
  const RECORDS: string = "cap_00000000-0000-0000-0000-00000000000";

  it("says whether Cappy read the item's own record", async () => {
    const captures: string = path.join(harness.project, ".cappy/captures");
    const manifest: string = path.join(captures, recorded.captures[1], "manifest.json");
    const original: string = await readFile(manifest, "utf8");
    await mkdir(path.join(captures, `${RECORDS}1`));
    await writeFile(manifest, "not json");
    try {
      await callTools(undefined, async (client) => {
        const inventory: CommandEnvelope = await toolEnvelope(client, "cappy_inventory", {});
        const items = (inventory.data?.["items"] ?? []) as { id: string; record?: Record<string, unknown> }[];
        const recordOf = (id: string): Record<string, unknown> | undefined => items.find((item) => item.id === id)?.record;
        expect(recordOf(`${RECORDS}1`)).toEqual({ kind: "none" });
        expect(recordOf(recorded.captures[1])).toEqual({ kind: "unreadable" });
        const read: Record<string, unknown> | undefined = recordOf(recorded.captures[0]);
        expect(read).toMatchObject({ kind: "read", status: "succeeded", source: { kind: "scenario", scenarioId: "boss_intro" }, take: 1 });
        expect(read).not.toHaveProperty("state");
        expect(recordOf(recorded.session)).toMatchObject({ kind: "read", status: "completed", origin: "freeform" });
      });
    } finally {
      await writeFile(manifest, original);
    }
  });
});
