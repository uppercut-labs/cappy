import { execFileSync, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/*
 * The macOS helper program itself. Nothing here opens a window or records:
 * tests/integration/window-recorder.test.ts does that.
 */

const packageDir: string = fileURLToPath(new URL("..", import.meta.url));
const recorder: string = path.join(packageDir, "prebuilt/cappy-window-recorder");

function notHere(): string | undefined {
  return process.platform === "darwin" && process.arch === "arm64"
    ? undefined
    : `needs Apple silicon macOS, and this is ${process.platform} ${process.arch}`;
}
const skipReason: string | undefined = notHere();
const reasonNote: string = skipReason === undefined ? "" : ` (skipped: ${skipReason})`;

function run(
  args: readonly string[],
  input: string = "",
): { readonly status: number | null; readonly lines: readonly unknown[]; readonly stderr: string } {
  const result = spawnSync(recorder, args, { encoding: "utf8", input, timeout: 20_000 });
  return {
    status: result.status,
    stderr: result.stderr,
    lines: result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line: string): unknown => JSON.parse(line)),
  };
}

describe("the committed window recorder", () => {
  it("was built from the sources beside it", async () => {
    const { recorderProblem } = (await import(path.join(packageDir, "../../scripts/window-recorder.mjs"))) as {
      recorderProblem: () => string | undefined;
    };
    expect(recorderProblem()).toBeUndefined();
  });
});

describe.skipIf(skipReason !== undefined)(`the window recorder program${reasonNote}`, () => {
  let directory: string;

  // A checkout copied from Windows has lost the executable bit, which Cappy also restores before it starts the program.
  beforeAll(() => chmod(recorder, 0o755));

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "cappy-recorder-program-")));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("answers its version with the hash of its sources", async () => {
    const { sourceHash } = (await import(path.join(packageDir, "../../scripts/window-recorder.mjs"))) as { sourceHash: () => string };
    expect(run(["version"])).toMatchObject({ status: 0, lines: [{ kind: "version", protocolVersion: 1, sourceSha256: sourceHash() }] });
  });

  it("looks up the Screen Recording permission", () => {
    expect(run(["check"])).toMatchObject({
      status: 0,
      lines: [{ kind: "check", protocolVersion: 1, screenRecording: expect.any(Boolean) }],
    });
  });

  it("explains wrong arguments and records nothing", () => {
    for (const args of [
      [],
      ["film"],
      ["record"],
      ["record", "--application", "x"],
      ["record", "--application", "x", "--output", "relative.mp4"],
      ["record", "--fps", "0"],
    ]) {
      const { status, lines, stderr } = run(args);
      expect([status, lines]).toEqual([2, []]);
      expect(stderr).toContain("Usage: cappy-window-recorder");
    }
  });

  it("ends by itself when standard input is closed before a window appears", () => {
    const { lines } = run([
      "record",
      "--application",
      "no such application",
      "--wait-ms",
      "15000",
      "--output",
      path.join(directory, "a.mp4"),
    ]);
    // Without the permission it refuses before it waits.
    expect(lines).toEqual([
      lines.length === 1 && (lines[0] as { kind: string }).kind === "error"
        ? expect.objectContaining({ code: "screen-recording-denied" })
        : { kind: "stopped", reason: "requested", frames: 0 },
    ]);
  });

  it("chooses the window by the documented rules", async () => {
    // A program of several files starts in the one named main.swift.
    await copyFile(path.join(packageDir, "test/window-match.swift"), path.join(directory, "main.swift"));
    const program: string = path.join(directory, "window-match");
    execFileSync("xcrun", [
      "swiftc",
      "-swift-version",
      "5",
      "-o",
      program,
      path.join(packageDir, "native/WindowMatch.swift"),
      path.join(directory, "main.swift"),
    ]);
    const result = spawnSync(program, [], { encoding: "utf8" });
    expect([result.status, result.stdout]).toEqual([0, ""]);
  }, 120_000);
});
