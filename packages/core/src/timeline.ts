import { z } from "zod";
import type { TimelineEvent } from "./domain.js";

/** How one adapter event type differs between two captures (SPEC 11.8). */
export const timelineDiffEntrySchema = z.strictObject({
  type: z.string().min(1),
  countA: z.int().nonnegative(),
  countB: z.int().nonnegative(),
  /** Occurrences paired by order: the n-th in A with the n-th in B. */
  matched: z.int().nonnegative(),
  /** Times, from A's aligned start, of A's occurrences that B lacks. */
  missingAtMs: z.array(z.number()),
  /** Times, from B's aligned start, of B's occurrences beyond A's count. */
  extraAtMs: z.array(z.number()),
  /** Mean of B's time minus A's over matched occurrences; null when none matched. */
  meanDriftMs: z.number().nullable(),
  /** The matched drift largest in magnitude, with its sign; null when none matched. */
  maxDriftMs: z.number().nullable(),
});
export type TimelineDiffEntry = z.output<typeof timelineDiffEntrySchema>;

/** Milliseconds rounded to the microsecond. */
function roundMs(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

/** The times of each adapter event type, in order of occurrence, measured from `start`. */
function adapterTimesByType(events: readonly TimelineEvent[], start: number): ReadonlyMap<string, readonly number[]> {
  const grouped: Map<string, readonly number[]> = new Map<string, readonly number[]>();
  const ordered: readonly TimelineEvent[] = events
    .filter((entry: TimelineEvent): boolean => entry.source === "adapter")
    .sort((x: TimelineEvent, y: TimelineEvent): number => x.t - y.t || x.seq - y.seq);
  for (const event of ordered) {
    grouped.set(event.type, [...(grouped.get(event.type) ?? []), roundMs(event.t - start)]);
  }
  return grouped;
}

/** Of two drifts, the one larger in magnitude; the first wins a tie. */
function largerDrift(largest: number | null, drift: number): number {
  return largest === null || Math.abs(drift) > Math.abs(largest) ? drift : largest;
}

/**
 * Compare the adapter events of two capture timelines, with times measured
 * from each capture's aligned start. Events of a type are paired in order of
 * occurrence. Types are listed in order of first appearance in A, then B.
 */
export function diffTimelines(
  a: readonly TimelineEvent[],
  startA: number,
  b: readonly TimelineEvent[],
  startB: number,
): TimelineDiffEntry[] {
  const inA: ReadonlyMap<string, readonly number[]> = adapterTimesByType(a, startA);
  const inB: ReadonlyMap<string, readonly number[]> = adapterTimesByType(b, startB);
  const types: ReadonlySet<string> = new Set<string>([...inA.keys(), ...inB.keys()]);
  return [...types].map((type: string): TimelineDiffEntry => {
    const timesA: readonly number[] = inA.get(type) ?? [];
    const timesB: readonly number[] = inB.get(type) ?? [];
    const matched: number = Math.min(timesA.length, timesB.length);
    const drifts: readonly number[] = timesA
      .slice(0, matched)
      .map((time: number, index: number): number => roundMs((timesB[index] ?? time) - time));
    return {
      type,
      countA: timesA.length,
      countB: timesB.length,
      matched,
      missingAtMs: timesA.slice(matched),
      extraAtMs: timesB.slice(matched),
      meanDriftMs: matched === 0 ? null : roundMs(drifts.reduce((total: number, drift: number): number => total + drift, 0) / matched),
      maxDriftMs: drifts.reduce<number | null>(largerDrift, null),
    };
  });
}
