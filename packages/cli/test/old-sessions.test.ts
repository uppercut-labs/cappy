import { createHash } from "node:crypto";
import { cp, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalMcp } from "../src/mcp.js";
import { type Harness, commandEnvelope, configure, createHarness, disposeHarness, repoRoot, runCli } from "./support.js";

/*
 * Workspaces recorded by the released packages, used from a copy. Each holds a
 * completed recording with its replay, a scenario capture with its session, a
 * cancelled recording, and one left active by a Cappy that was killed.
 */
const fixtures: string = path.join(repoRoot, "fixtures/old-sessions");
const VERSIONS: readonly string[] = ["1.0.3", "1.1.0", "1.3.1"];

/** The build every fixture was recorded on. */
const RECORDED_BUILD = { build: "simulator-build-1" };

type OldSession = {
  readonly schemaVersion: number;
  readonly id: string;
  readonly origin: string;
  readonly status: string;
  readonly startedAt: string;
  readonly correlationId: string;
};
type OldWorkspace = {
  readonly completed: OldSession;
  readonly scenario: OldSession;
  readonly cancelled: OldSession;
  readonly active: OldSession;
  readonly capture: string;
};

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness("cappy-old-sessions-");
  await configure(harness, {}, { project: { id: "old-sessions", name: "Old Sessions" } });
});

afterEach(async () => {
  await disposeHarness(harness);
});

const root = (): string => path.join(harness.project, ".cappy");

async function readJson(file: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
}

const sessionFile = (id: string): Promise<Record<string, any>> => readJson(path.join(root(), "sessions", id, "session.json"));

/** Every file below a directory with its SHA-256, by path with forward slashes. */
async function hashes(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      found[path.relative(directory, file).split(path.sep).join("/")] = createHash("sha256")
        .update(await readFile(file))
        .digest("hex");
    }
  }
  return found;
}

/** Copy a recorded workspace into the project, and name its sessions by how they ended. */
async function restore(version: string): Promise<OldWorkspace> {
  await cp(path.join(fixtures, version), root(), { recursive: true });
  const stored: OldSession[] = [];
  for (const id of await readdir(path.join(root(), "sessions"))) {
    stored.push((await sessionFile(id)) as OldSession);
  }
  expect(stored.map((session) => session.schemaVersion)).toEqual([1, 1, 1, 1]);
  const only = (matches: (session: OldSession) => boolean): OldSession => {
    const [session, ...others] = stored.filter(matches);
    if (session === undefined || others.length > 0) {
      throw new Error(`the ${version} workspace does not hold exactly one of each session`);
    }
    return session;
  };
  const [capture] = await readdir(path.join(root(), "captures"));
  return {
    completed: only((session) => session.origin === "freeform" && session.status === "completed"),
    scenario: only((session) => session.origin === "scenario"),
    cancelled: only((session) => session.status === "cancelled"),
    active: only((session) => session.status === "active"),
    capture: capture ?? "",
  };
}

/** The recorded files that are gone or no longer hold the bytes they were recorded with, apart from the registry. */
async function changedFiles(version: string): Promise<string[]> {
  const before = await hashes(path.join(fixtures, version));
  const after = await hashes(root());
  return Object.keys(before).filter((file) => file !== "cappy-workspace.json" && after[file] !== before[file]);
}

