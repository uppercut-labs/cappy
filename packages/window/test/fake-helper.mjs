#!/usr/bin/env node
/*
 * A stand-in for the macOS helper program, speaking its lines on any platform. The first argument is JSON
 * that selects how it behaves; the rest are the real program's arguments.
 *
 *   screenRecording  what `check` reports (default true)
 *   refuse           an error code to give instead of starting
 *   neverStarts      stay silent, as when no window ever comes
 *   endsAfterMs      end the recording without being asked, with `endReason`
 *   crashesAfterMs   exit in the middle of the recording without a word
 *   frames           frames in the file (default 60)
 *   master           text to write as the file
 *   firstFrameAheadMs  how far in the future the first frame lies when the recording starts
 *   garbledClock     answer the clock with something that is not a time
 *   log              file that collects one line per event, for order checks
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers";

const behavior = JSON.parse(process.argv[2] ?? "{}");
const [command, ...rest] = process.argv.slice(3);
const options = Object.fromEntries(rest.flatMap((value, index) => (index % 2 === 0 ? [[value.replace(/^--/, ""), rest[index + 1]]] : [])));

function say(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function note(line) {
  if (behavior.log !== undefined) appendFileSync(behavior.log, `${line}\n`);
}

function end(reason) {
  const frames = behavior.frames ?? 60;
  if (frames > 0) writeFileSync(options.output, (behavior.master ?? "window recording").padEnd(2048, "m"));
  note(`stopped ${reason}`);
  say({ kind: "stopped", reason, frames });
  process.exit(reason === "failed" ? 1 : 0);
}

if (command === "check") {
  say({ kind: "check", protocolVersion: behavior.protocolVersion ?? 1, screenRecording: behavior.screenRecording ?? true });
} else if (command === "record") {
  note(`record ${JSON.stringify(options)}`);
  if (behavior.refuse !== undefined) {
    say({ kind: "error", code: behavior.refuse, message: `refused: ${behavior.refuse}`, applications: ["Finder"] });
    process.exit(1);
  }
  let startedAt;
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      if (line === "clock")
        say({ kind: "clock", sinceFirstFrameMs: behavior.garbledClock === true ? "soon" : performance.now() - startedAt });
    })
    .on("close", () => end("requested"));
  process.on("SIGTERM", () => end("requested"));
  if (behavior.neverStarts !== true) {
    process.stdout.write("a line that is not part of the protocol\n");
    startedAt = performance.now() + (behavior.firstFrameAheadMs ?? 0);
    note("started");
    say({
      kind: "started",
      window: { application: options.application, bundleIdentifier: "com.example.game", title: "Example" },
      width: 1280,
      height: 720,
    });
    if (behavior.endsAfterMs !== undefined) setTimeout(() => end(behavior.endReason), behavior.endsAfterMs);
    if (behavior.crashesAfterMs !== undefined) setTimeout(() => process.exit(3), behavior.crashesAfterMs);
  }
} else {
  process.stderr.write(`unknown command ${command}\n`);
  process.exit(2);
}
