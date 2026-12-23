#!/usr/bin/env node
// Build the macOS window recorder, the Swift command-line tool in packages/window/native, into
// packages/window/prebuilt. The result is committed, because a release may be packed on any platform.
//
//   node scripts/window-recorder.mjs          build it (Apple silicon macOS with Xcode's Swift)
//   node scripts/window-recorder.mjs --check  fail unless the committed build matches the sources
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RECORDER_NAME = "cappy-window-recorder";
export const nativeDir = path.join(root, "packages/window/native");
export const prebuiltRecorder = path.join(root, "packages/window/prebuilt", RECORDER_NAME);

// ScreenCaptureKit reports a window's pixel scale from macOS 14 on.
const COMPILER_ARGS = ["-O", "-whole-module-optimization", "-swift-version", "5", "-target", "arm64-apple-macosx14.0"];
/** The built program holds this text and the hash of its sources, so the two can be compared on any platform. */
const MARKER = `${RECORDER_NAME} sources sha256:`;

/** SHA-256 over the Swift files in a directory and the compiler arguments, independent of line endings. */
export function sourceHash(directory = nativeDir) {
  const hash = createHash("sha256").update(COMPILER_ARGS.join(" "));
  for (const name of readdirSync(directory)
    .filter((file) => file.endsWith(".swift"))
    .sort()) {
    hash.update(`\0${name}\0`).update(readFileSync(path.join(directory, name), "utf8").replaceAll("\r\n", "\n"));
  }
  return hash.digest("hex");
}

/** The source hash a built recorder carries, or undefined when the file is missing or is not one. */
export function builtFrom(binary) {
  let bytes;
  try {
    bytes = readFileSync(binary, "latin1");
  } catch (cause) {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  }
  return new RegExp(`${MARKER}([a-f0-9]{64})`).exec(bytes)?.[1];
}

/** Why a built recorder may not ship with the sources in a directory, or undefined when it may. */
export function recorderProblem(binary = prebuiltRecorder, directory = nativeDir) {
  const actual = builtFrom(binary);
  if (actual === sourceHash(directory)) return undefined;
  const reason = actual === undefined ? "is missing" : "was built from other sources";
  return `the macOS window recorder ${reason}: run "npm run build:window-recorder" on Apple silicon macOS and commit packages/window/prebuilt/${RECORDER_NAME}`;
}

function buildRecorder() {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("the window recorder builds only on Apple silicon macOS");
  }
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cappy-window-recorder-"));
  try {
    const buildInfo = path.join(scratch, "BuildInfo.swift");
    const built = path.join(scratch, RECORDER_NAME);
    writeFileSync(
      buildInfo,
      `let sourceMarker: String = "${MARKER}${sourceHash()}"\nlet sourceSha256: String = String(sourceMarker.suffix(64))\n`,
    );
    const sources = readdirSync(nativeDir)
      .filter((file) => file.endsWith(".swift"))
      .sort()
      .map((file) => path.join(nativeDir, file));
    execFileSync("xcrun", ["swiftc", ...COMPILER_ARGS, "-o", built, ...sources, buildInfo], { stdio: "inherit" });
    execFileSync("strip", ["-x", built], { stdio: "inherit" });
    // Stripping breaks the linker's signature, and Apple silicon runs nothing unsigned.
    execFileSync("codesign", ["--force", "--sign", "-", "--identifier", "com.uppercut-labs.cappy.window-recorder", built], {
      stdio: "inherit",
    });
    mkdirSync(path.dirname(prebuiltRecorder), { recursive: true });
    // A new file, not new bytes in the old one: macOS remembers the signature of a file it has run.
    rmSync(prebuiltRecorder, { force: true });
    copyFileSync(built, prebuiltRecorder);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "--check") buildRecorder();
  const problem = recorderProblem();
  if (problem !== undefined) {
    process.stderr.write(`${problem}\n`);
    process.exit(1);
  }
  process.stdout.write(`${path.relative(root, prebuiltRecorder)} matches its sources\n`);
}
