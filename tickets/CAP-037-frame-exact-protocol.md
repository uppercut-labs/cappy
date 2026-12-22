# CAP-037 - Report frame numbers from frame-exact adapters

**Status:** Complete

## Goal

An adapter whose game renders offline can tell Cappy exactly which frames show an operation, so a master can be trimmed without any wall-clock guesswork (SPEC sections 8, 9.1, and 9.4; ADR-029; `docs/protocol.md`).

## Scope

- The `frame_exact` capability.
- An optional, non-negative integer `frame` on `started` (the frame showing time zero), `event` (the frame first showing it), and `completed` (the first frame after the operation), additive within protocol version 1.
- The controller keeps `startedFrame` and `completedFrame` on the operation and `frame` on timeline events; the timeline-event schema gains an optional `frame`, and the published JSON Schemas are regenerated.
- `CAPPY_FRAME_RATE` in the launch environment for movie captures.
- The adapter simulator's offline renderer: numbered PNG frames, optional audio, events and completion on the frames that show them.

## Acceptance Criteria

- The simulator, rendering offline, advertises `frame_exact`; events arrive with the frames that show them, and the operation ends on the frame after its last event (`packages/protocol/test/protocol.test.ts`).
- Frame numbers must be non-negative integers.
- Older adapters and messages without `frame` are unaffected.

## Dependencies

None.

## Completion

Completed 2026-10-03 (America/Chicago). The protocol tests pass (31), `npm run schemas` regenerated `docs/schemas/`, and the schema test passes. `docs/protocol.md` has a "Frame-exact adapters" section.
