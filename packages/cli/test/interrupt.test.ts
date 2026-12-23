import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manifestSchema } from "@uppercut-labs/cappy-internal-core";
import { RELEASE_FILES, writeFakeObsProgram } from "../../obs/test/portable-support.js";
import {
  type CommandEnvelope,
  type Harness,
  configure,
  createHarness,
  disposeHarness,
  parseEnvelope,
  repoRoot,
  runCli,
  simulatorBin,
} from "./support.js";

/*
 * Ctrl+C against the real CLI in a process of its own (SPEC 19), at every
 * stage of a command: a result on standard output, exit 130, and nothing left
 * running. Windows cannot send SIGINT to one process, so these run elsewhere;
 * scripts/acceptance holds the check for a Windows console.
 */

const cliBin: string = path.join(repoRoot, "packages/cli/dist/bin.js");
const windowsHost: string = pathToFileURL(fileURLToPath(new URL("windows-host.mjs", import.meta.url))).href;
const VERSION: string = "33.0.3";
const GAME: string = "Demo Game (DEBUG):Engine:demo.exe";

let harness: Harness;
let home: string;
let cappy: ChildProcess | undefined;

beforeEach(async () => {
  harness = await createHarness("cappy-interrupt-");
  home = path.join(harness.project, "portable");
});

