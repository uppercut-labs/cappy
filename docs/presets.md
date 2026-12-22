# Capture presets

A preset in `cappy.config.json` names the recorder that makes the master (OBS unless it says otherwise), the OBS scene to expect, and the derivatives FFmpeg makes from each verified master. `--preset <name>` (`-p`) selects one; `defaultPreset` applies otherwise.

```json
"presets": {
  "trailer": {
    "scene": "Capture",
    "derivatives": [
      { "kind": "mp4", "role": "delivery" },
      { "kind": "clip", "role": "moment", "options": {
        "start": { "event": "SPELL_CAST", "offset": -2, "where": { "spell": "fireball" } },
        "end": { "event": "IMPACT", "offset": 1 } } },
      { "kind": "still", "role": "impact", "options": { "at": { "event": "IMPACT" } } },
      { "kind": "thumbnail", "role": "thumb", "required": false, "options": { "at": 2 } }
    ]
  }
}
```

Every option is validated before the game launches. An invalid option fails with `DERIVATIVE_OPTIONS_INVALID` (exit 3), and every problem is listed.

## Recorders

`recorder` chooses how the master is made. Without it, the preset records with OBS in real time, as it always has.

### `obs` (default)

OBS records the game window while the scenario or replay plays. Timeline times carry OBS's start uncertainty (`timing.sync.uncertaintyMs`).

### `movie`: offline and frame-exact

The game renders every frame offline at a fixed frame rate, however long each frame takes, and Cappy builds the master from exactly the frames of the operation. Use it for motion graphics, backgrounds, and anything that must be identical on every run.

```json
"background": {
  "recorder": {
    "kind": "movie",
    "fps": 30,
    "launchArgs": ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"],
    "crf": 16,
    "lossless": true
  },
  "derivatives": [{ "kind": "still", "role": "poster", "options": { "at": { "event": "SCENARIO_STARTED", "offset": 1 } } }]
}
```

| Option | Meaning |
| --- | --- |
| `fps` | Frames per second the game renders and the master plays at (1 to 240). Required. |
| `launchArgs` | Arguments added to the game launch, before the first `--` in `game.args` (or at the end). The example is Godot's Movie Maker. |
| `crf`, `preset` | x264 quality (default 16) and speed preset (default `medium`) of the master. |
| `audio` | Mux the game's audio, trimmed to the same frames (default `true`). |
| `lossless` | Also keep `sequence.mkv`: the frames losslessly (FFV1), checked to decode to the same pixels (default `false`). |

