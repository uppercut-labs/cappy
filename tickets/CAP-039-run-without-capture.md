# CAP-039 - Run a scenario without capture

**Status:** Complete

## Goal

`cappy run <scenario> --no-capture` checks a scenario's events without OBS, FFmpeg, or a capture, as `replay --no-capture` already does for replays (SPEC section 11.4; ADR-030).

## Scope

- `--no-capture` (`-nc`) on `run`: launch, scenario and parameter validation with the preset's presentation and required capabilities, prepare, start, and completion, with Ctrl+C cancelling.
- The scenario session is stored with its final status and `timeline.json`, under a run lock while it is active.
- `--take` is refused. No capture, take, or manifest is made.

## Acceptance Criteria

- A run without capture completes with the scenario's events, a completed session, and its timeline, and sends OBS no `StartRecord`.
- It needs no OBS configuration.
- A failing scenario leaves a failed session.

## Dependencies

None.

## Completion

Completed 2026-10-03 (America/Chicago). Covered by `packages/cli/test/launch.test.ts`.