afterEach(async () => {
  for (const pid of [cappy?.pid, await gamePid(), await obsPid()]) {
    if (pid !== undefined && isAlive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
  cappy = undefined;
  await disposeHarness(harness);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function numberIn(file: string): Promise<number | undefined> {
  const text: string = await readFile(file, "utf8").catch((): string => "");
  return text === "" ? undefined : Number(text);
}

const gamePid = (): Promise<number | undefined> => numberIn(path.join(harness.project, "game.pid"));

/** A process ID that must be there: PID 0 would signal the test's own process group. */
function known(pid: number | undefined): number {
  if (pid === undefined) {
    throw new Error("the process never started");
  }
  return pid;
}

let lastObsPid: number | undefined;
/** The portable OBS Cappy started, remembered after Cappy has forgotten it. */
async function obsPid(): Promise<number | undefined> {
  const text: string = await readFile(path.join(home, "instance.json"), "utf8").catch((): string => "");
  const running: unknown = text.endsWith("}") ? (JSON.parse(text) as Record<string, unknown>)["obsPid"] : undefined;
  lastObsPid = typeof running === "number" ? running : lastObsPid;
  return lastObsPid;
}

/** A game that writes down its process ID and then is the simulator, or nothing that ever connects. */
async function writeGame(kind: "connects" | "never connects"): Promise<{ command: string; args: string[] }> {
  const file: string = path.join(harness.project, "game.mjs");
  const rest: string =
    kind === "connects" ? `await import(${JSON.stringify(pathToFileURL(simulatorBin).href)});` : "setInterval(() => undefined, 1000);";
  await writeFile(
    file,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(path.join(harness.project, "game.pid"))}, String(process.pid));\n${rest}\n`,
  );
  return { command: process.execPath, args: [file] };
}

type Project = {
  readonly game?: "connects" | "never connects";
  readonly portable?: boolean;
};

async function setUp({ game = "connects", portable = false }: Project = {}): Promise<void> {
  lastObsPid = undefined;
  await configure(
    harness,
    {},
    {
      game: await writeGame(game),
      timeouts: { connectMs: 60_000, readyMs: 60_000, obsMs: 1_000, processMs: 60_000 },
      ...(portable
        ? {
            obs: { portable: true },
            presets: { trailer: { recorder: { kind: "obs", window: { title: "Demo Game" }, managed: true } } },
            defaultPreset: "trailer",
          }
        : {}),
    },
  );
  if (portable) {
    for (const [name, contents] of Object.entries(RELEASE_FILES)) {
      const file: string = path.join(home, VERSION, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    await writeFakeObsProgram(path.join(home, VERSION), "serves");
  }
}

type Running = {
  readonly ended: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string }>;
};

function start(args: readonly string[], sim: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}): Running {
  const child: ChildProcess = spawn(process.execPath, ["--import", windowsHost, cliBin, ...args, "--json", "-C", harness.project], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      CAPPY_OBS_HOME: home,
      FAKE_OBS_WINDOWS: JSON.stringify([GAME]),
      CAPPY_SIM_OPTIONS: JSON.stringify(sim),
      ...env,
    },
  });
  cappy = child;
  let stdout: string = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  return { ended: new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal, stdout }))) };
}

/** Wait for a moment in the command, and fail at once if the command ends before it. */
async function reach(running: Running, moment: () => boolean | Promise<boolean>): Promise<void> {
  let early: string | undefined;
  void running.ended.then(({ stdout }): void => {
    early = stdout;
  });
  for (const deadline: number = Date.now() + 15_000; !(await moment());) {
    if (early !== undefined || Date.now() > deadline) {
      throw new Error(`the command did not get there: ${early ?? "timed out"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The cancelled command's one result. Its game and its OBS are gone by the time it has returned. */
async function expectCancelled(running: Running): Promise<Extract<CommandEnvelope, { kind: "failed" }>> {
  const { code, signal, stdout } = await running.ended;
  expect({ code, signal }).toEqual({ code: 130, signal: null });
  const result = parseEnvelope(stdout);
  expect(result).toMatchObject({ kind: "failed", error: { code: "OPERATION_CANCELLED" } });
  for (const pid of [await gamePid(), await obsPid()]) {
    expect(pid === undefined || !isAlive(pid)).toBe(true);
  }
  if (existsSync(home)) {
    expect((await readdir(home)).sort()).toEqual([VERSION, "recordings"]);
  }
  return result as Extract<CommandEnvelope, { kind: "failed" }>;
}

const readJson = async (relative: string): Promise<Record<string, any>> =>
  JSON.parse(await readFile(path.join(harness.project, ".cappy", relative), "utf8")) as Record<string, any>;

/** The sessions on disk. A session whose folder is there and whose file is not yet is still being saved. */
async function savedSessions(): Promise<readonly Record<string, any>[]> {
  const folder: string = path.join(harness.project, ".cappy/sessions");
  const ids: string[] = await readdir(folder).catch((): string[] => []);
  const saved: string[] = ids.filter((id: string): boolean => existsSync(path.join(folder, id, "session.json")));
  return Promise.all(saved.map((id: string) => readJson(`sessions/${id}/session.json`)));
}

async function recordedSessionId(): Promise<string> {
  const { result } = await runCli(harness, ["record", "--duration", "0.1"]);
  return result["data"]["session"]["id"] as string;
}

describe.skipIf(process.platform === "win32")("Ctrl+C", { timeout: 60_000 }, () => {
  it.each([
    ["run", ["run", "boss_intro"]],
    ["record", ["record", "--capture"]],
  ])("%s closes the portable OBS while it is still starting", async (_name, args) => {
    await setUp({ portable: true });
    const running: Running = start(args, {}, { FAKE_OBS_LOADING: JSON.stringify({ untilMs: 30_000 }) });
    await reach(running, async () => (await obsPid()) !== undefined);
    cappy?.kill("SIGINT");
    await expectCancelled(running);
    // The game was never launched.
    expect(await gamePid()).toBeUndefined();
  });

  it.each([
    ["run", ["run", "boss_intro"]],
    ["record", ["record", "--capture"]],
  ])("%s closes the portable OBS while the game is launching", async (_name, args) => {
    await setUp({ portable: true, game: "never connects" });
    const running: Running = start(args);
    await reach(running, async () => (await gamePid()) !== undefined);
    expect(await obsPid()).toBeDefined();
    cappy?.kill("SIGINT");
    await expectCancelled(running);
  });

  it.each([
    ["run --no-capture", ["run", "boss_intro", "--no-capture"]],
    ["record", ["record"]],
    ["scenarios", ["scenarios"]],
    ["batch", ["batch", "jobs.json"]],
    ["compare-builds", ["compare-builds", "boss_intro", "base", "b"]],
    ["replay --no-capture", ["replay", "SESSION", "--no-capture"]],
    ["replay", ["replay", "SESSION"]],
  ])("%s ends a game that has not connected yet", async (_name, args) => {
    await setUp();
    const sessionId: string = args.includes("SESSION") ? await recordedSessionId() : "";
    const file: string = path.join(harness.project, "cappy.config.json");
    const config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...config, builds: { b: {} }, game: await writeGame("never connects") }));
    await writeFile(path.join(harness.project, "jobs.json"), JSON.stringify([{ scenario: "boss_intro" }, { scenario: "menu_idle" }]));
    await writeFile(path.join(harness.project, "game.pid"), "");
    const running: Running = start(args.map((arg: string): string => (arg === "SESSION" ? sessionId : arg)));
    await reach(running, async () => (await gamePid()) !== undefined);
    cappy?.kill("SIGINT");
    await expectCancelled(running);
  });

  it.each([
    ["run", ["run", "boss_intro"]],
    ["run --no-capture", ["run", "boss_intro", "--no-capture"]],
    ["record", ["record"]],
  ])("%s does not wait for an adapter that is still preparing", async (_name, args) => {
    await setUp();
    const running: Running = start(args, { neverReady: true });
    await reach(running, async () => (await savedSessions()).length === 1);
    cappy?.kill("SIGINT");
    await expectCancelled(running);
    expect((await savedSessions()).map((session) => session["state"].kind)).toEqual(["cancelled"]);
    expect(harness.obs.requests.map((request) => request.requestType)).not.toContain("StartRecord");
  });

  it("closes the portable OBS while the adapter is preparing", async () => {
    await setUp({ portable: true });
    const running: Running = start(["run", "boss_intro"], { neverReady: true });
    await reach(running, async () => (await savedSessions()).length === 1);
    cappy?.kill("SIGINT");
    const { data } = await expectCancelled(running);
    expect(await readJson(String(data?.["manifest"]))).toMatchObject({ status: "cancelled", artifacts: [] });
  });

  /** Whether the portable OBS has recorded for a moment. */
  const isRecording = (): boolean => existsSync(path.join(home, VERSION, "bin/64bit/recording"));

  it("keeps what the portable OBS recorded as the cancelled capture's master", async () => {
    await setUp({ portable: true });
    const running: Running = start(["run", "boss_intro"], { timeScale: 100 });
    await reach(running, isRecording);
    cappy?.kill("SIGINT");
    const { data, warnings } = await expectCancelled(running);
    expect(warnings).toEqual([]);
    const manifest = await readJson(String(data?.["manifest"]));
    expect(manifestSchema.safeParse(manifest).error).toBeUndefined();
    const master: string = `captures/${String(data?.["captureId"])}/master.mkv`;
    expect(manifest).toMatchObject({ status: "cancelled", artifacts: [{ role: "master", path: master, source: { tool: "obs" } }] });
    expect(data?.["artifacts"]).toEqual(manifest["artifacts"]);
    expect(await readFile(path.join(harness.project, ".cappy", master), "utf8")).toBe("fake master recording");
    expect(await readdir(path.join(home, "recordings"))).toEqual([]);
  });

  it("cancels the same way when its terminal is closed", async () => {
    await setUp({ portable: true });
    const running: Running = start(["run", "boss_intro"], { timeScale: 100 });
    await reach(running, isRecording);
    const [game, obs] = [known(await gamePid()), known(await obsPid())];
    cappy?.kill("SIGHUP");
    const { data } = await expectCancelled(running);
    expect(data?.["artifacts"]).toMatchObject([{ role: "master" }]);
    expect([isAlive(game), isAlive(obs)]).toEqual([false, false]);
  });

  it("keeps it in the cancelled session of record --capture", async () => {
    await setUp({ portable: true });
    const running: Running = start(["record", "--capture"]);
    await reach(running, isRecording);
    cappy?.kill("SIGINT");
    const { data } = await expectCancelled(running);
    const [session] = await savedSessions();
    expect(session).toMatchObject({ state: { kind: "cancelled" } });
    expect(data?.["master"]).toMatchObject({ role: "master", path: `sessions/${String(session?.["id"])}/master.mkv` });
    expect(await readdir(path.join(home, "recordings"))).toEqual([]);
  });

  it("leaves the file where it is, and names it, when OBS never confirms that it stopped", async () => {
    await setUp({ portable: true });
    const running: Running = start(["run", "boss_intro"], { timeScale: 100 }, { FAKE_OBS_RECORDING: JSON.stringify({ neverStops: true }) });
    await reach(running, isRecording);
    cappy?.kill("SIGINT");
    const { data, warnings } = await expectCancelled(running);
    const [file, ...others] = await readdir(path.join(home, "recordings"));
    expect(others).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining(path.join(home, "recordings", file ?? ""))]);
    expect(await readJson(String(data?.["manifest"]))).toMatchObject({
      status: "cancelled",
      artifacts: [],
      result: { warnings },
    });
  });

  it("leaves a cancelled recording in the user's own OBS alone", async () => {
    await setUp();
    const running: Running = start(["run", "boss_intro"], { timeScale: 100 });
    await reach(running, () => harness.obs.recording);
    cappy?.kill("SIGINT");
    const { data, warnings } = await expectCancelled(running);
    expect(warnings).toEqual([]);
    expect(await readJson(String(data?.["manifest"]))).toMatchObject({ status: "cancelled", artifacts: [] });
    expect(await readdir(harness.obsOutput)).toHaveLength(1);
  });

  it("ends the game and the portable OBS at once on a second Ctrl+C", async () => {
    await setUp({ portable: true });
    const running: Running = start(["run", "boss_intro"], { timeScale: 100 }, { FAKE_OBS_RECORDING: JSON.stringify({ neverStops: true }) });
    await reach(running, isRecording);
    const [game, obs] = [known(await gamePid()), known(await obsPid())];
    cappy?.kill("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 200));
    cappy?.kill("SIGINT");
    expect(await running.ended).toMatchObject({ code: 130, stdout: "" });
    await expect.poll(() => [isAlive(game), isAlive(obs)]).toEqual([false, false]);
  });
});

/*
 * In a terminal Ctrl+C goes to the game as well, and the game may act on it
 * first. The signal goes to the game here, and to Cappy a moment later.
 */
describe.skipIf(process.platform === "win32")("Ctrl+C that reaches the game first", { timeout: 60_000 }, () => {
  const endings = ["disconnect", "fail"] as const;
  const commands: readonly (readonly [string, readonly string[]])[] = [
    ["run", ["run", "boss_intro"]],
    ["run --no-capture", ["run", "boss_intro", "--no-capture"]],
    ["record", ["record"]],
    ["replay", ["replay", "SESSION"]],
    ["replay --no-capture", ["replay", "SESSION", "--no-capture"]],
  ];
  const cases = commands.flatMap(([name, args]) => endings.map((ending) => [name, ending, args] as const));

  it.each(cases)("%s is cancelled when the game's answer is to %s", async (_name, onInterrupt, args) => {
    await setUp();
    const sessionId: string = args.includes("SESSION") ? await recordedSessionId() : "";
    await writeFile(path.join(harness.project, "game.pid"), "");
    const running: Running = start(
      args.map((arg: string): string => (arg === "SESSION" ? sessionId : arg)),
      { timeScale: 100, onInterrupt },
    );
    // Playback leaves no trace of its start, so give the operation time to start.
    await reach(running, async () => (await gamePid()) !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    process.kill(known(await gamePid()), "SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 150));
    cappy?.kill("SIGINT");
    const { data } = await expectCancelled(running);
    if (data?.["manifest"] !== undefined) {
      expect((await readJson(String(data["manifest"])))["status"]).toBe("cancelled");
    }
    const states: unknown[] = (await savedSessions()).map((session) => session["state"].kind);
    expect(states).toEqual([sessionId === "" ? "cancelled" : "completed"]);
  });

  it("is cancelled when the game quits before it connects", async () => {
    await setUp({ game: "never connects" });
    const running: Running = start(["scenarios"]);
    await reach(running, async () => (await gamePid()) !== undefined);
    process.kill(known(await gamePid()), "SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 150));
    cappy?.kill("SIGINT");
    await expectCancelled(running);
  });

  it.each([
    ["disconnect", "ADAPTER_DISCONNECTED"],
    ["fail", "ADAPTER_OPERATION_FAILED"],
  ])("a game that does %s with no Ctrl+C is still a failure", async (onInterrupt, code) => {
    await setUp();
    const running: Running = start(["run", "boss_intro"], { timeScale: 100, onInterrupt });
    await reach(running, () => harness.obs.recording);
    process.kill(known(await gamePid()), "SIGINT");
    const ended = await running.ended;
    expect(ended.code).toBe(1);
    const result = parseEnvelope(ended.stdout);
    expect(result).toMatchObject({ kind: "failed", error: { code }, data: { state: "failed" } });
  });
});