async function inventory(): Promise<Record<string, any>[]> {
  const local = createLocalMcp({ projectDir: harness.project, env: process.env });
  const client = new Client({ name: "cappy-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await local.server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = CallToolResultSchema.parse(await client.callTool({ name: "cappy_inventory", arguments: {} }));
    return (commandEnvelope.parse(result.structuredContent).data?.["items"] ?? []) as Record<string, any>[];
  } finally {
    await client.close();
    await local.close();
  }
}

// Each test launches the simulator, some of them several times; allow for slow, heavily loaded hosts.
describe.each(VERSIONS)("a workspace recorded by Cappy %s", { timeout: 60_000 }, (version) => {
  it("is stored as it was recorded: every file matches its registry entry", async () => {
    const { ["cappy-workspace.json"]: registryHash, ...files } = await hashes(path.join(fixtures, version));
    expect(registryHash).toBeDefined();
    const { managed } = await readJson(path.join(fixtures, version, "cappy-workspace.json"));
    expect(files).toEqual(
      Object.fromEntries(Object.entries(managed as Record<string, { sha256: string }>).map(([file, entry]) => [file, entry.sha256])),
    );
  });

  it("replays its completed session without capture, and rewrites nothing", async () => {
    const { completed } = await restore(version);
    const same = await runCli(harness, ["replay", completed.id, "--no-capture"], { sim: RECORDED_BUILD });
    expect(same.code, JSON.stringify(same.result["error"])).toBe(0);
    expect(same.result["warnings"]).toEqual([]);
    expect(same.result["data"]["events"].map((event: { type: string; t: number }) => [event.type, event.t])).toEqual([
      ["PLAYER_SPAWN", 0],
      ["JUMP", 250],
      ["COIN", 400],
    ]);

    const other = await runCli(harness, ["replay", completed.id, "--no-capture"], { sim: { build: "simulator-build-2" } });
    expect(other.code).toBe(0);
    expect(other.result["warnings"]).toEqual(["session was recorded on build simulator-build-1; replaying on simulator-build-2"]);
    expect(await changedFiles(version)).toEqual([]);
  });

  it("captures its completed session's replay, and marks the interrupted one as failed", async () => {
    const { completed, active } = await restore(version);
    const { code, result } = await runCli(harness, ["replay", completed.id], { sim: RECORDED_BUILD });
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect(result["data"]).toMatchObject({
      captured: true,
      state: "succeeded",
      take: 1,
      source: { kind: "replay", sessionId: completed.id },
    });
    expect(result["warnings"]).toEqual([`marked 1 session(s) left active by an interrupted command as failed: ${active.id}`]);

    // Only the interrupted session was written, as version 2 and with everything else it held.
    expect(await changedFiles(version)).toEqual([`sessions/${active.id}/session.json`]);
    const { origin: _origin, status: _status, ...kept } = active;
    expect(await sessionFile(active.id)).toEqual({
      ...kept,
      schemaVersion: 2,
      origin: { kind: "freeform" },
      state: { kind: "failed", endedAt: expect.any(String) },
    });
  });

  it("refuses to replay the sessions that hold no replay, with 1.x's code and message", async () => {
    const { scenario, cancelled, active } = await restore(version);
    const refusals: readonly (readonly [OldSession, string])[] = [
      [scenario, "completed"],
      [cancelled, "cancelled"],
      [active, "active"],
    ];
    for (const [session, status] of refusals) {
      const { code, result } = await runCli(harness, ["replay", session.id, "--no-capture"], { sim: RECORDED_BUILD });
      expect(code).toBe(1);
      expect(result["error"]).toMatchObject({
        code: "SESSION_NOT_REPLAYABLE",
        message: `session ${session.id} is ${status} and has no stored replay`,
        details: { status },
      });
    }
    expect(await changedFiles(version)).toEqual([]);

    // With capture, the interrupted session is marked as failed first.
    const captured = await runCli(harness, ["replay", active.id], { sim: RECORDED_BUILD });
    expect(captured.code).toBe(1);
    expect(captured.result["error"]).toMatchObject({ code: "SESSION_NOT_REPLAYABLE", details: { status: "failed" } });
  });

  it("compares its capture with a new one, and exports its session's timeline", async () => {
    const { capture, completed } = await restore(version);
    const fresh = await runCli(harness, ["run", "boss_intro", "--param", "difficulty=2"], { sim: RECORDED_BUILD });
    expect(fresh.code, JSON.stringify(fresh.result["error"])).toBe(0);
    expect(fresh.result["data"]["take"]).toBe(2);
    const { code, result } = await runCli(harness, ["compare", capture, fresh.result["data"]["captureId"]]);
    expect(code, JSON.stringify(result["error"])).toBe(0);
    expect(result["data"]).toMatchObject({
      status: "succeeded",
      a: { captureId: capture, take: 1, gameBuild: "simulator-build-1" },
      b: { captureId: fresh.result["data"]["captureId"], take: 2 },
    });

    const timeline = await runCli(harness, ["timeline", "export", completed.id]);
    expect(timeline.code).toBe(0);
  });

  it("is listed by the MCP inventory with the fields 1.x listed", async () => {
    const { completed, scenario, cancelled, active, capture } = await restore(version);
    const listed = async (): Promise<Record<string, unknown>> =>
      Object.fromEntries((await inventory()).filter((item) => item["kind"] !== "log").map((item) => [item["id"], item["record"]]));
    const recordOf = ({ status, origin, startedAt, correlationId }: OldSession): Record<string, unknown> => ({
      kind: "read",
      status,
      origin,
      startedAt,
      correlationId,
    });
    const before = await listed();
    expect(before).toEqual({
      [completed.id]: recordOf(completed),
      [scenario.id]: recordOf(scenario),
      [cancelled.id]: recordOf(cancelled),
      [active.id]: recordOf(active),
      [capture]: expect.objectContaining({ kind: "read", status: "succeeded", take: 1, sessionId: scenario.id }),
    });

    // Once Cappy has written a session as version 2, its record keeps the same fields.
    expect((await runCli(harness, ["run", "boss_intro", "--no-capture"], { sim: RECORDED_BUILD })).code).toBe(0);
    expect((await sessionFile(active.id))["schemaVersion"]).toBe(2);
    expect((await listed())[active.id]).toEqual(recordOf({ ...active, status: "failed" }));
  });

  it("is cleaned as before: failed sessions, a capture with its scenario session, then everything", async () => {
    const { completed, scenario, cancelled, active, capture } = await restore(version);
    const cleaned = async (args: string[]): Promise<string[]> => {
      const { code, result } = await runCli(harness, ["clean", ...args]);
      expect(code, JSON.stringify(result["error"])).toBe(0);
      return result["data"]["items"].map((item: { id: string }) => item.id).sort();
    };
    expect(await cleaned(["--failed", "--dry-run"])).toEqual([cancelled.id, active.id].sort());
    expect(await changedFiles(version)).toEqual([]);

    expect(await cleaned([capture])).toEqual([capture, scenario.id].sort());
    expect((await readdir(path.join(root(), "sessions"))).sort()).toEqual([completed.id, cancelled.id, active.id].sort());
    expect(await cleaned(["--failed"])).toEqual([cancelled.id, active.id].sort());
    expect(await cleaned(["--all"])).toEqual(expect.arrayContaining([completed.id]));
    expect(await readdir(path.join(root(), "sessions"))).toEqual([]);
  });
});
