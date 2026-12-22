# CAP-036 - Record frame-exact masters offline with the movie recorder

**Status:** Complete

## Goal

A preset can make its master from frames the game renders offline at a fixed rate, trimmed to exactly the operation, hashed per frame, and encoded by Cappy, with an exact timeline and no OBS (SPEC sections 6, 9.4, 12.1, and 15; ADR-029).

## Scope

- `presets.<name>.recorder`: `obs` (the default when absent) or `movie` with `fps`, `launchArgs`, `crf`, `preset`, `audio`, and `lossless`. Existing configurations and preset fingerprints are unchanged.
- Launch: a scratch directory in the capture, `launchArgs` before the game's first `--`, the tokens `{movieFile}`, `{movieDir}`, and `{fps}` in `launchArgs` and `game.args`, `CAPPY_FRAME_RATE` in the game's environment, and configuration errors before launch for a launch that never names where to render or tokens outside a movie launch.
- Capture: no OBS preflight; `frame_exact` required; the operation's frames from the adapter's `started` and `completed`; the game closed with a 30 s grace before processing.
- Frames checked (present, PNG, one even size, not all blank), hashed (SHA-256 of decoded RGBA pixels), and encoded (H.264 high, yuv420p, bt709, constant rate, trimmed audio, bit-exact), with the encode verified frame for frame; an optional lossless FFV1 `sequence.mkv` that must hash identically.
- Timeline with `sync.reference: "movie_frames"`, master frame numbers on events, and derivatives anchored on it as before.
- Manifest `movie` section; command result `recorder` and `movie`.
- New error codes `MOVIE_FRAMES_UNREPORTED`, `MOVIE_FRAMES_MISSING`, `MOVIE_FRAMES_INVALID`, `MOVIE_FRAMES_BLANK`, and `MOVIE_ENCODE_FAILED`.
- The adapter simulator renders offline for tests; the fake FFmpeg and ffprobe understand frame hashing, blank checks, and encodes from frames.

## Acceptance Criteria

- A movie capture of a simulator scenario needs no OBS, keeps exactly the operation's frames, and has an exact timeline (`packages/cli/test/movie.test.ts`).
- Two renders of one scenario that start on different frames have identical frame hashes.
- Missing `frame_exact`, unreported frames, all-blank frames, and a launch without a movie token fail clearly; scratch frames never remain.
- With real FFmpeg, the master reads back as h264 yuv420p bt709 at the right rate and frame count, with the trimmed audio, and the lossless sequence decodes to the hashed pixels.
- With real Godot 4.7.2 Movie Maker, the demo scenario renders twice with identical per-frame hashes.

## Dependencies

CAP-037 (frame-exact protocol), CAP-038 (liveness).

## Completion

Completed 2026-10-03 (America/Chicago) on Windows 11 with Node.js 25.0.0, FFmpeg 6.0, and Godot 4.7.2.

- `packages/cli/test/movie.test.ts` covers the scenario and replay captures, determinism, the lossless sequence and audio window, and every failure above with the simulator and fake media tools; with `CAPPY_REAL_TOOLS=1` it also encodes with real FFmpeg and checks the hashes and the lossless sequence.
- `tests/integration/godot.test.ts` ("Godot Movie Maker", opt-in with `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1`) renders `orb_launch` twice through the real CLI and compares hashes. It passed.
- Manual end-to-end check with the assembled demo (`docs/acceptance.md`): two runs of `orb_launch power=4` at 30 fps started on game frames 4 and 5 (and 5 and 5 after the version bump), kept 69 frames each (960x540, 2300 ms), and produced identical per-frame hashes and byte-identical masters.
