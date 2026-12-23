import { z } from "zod";

/*
 * What the helper program prints: one JSON object per line. The Swift side is
 * native/Events.swift, and native/README.md describes the exchange.
 */

/** The version of these lines. A helper that speaks another one is refused. */
export const HELPER_PROTOCOL_VERSION = 1 as const;

export const checkSchema = z.object({
  kind: z.literal("check"),
  protocolVersion: z.literal(HELPER_PROTOCOL_VERSION),
  screenRecording: z.boolean(),
});
export type CheckMessage = z.output<typeof checkSchema>;

const startedSchema = z.object({
  kind: z.literal("started"),
  window: z.object({ application: z.string(), bundleIdentifier: z.string(), title: z.string() }),
  width: z.int().positive(),
  height: z.int().positive(),
});
export type StartedMessage = z.output<typeof startedSchema>;

/** Below zero when the file starts at a sound that is still a few milliseconds ahead. */
const clockSchema = z.object({ kind: z.literal("clock"), sinceFirstFrameMs: z.number() });
export type ClockMessage = z.output<typeof clockSchema>;

const stoppedSchema = z.object({
  kind: z.literal("stopped"),
  reason: z.enum(["requested", "window-closed", "failed"]),
  message: z.string().optional(),
  frames: z.int().nonnegative(),
});
export type StoppedMessage = z.output<typeof stoppedSchema>;

const errorSchema = z.object({
  kind: z.literal("error"),
  code: z.enum(["window-not-found", "screen-recording-denied", "failed"]),
  message: z.string(),
  applications: z.array(z.string()).optional(),
  titles: z.array(z.string()).optional(),
});
export type ErrorMessage = z.output<typeof errorSchema>;

export const recordingMessageSchema = z.discriminatedUnion("kind", [startedSchema, clockSchema, stoppedSchema, errorSchema]);
export type RecordingMessage = z.output<typeof recordingMessageSchema>;

/** A line's JSON value, or undefined when it is not JSON. */
export function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
