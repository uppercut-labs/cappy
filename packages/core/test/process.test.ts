import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ChildExit, ManagedProcess, runProcess } from "@uppercut-labs/cappy-internal-core";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "cappy-process-"));
});

afterEach(async () => {
  for (const name of ["parent", "grandchild"]) {
    const pid: number | undefined = await pidIn(name);
    if (pid !== undefined && isAlive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
  // Windows keeps the folder of a process that was just ended busy for a moment.
  await rm(directory, { recursive: true, force: true, maxRetries: 10 });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function pidIn(name: string): Promise<number | undefined> {
  const file: string = path.join(directory, name);
  return existsSync(file) ? Number(await readFile(file, "utf8")) : undefined;
}

async function startedPid(name: string): Promise<number> {
  const pid: number | undefined = await pidIn(name);
  if (pid === undefined) {
    throw new Error(`the ${name} never started`);
  }
  return pid;
}

/** A program that starts a child, which holds the same output open, and then goes on (or exits) itself. */
function parentProgram(ending: "waits" | "exits"): readonly string[] {
  const grandchild: string = `require("node:fs").writeFileSync(${JSON.stringify(path.join(directory, "grandchild"))}, String(process.pid)); setInterval(() => undefined, 1000);`;
  const parent: string = `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(path.join(directory, "parent"))}, String(process.pid));
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: ["ignore", "inherit", "inherit"] })${ending === "exits" ? ".unref()" : ""};
    ${ending === "exits" ? "" : "setInterval(() => undefined, 1000);"}`;
  return ["-e", parent];
}

/**
 * A launcher that is not Node, starts a game, and ends before it. On Windows, Node ends its own children when it ends,
 * and a shell does not. The game quits `quitsAfterMs` after it started, or never.
 */
async function launcher(quitsAfterMs?: number): Promise<{ readonly command: string; readonly args: readonly string[] }> {
  const game: string = path.join(directory, "game.cjs");
  const ending: string =
    quitsAfterMs === undefined
      ? ""
      : `setTimeout(() => { fs.writeFileSync(${JSON.stringify(path.join(directory, "saved"))}, ""); process.exit(); }, ${quitsAfterMs});`;
  await writeFile(
    game,
    `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path.join(directory, "grandchild"))}, String(process.pid)); setInterval(() => undefined, 1000); ${ending}`,
  );
  return process.platform === "win32"
    ? {
        command: "powershell.exe",
        args: ["-NoProfile", "-Command", `Start-Process '${process.execPath}' -ArgumentList '"${game}"' -WindowStyle Hidden`],
      }
    : { command: "/bin/sh", args: ["-c", `"${process.execPath}" "${game}" > /dev/null 2>&1 &`] };
}

/** Generous: on a busy Windows computer, starting PowerShell alone can take seconds. */
const LAUNCHER_TIMEOUT_MS: number = 60_000;

describe("a game whose launcher ended first", { timeout: LAUNCHER_TIMEOUT_MS }, () => {
  async function launched(quitsAfterMs?: number): Promise<{ readonly process: ManagedProcess; readonly game: number }> {
    const { command, args } = await launcher(quitsAfterMs);
    const started = ManagedProcess.start(command, args, { cwd: directory, env: process.env, mayLeaveChildren: true });
    const exit: ChildExit = await started.exited;
    expect(exit).toMatchObject({ exitCode: 0 });
    await expect.poll(() => pidIn("grandchild"), { timeout: 20_000 }).toBeGreaterThan(0);
    return { process: started, game: await startedPid("grandchild") };
  }

  it("is ended when Cappy stops it", async () => {
    const { process: started, game } = await launched();
    expect(isAlive(game)).toBe(true);
    const stopped = await started.stop(0);
    expect(stopped).toMatchObject({ exitCode: 0 });
    expect(stopped.cleanupError).toBeUndefined();
    await expect.poll(() => isAlive(game)).toBe(false);
  });

  it("gets the same time to quit by itself", async () => {
    const { process: started, game } = await launched(4_000);
    await started.stop(20_000);
    expect(isAlive(game)).toBe(false);
    expect(existsSync(path.join(directory, "saved"))).toBe(true);
  });
});

describe("stopping a command", { timeout: LAUNCHER_TIMEOUT_MS }, () => {
  it("ends it with what it started, while it runs", async () => {
    const started = ManagedProcess.start(process.execPath, parentProgram("waits"), {
      cwd: directory,
      env: process.env,
      mayLeaveChildren: true,
    });
    await expect.poll(() => pidIn("grandchild"), { timeout: 20_000 }).toBeGreaterThan(0);
    await started.stop(0);
    for (const name of ["parent", "grandchild"]) {
      const pid: number = await startedPid(name);
      await expect.poll(() => isAlive(pid)).toBe(false);
    }
  });

  it("leaves a process alone that it did not start", async () => {
    const bystander: ChildProcess = spawn(process.execPath, parentProgram("waits"), {
      stdio: "ignore",
      detached: process.platform !== "win32",
    });
    await expect.poll(() => pidIn("grandchild"), { timeout: 20_000 }).toBeGreaterThan(0);
    const started = ManagedProcess.start(process.execPath, ["-e", "0"], { cwd: directory, env: process.env, mayLeaveChildren: true });
    await started.exited;
    await started.stop(0);
    expect(isAlive(await startedPid("parent"))).toBe(true);
    expect(isAlive(await startedPid("grandchild"))).toBe(true);
    bystander.kill("SIGKILL");
  });
});

/** The command has ended and what it started holds its output open, so nothing else ends the wait. */
describe.runIf(process.platform === "win32")("runProcess on Windows", () => {
  it(
    "ends whatever the command started when it times out, also when the command itself has ended",
    async () => {
      const game: string = path.join(directory, "game.cjs");
      await writeFile(
        game,
        `require("node:fs").writeFileSync(${JSON.stringify(path.join(directory, "grandchild"))}, String(process.pid)); setInterval(() => undefined, 1000);`,
      );
      // `start /b` shares the output of cmd, which ends at once.
      const run = await runProcess("cmd.exe", ["/d", "/c", "start", "/b", process.execPath, game], { timeoutMs: 3_000 });
      expect(run.timedOut).toBe(true);
      const grandchild: number = await startedPid("grandchild");
      await expect.poll(() => isAlive(grandchild)).toBe(false);
    },
    LAUNCHER_TIMEOUT_MS,
  );
});

describe.skipIf(process.platform === "win32")("runProcess", () => {
  it.each(["waits", "exits"] as const)(
    "ends whatever the command started when it times out, also when the command itself %s",
    async (ending) => {
      const run = await runProcess(process.execPath, parentProgram(ending), { timeoutMs: 1_500 });
      expect(run.timedOut).toBe(true);
      const grandchild: number = await startedPid("grandchild");
      await expect.poll(() => isAlive(grandchild)).toBe(false);
    },
    10_000,
  );

  // The command is in its own process group, so a terminal's Ctrl+C reaches Cappy alone.
  it.each(["SIGINT", "SIGTERM"] as const)(
    "ends its command when %s ends Cappy",
    async (signal) => {
      const core: string = new URL("../dist/index.js", import.meta.url).href;
      const script: string = `
      const { runProcess } = await import(${JSON.stringify(core)});
      await runProcess(process.execPath, ${JSON.stringify(parentProgram("waits"))});`;
      const cappy: ChildProcess = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: "ignore",
        cwd: path.dirname(fileURLToPath(import.meta.url)),
      });
      const ended = new Promise<NodeJS.Signals | null>((resolve) => cappy.once("exit", (_code, by) => resolve(by)));
      await expect.poll(() => pidIn("grandchild"), { timeout: 5_000 }).toBeGreaterThan(0);
      cappy.kill(signal);
      expect(await ended).toBe(signal);
      for (const name of ["parent", "grandchild"]) {
        const pid: number = await startedPid(name);
        await expect.poll(() => isAlive(pid)).toBe(false);
      }
    },
    10_000,
  );
});
