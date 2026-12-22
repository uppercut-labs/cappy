# CAP-042 - List the adapters beyond Godot and run a Node adapter in the test suite

**Status:** Complete

## Goal

Someone with a game that is not a Godot game finds, in this repository and in the npm package's skill, how to connect it: a Node adapter on `@uppercut-labs/cappy-adapter`, with a complete example that the test suite keeps working (SPEC section 29; ADR-032).

## Scope

- `adapters/README.md`: the routes (Godot addon, Node adapter), the shapes a Node adapter takes (process wrapper, log follower, file handshake, offline renderer, recipe replay), what every adapter must get right, and how to check one without OBS.
- `adapters/node/README.md`: the guide, with a minimal adapter, the handler, the rules, and frame-exact rendering under the movie recorder.
- `adapters/node/example/`: a complete adapter (a ball in a box at a fixed 60 Hz) with a parameterized scenario and a validation rule, a freeform recording with a deterministic replay, a build hash, and offline frames with frame numbers.
- `tests/integration/node-adapter.test.ts`: the example through the CLI, and the documented minimal adapter exactly as printed.
- The agent skill: `references/node-adapter.md`, the workflow step that points to it, and its `dvn.json` entry. The docs site and hosted guidance serve the guide and the reference.
- `@uppercut-labs/cappy-adapter` as a development dependency.

## Acceptance Criteria

- `cappy scenarios`, `run --no-capture`, `record`, and `replay --no-capture` work against the example with no OBS and no display, and two runs of the scenario report identical events.
- A movie capture of the example keeps exactly the operation's frames, drops the lead-in frames, and puts every event on its frame with no warnings.
- With real FFmpeg, two movie captures of the example have identical frame hashes and byte-identical masters.
- The minimal adapter printed in the guide and in the skill is the same text, and it runs.
- The package tarball contains the new skill reference and names no other repository.

## Dependencies

CAP-036 and CAP-037 (movie recorder and frame numbers), CAP-039 (`run --no-capture`), CAP-043.

## Completion

Completed 2026-12-17 (America/Chicago) in a Linux container (Ubuntu 24.04, Node.js 24.24.0, FFmpeg 6.1.1), against `@uppercut-labs/cappy-adapter` 1.0.0 from npm.

- `tests/integration/node-adapter.test.ts`: 8 tests with the fake media tools, and one more with `CAPPY_REAL_TOOLS=1` that renders the scenario twice with real FFmpeg and compares the frame hashes and the masters.
- By hand through the built CLI in `adapters/node/example/`: `run ball_drop` twice kept 37 frames each (source frames 2 to 39, 160x90) with byte-identical masters; a 2.2 s recording replayed with the same seven events, and its movie replay kept 67 frames with every event on its frame.
- No real-time OBS capture of a Node adapter was run here; the example needs none.
