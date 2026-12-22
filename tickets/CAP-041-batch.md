# CAP-041 - Capture a batch of jobs

**Status:** Complete

## Goal

A list of captures (scenarios with parameters, or replays, each with its own preset and build) runs with one command and reports a summary (SPEC section 11.11; ADR-031).

## Scope

- `cappy batch <file.json>`, with `--keep-going` (`-kg`) and `--out <path>`.
- Batch files: a list of jobs, or an object with `jobs`, `defaults`, and `continueOnFailure`.
- Validation of the file, every preset, and every build before anything launches.
- Each job is the standalone `run` or `replay`; the first failure stops the batch unless asked to keep going; cancellation always stops it.
- The summary as the command result, and optionally a new, user-owned file.

## Acceptance Criteria

- Three jobs with defaults, parameters, a build, and take numbering succeed in order, and the summary file is written once and never overwritten.
- A failing job stops the batch (`skipped` after it) or not (`--keep-going`), with `BATCH_INCOMPLETE`.
- Replay jobs work.
- Invalid files, presets, builds, and command-line capture flags are refused before anything launches.

## Dependencies

CAP-036 for movie presets in batches.

## Completion

Completed 2026-10-03 (America/Chicago). Covered by `packages/cli/test/batch.test.ts`. A real Godot batch of a movie scenario job and a movie replay job succeeded (`docs/acceptance.md`).
