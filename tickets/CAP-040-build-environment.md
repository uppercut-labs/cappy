# CAP-040 - Give builds their own environment

**Status:** Complete

## Goal

Builds that differ only in their environment, such as a look or a feature flag, can be named without wrapper scripts (SPEC section 6; ADR-030).

## Scope

- `game.env` for every launch, and `builds.<name>.env` merged over it; a build may give only `env`.
- `CAPPY_ENDPOINT`, `CAPPY_SESSION_TOKEN`, and `CAPPY_FRAME_RATE` are refused in configuration, case-insensitively, and Cappy's launch variables always win.
- Environment values never reach manifests or logs.

## Acceptance Criteria

- The simulator, configured only through `game.env` and a build's `env`, reports the build each provides, including in a capture's manifest.
- Configuring a reserved variable is `CONFIG_INVALID` with the offending paths.

## Dependencies

None.

## Completion

Completed 2026-10-03 (America/Chicago). Covered by `packages/cli/test/launch.test.ts` and `packages/core/test/config.test.ts`.