Tokens, substituted in `launchArgs` and in `game.args` (including a build's):

| Token | Value |
| --- | --- |
| `{movieFile}` | Absolute path of the movie, `<capture>/.movie/frame.png`. The game writes frame n beside it as `frame<n as 8 digits>.png`, and its audio as `frame.wav`. |
| `{movieDir}` | The directory that holds them. |
| `{fps}` | The preset's `fps`. |

One of `{movieFile}` or `{movieDir}` must appear, or nothing tells the game where to render (`CONFIG_INVALID`, exit 3, before launch). Tokens in a launch without the movie recorder are refused the same way, so keep them in `launchArgs`. Cappy also sets `CAPPY_FRAME_RATE` in the game's environment.

What happens:

1. Before launch: the launch arguments are checked and FFmpeg and ffprobe are found. OBS is not used, or needed.
2. The game starts rendering into the capture's scratch directory. Its adapter must advertise `frame_exact` (`CAPABILITY_MISSING` otherwise; usually the launch arguments did not start offline rendering).
3. The adapter reports the frame that shows the operation's start, and the first frame after it ends ([protocol](protocol.md#frame-exact-adapters)). Without them, the capture fails with `MOVIE_FRAMES_UNREPORTED`.
4. Cappy closes the game (it gets 30 s to quit and finish its audio), then checks the operation's frames: every one present (`MOVIE_FRAMES_MISSING`), PNGs of one even size (`MOVIE_FRAMES_INVALID`), and not all blank (`MOVIE_FRAMES_BLANK`; five frames from first to last are sampled, and a blank first or last frame only warns, as fades do).
5. Each frame's decoded pixels (8-bit RGBA) are hashed with SHA-256, in order, into the manifest's `movie.frameHashes`.
6. The master, `master.mp4`, is H.264 (high profile, yuv420p), tagged bt709, at a constant `fps`, with the trimmed audio as AAC. ffprobe must read back exactly the frames, size, rate, and tags (`MOVIE_ENCODE_FAILED` otherwise). Encodes run under `timeouts.processMs`; raise it for long renders.
7. Derivatives are made from the master as usual. The scratch frames are deleted when the job ends, whatever the outcome.

The timeline is exact: frame n of the master starts at n * 1000 / fps ms (`timing.sync` is `{ "reference": "movie_frames", "adapterOffsetMs": 0, "uncertaintyMs": 0, "fps": … }`), events carry their master `frame`, and `SCENARIO_COMPLETED` (or `REPLAY_COMPLETED`) is at the master's end. An operation of D seconds is exactly D * fps frames, so loops repeat seamlessly. Cappy warns when a game event's time and frame disagree by a frame or more.

Movie presets work with `run` and `replay`, and in batches. `record --capture` stays on OBS, and a movie preset may not set `scene`.

## Finished-video check

Every capture's master is checked before the capture counts as succeeded, whichever recorder made it. FFmpeg decodes the master once and measures three things:

| Check | Fails when | Failure code |
| --- | --- | --- |
| `black` | Every frame is black from the first to the last: every pixel at limited-range luma 24 or lower (16 is true black). A fade, a black loading screen, or a dark scene with anything lit does not count. | `VIDEO_BLACK` |
| `frozen` | The picture stays the same for longer than `maxMs` (default 5000). A small moving object or a changing number counts as a change; an encoder's noise does not. A master shorter than `maxMs` cannot fail. | `VIDEO_FROZEN` |
| `sound` | There is no audio stream, or no track's loudest sample is above -70 dBFS. | `VIDEO_SILENT` |

Without a `check` key, only a black master fails the capture, and a frozen or silent one adds a warning. With a `check` key, every check that is not `false` fails the capture:

```json
"trailer": {
  "check": { "black": true, "frozen": { "maxMs": 8000 }, "sound": false }
}
```

Each key defaults to on, so `"check": {}` makes all three fail. Turn `sound` off for a game without sound, and `frozen` off, or raise `maxMs`, for a capture that holds a still picture on purpose. A black master that also stands still is reported as black only. With all three `false`, nothing is checked.

The manifest records each verdict with what was measured, so you can see how close a capture came:

```json
"videoCheck": {
  "black": { "verdict": "passed", "blackMs": 450, "durationMs": 12000 },
  "frozen": { "verdict": "warning", "longestMs": 6200, "maxMs": 5000 },
  "sound": { "verdict": "passed", "tracks": 1, "peakDb": -3.1, "meanDb": -19.4, "silentAtDb": -70 }
}
```

`verdict` is `passed`, `failed`, `warning`, `off`, or, for `frozen` on a master that failed as black, `skipped`. `longestMs` is 0 when no still stretch reached 100 ms. A failed capture keeps its master, so you can watch it; no derivatives are made from it. If the check itself cannot run, for example because FFmpeg is missing or its output cannot be read, a preset with a `check` key fails with `VIDEO_CHECK_FAILED`, and one without keeps its capture and adds a warning.

A preset with a `check` key needs FFmpeg and ffprobe, unless every check is off. The check runs under `timeouts.processMs`; raise it for very long masters. `record --capture` saves an OBS master into a session, not a capture, and is not checked.

## Derivatives

| Kind | Output | Options |
| --- | --- | --- |
| `mp4` | `<role>.mp4` (H.264/AAC, faststart) | `crf` (0-51, default 20), `preset` (x264 preset, default `medium`), `audio` (default `true`) |
| `clip` | `<role>.mp4` | `start` (required), and exactly one of `duration` (seconds) or `end`, plus the `mp4` options |
| `thumbnail` | `<role>.jpg` | `at` (default 0), `width` in pixels (default 640, aspect ratio kept) |
| `still` | `<role>.png` (full resolution) | `at` (default 0) |

`role` names the output and its manifest entry, and must be unique within the preset. A derivative is `required` unless it sets `"required": false`. A failed required derivative fails the capture but keeps the verified master. A failed optional one becomes a warning.

`start`, `end`, and `at` are either seconds from the start of the master, or an event anchor.

## Event anchors

An anchor places a time relative to an event on the capture's timeline, instead of at a fixed second:

```json
{ "event": "IMPACT", "offset": 0.5, "occurrence": 2, "where": { "target.kind": "boss" } }
```

| Field | Meaning |
| --- | --- |
| `event` | Event type (required). Any timeline event works, including Cappy's `SCENARIO_STARTED`, `REPLAY_STARTED`, and `*_COMPLETED`. |
| `offset` | Seconds after the event. Negative means before it. Default 0. |
| `occurrence` | Which match to use: `1` for the first (the default), `2` for the second, and so on, `"last"`, or `"every"` (see below). |
| `where` | Payload conditions. Each key is a dot-separated path into the event's payload (`"target.kind"`), and each value is a string, number, boolean, or `null`. Every condition must match exactly, so `3` does not match `"3"`. |

How anchors resolve:

- Anchors resolve after recording, against the capture's timeline on the master's clock. That is the same timeline recorded in `manifest.json`.
- A clip's `end` anchor matches the first qualifying event at or after the start event, or at or after a numeric `start`.
- The manifest records what was used. Each clip has `window: { startMs, endMs, startEventId, endEventId }`, and each still or thumbnail has `at: { ms, eventId }`. Times given in seconds are recorded the same way, without event IDs.
- If no event matches, the derivative fails with `DERIVATIVE_ANCHOR_UNRESOLVED`. This fails the capture for a required derivative, and is a warning for an optional one.
- An anchored window that runs past either end of the master is clamped to the master, with a warning. If nothing is left, it fails with `DERIVATIVE_WINDOW_EMPTY`.
- A still or thumbnail shows the frame at or before its time. An anchored time past the end is moved to the end, with a warning, and so shows the master's last frame. That frame can be a frame or two earlier than the reported duration, as OBS masters often are.
- Times given only in seconds are used exactly as written, as before anchors existed.
- Each derivative produces one output, unless it uses `occurrence: "every"`.

## Presentation

`presentation` asks the game to show a capture differently, without changing what happens. It applies to scenario captures and replay captures:

```json
"slowmo": { "presentation": { "timeScale": 0.5, "camera": "close" } }
```

- `timeScale` is a number from 0.1 to 4 (0.5 is half speed). It requires the adapter's `time_scale` capability.
- `camera` is a camera name the adapter defines. It requires `alternate_cameras`.
- Other keys are passed to the adapter as they are.

Cappy checks those capabilities after connecting and before recording (`CAPABILITY_MISSING`). The manifest records the presentation as `identity.presentation`. Event times are what is on screen, so anchors and clips line up with the slowed-down video. The simulation time rides along in each event's payload as `simT`. `cappy compare` warns when two captures were presented differently.

## One output per event

`occurrence: "every"` on a clip's `start`, or on a still's or thumbnail's `at`, makes one output per matching event, numbered in timeline order:

```json
{ "kind": "clip", "role": "hit", "options": {
  "start": { "event": "HIT", "occurrence": "every", "offset": -0.5 },
  "end": { "event": "HIT", "offset": 1 } } }
```

This produces `hit-1.mp4`, `hit-2.mp4`, and so on.

- Each clip's `end` is the first qualifying event at or after that clip's own start event. Here that is the same `HIT` plus 1 s.
- `where` narrows the matches as usual.
- Each output is recorded in the manifest with its own window or time and event IDs.
- At most 100 outputs are made. Any further matches are skipped, with a warning saying how many.
- A required derivative that matches nothing fails the capture (`DERIVATIVE_ANCHOR_UNRESOLVED`). So does any of its outputs that fails. For an optional one, each problem is a warning.
- `"every"` is not allowed on a clip's `end`, and a clip that uses it needs an `end` anchor or a `duration`, not a fixed `end` time.
- Another derivative in the same preset may not be named like a generated output (`hit-2`).

With OBS, event times carry the recorder synchronization uncertainty recorded in the manifest (`timing.sync.uncertaintyMs`). Cappy does not pad for it; widen `offset` if you need margin. With the movie recorder there is none.
