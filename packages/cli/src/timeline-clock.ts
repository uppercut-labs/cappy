import type { TimelineEvent } from "@uppercut-labs/cappy-internal-core";

/** Milliseconds as timelines hold them: to the microsecond, without float noise. */
export function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Moments of a capture recorded in real time, on Cappy's monotonic clock. */
export type RealTimeMoments = {
  /** Time zero of the master. */
  readonly masterStarted: number;
  readonly operationStarted: number;
  readonly operationEnded: number;
  readonly recordingStopped: number;
};

export type PlacedTimeline = {
  readonly timeline: TimelineEvent[];
  readonly adapterOffsetMs: number;
};

/** Put controller and adapter events on the clock of a master recorded in real time. */
export function realTimeTimeline(
  events: readonly TimelineEvent[],
  moments: RealTimeMoments,
  label: string,
  correlationId: string,
  newEventId: () => string,
): PlacedTimeline {
  const offset: number = Math.max(0, moments.operationStarted - moments.masterStarted);
  const lifecycle = (type: string, at: number): TimelineEvent => ({
    id: newEventId(),
    source: "cappy",
    seq: 0,
    t: roundMs(Math.max(0, at - moments.masterStarted)),
    type,
    correlationId,
  });
  const timeline: TimelineEvent[] = [
    lifecycle("RECORDING_STARTED", moments.masterStarted),
    lifecycle(`${label}_STARTED`, moments.operationStarted),
    ...events.map((event: TimelineEvent): TimelineEvent => ({ ...event, t: roundMs(offset + event.t) })),
    lifecycle(`${label}_COMPLETED`, moments.operationEnded),
    lifecycle("RECORDING_STOPPED", moments.recordingStopped),
  ].map((event: TimelineEvent, seq: number): TimelineEvent => ({ ...event, seq }));
  return { timeline, adapterOffsetMs: roundMs(offset) };
}
