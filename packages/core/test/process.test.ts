import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runProcess } from "@uppercut-labs/cappy-internal-core";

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
  await rm(directory, { recursive: true, force: true });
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
