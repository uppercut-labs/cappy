# CAP-038 - Make the liveness timeout configurable

**Status:** Complete

## Goal

A game whose main loop stalls legitimately, such as an offline render of a heavy frame or a large world loading, is not dropped as unresponsive (SPEC sections 6 and 9.3; ADR-030).

## Scope

- `timeouts.livenessMs` (at least 1 s).
- Default 6 s, as before, or 5 minutes when the movie recorder captures.
- Every command that launches the game uses it.
- `timeouts.processMs` is documented as the limit for each FFmpeg run, including the movie recorder's encode; it was already configurable.

## Acceptance Criteria

- With `livenessMs: 1000`, a simulator that never answers pings fails with `ADAPTER_UNRESPONSIVE`.
- A movie capture whose game never answers pings and takes longer than 6 s succeeds.
- A value under 1 s is a configuration error.

## Dependencies

None.

## Completion

Completed 2026-10-03 (America/Chicago). Covered by `packages/cli/test/movie.test.ts` ("liveness timeout" and the long movie capture) and `packages/core/test/config.test.ts`.
