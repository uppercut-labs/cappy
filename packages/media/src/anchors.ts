import { type TimelineEvent, timelineEventSchema } from "@uppercut-labs/cappy-internal-core";
import { z } from "zod";
import { isRecord } from "./guards.js";

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
type Scalar = z.output<typeof scalar>;

/**
 * A derivative time given relative to a timeline event (SPEC 13, "Event
 * anchors"): the `occurrence`-th event of type `event` whose payload matches
 * every `where` condition, plus `offset` seconds.
 */
export const eventAnchorSchema = z.strictObject({
  event: timelineEventSchema.shape.type,
  /** Seconds after the event; negative is before it. */
  offset: z.number().default(0),
  /** 1-based, the last matching event, or every matching event (one output each). */
  occurrence: z.union([z.int().positive(), z.literal("last"), z.literal("every")]).default(1),
  /** Dot-separated payload paths, each compared with strict equality. */
  where: z.record(z.string().regex(/^[^.]+(\.[^.]+)*$/, "use a dot-separated payload path"), scalar).optional(),
});
export type EventAnchor = z.output<typeof eventAnchorSchema>;

/** Seconds from the start of the master, or an event anchor. */
export const derivativeTimeSchema = z.union([z.number().nonnegative(), eventAnchorSchema]);
export type DerivativeTime = z.output<typeof derivativeTimeSchema>;

type MissingValue = { readonly kind: "missing" };
type FoundValue = { readonly kind: "found"; readonly value: unknown };
type ValueLookup = MissingValue | FoundValue;

function valueAt(payload: unknown, dottedPath: string): ValueLookup {
  let current: unknown = payload;
  for (const key of dottedPath.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) {
      return { kind: "missing" };
    }
    current = current[key];
  }
  return { kind: "found", value: current };
}

/** Whether an event's payload satisfies every `where` condition. */
export function matchesWhere(payload: unknown, where: EventAnchor["where"]): boolean {
  const conditions: Readonly<Record<string, Scalar>> = where ?? {};
  return Object.entries(conditions).every(([key, expected]: [string, Scalar]): boolean => {
    const actual: ValueLookup = valueAt(payload, key);
    return actual.kind === "found" && actual.value === expected;
  });
}

/**
 * The event an anchor names: candidates are events of the anchor's type whose
 * payload matches `where`, at or after `notBeforeMs`, in timeline order.
 */
export function findAnchorEvent(
  timeline: readonly TimelineEvent[],
  anchor: EventAnchor,
  notBeforeMs: number = 0,
): TimelineEvent | undefined {
  const candidates: readonly TimelineEvent[] = findAnchorEvents(timeline, anchor, notBeforeMs);
  if (anchor.occurrence === "every") {
    // "every" names many events; derivatives are expanded to one occurrence each before resolving.
    return undefined;
  }
  return anchor.occurrence === "last" ? candidates.at(-1) : candidates[anchor.occurrence - 1];
}

/** Every event an anchor's type and `where` match, at or after `notBeforeMs`, in timeline order. */
export function findAnchorEvents(timeline: readonly TimelineEvent[], anchor: EventAnchor, notBeforeMs: number = 0): TimelineEvent[] {
  return timeline
    .filter(
      (event: TimelineEvent): boolean => event.type === anchor.event && event.t >= notBeforeMs && matchesWhere(event.payload, anchor.where),
    )
    .sort((a: TimelineEvent, b: TimelineEvent): number => a.t - b.t || a.seq - b.seq);
}

/** A human description of an anchor, for errors and warnings. */
export function describeAnchor(anchor: EventAnchor): string {
  const conditions: Readonly<Record<string, Scalar>> = anchor.where ?? {};
  const where: string = Object.entries(conditions)
    .map(([key, value]: [string, Scalar]): string => `${key}=${JSON.stringify(value)}`)
    .join(", ");
  const occurrence: number | string = typeof anchor.occurrence === "number" ? `#${anchor.occurrence}` : anchor.occurrence;
  return `${anchor.event} ${occurrence}${where === "" ? "" : ` where ${where}`}`;
}
