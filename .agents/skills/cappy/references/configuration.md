# Configuration

`cappy.config.json` lives in the project directory. Pass another file with `--config <path>` (`-c`), relative to the project. Every field is validated before the game launches.

## Top level

| Field | Required | Meaning |
| --- | --- | --- |
| `schemaVersion` | yes | Always `1`. |
| `project` | yes | `{ "id", "name" }`. The ID ties sessions and captures to this project. |
| `game` | yes | `{ "command", "args", "cwd", "env" }`. How to launch the game. Prefer absolute paths. `env` adds environment variables. |
| `adapter` | no | `{ "host", "port", "requiredCapabilities", "expectedAdapter" }`. The host must be loopback; `port: 0` picks a free port. `expectedAdapter` is the adapter name the game must report (`cappy-godot` for the Godot addon); a launch that reaches another adapter fails with `ADAPTER_UNEXPECTED`. |
| `obs` | for OBS capture | `{ "url", "passwordEnv", "scene", "switchScene" }`. Not needed when every capture uses the movie recorder. |
| `tools` | no | `{ "ffmpeg", "ffprobe" }` paths when they are not on PATH. |
| `workspace` | no | `{ "root" }` to move the managed `.cappy/` folder. |
| `presets` | no | Named capture presets (below). |
| `defaultPreset` | no | Preset used when `--preset` is not given. Without one, a capture keeps only the master. |
| `builds` | no | Named alternative launch commands (below). |
| `timeouts` | no | `connectMs`, `readyMs`, `obsMs`, `processMs`, `livenessMs`. Raise `connectMs` for a slow first import and `processMs` for long movie encodes. `livenessMs` is how long the game may go without answering a heartbeat (6 s, or 5 minutes with the movie recorder). |

## OBS

- The user creates the scene in OBS with a Game, Window, or Display Capture source that shows the game window. Cappy checks that the scene exists and never creates or edits it.
- `passwordEnv` names an environment variable; the password is read from it at run time and never written anywhere by Cappy. Remove the field only when OBS authentication is off.
- On a fresh OBS install, finish or close first-launch dialogs (permissions review, auto-configuration wizard) before running Cappy. While one is open, OBS can stop answering WebSocket requests, which shows up as `OBS_START_FAILED` or a timeout.

## Presets

A preset names the OBS scene to expect and the derivatives FFmpeg makes from each verified master.

```json
"presets": {
  "trailer": {
    "scene": "Capture",
    "derivatives": [
      { "kind": "mp4", "role": "delivery" },
      { "kind": "clip", "role": "moment", "options": {
        "start": { "event": "SPELL_CAST", "offset": -2 },
        "end": { "event": "IMPACT", "offset": 1 } } },
      { "kind": "thumbnail", "role": "thumb", "required": false, "options": { "at": 2 } }
    ]
  },
  "slowmo": { "presentation": { "timeScale": 0.5, "camera": "close" } }
}
```

| Kind | Output | Options |
| --- | --- | --- |
| `mp4` | `<role>.mp4` | `crf` (0-51), `preset` (x264), `audio` |
| `clip` | `<role>.mp4` | `start` (required), and exactly one of `duration` or `end`, plus the `mp4` options |
| `thumbnail` | `<role>.jpg` | `at`, `width` |
| `still` | `<role>.png` | `at` |

- `role` names the output and must be unique in the preset. A derivative is required unless it sets `"required": false`; a failed required derivative fails the capture but keeps the master.
- `start`, `end`, and `at` are seconds from the start of the master, or an **event anchor**: `{ "event": "IMPACT", "offset": 0.5, "occurrence": 2, "where": { "target.kind": "boss" } }`. `occurrence` is a number, `"last"`, or `"every"` (one output per matching event). Cappy's own `SCENARIO_STARTED` and `REPLAY_STARTED` events work as anchors too.
- An anchor with no matching event fails with `DERIVATIVE_ANCHOR_UNRESOLVED`. Make an anchored derivative optional when only some scenarios emit its event.
- `presentation.timeScale` (0.1 to 4) needs the game's `time_scale` capability; `presentation.camera` needs `alternate_cameras`.

## Finished-video check

Every capture's master is checked before it counts as succeeded: it must not be black from start to end, must not stand still for longer than `maxMs` (5000), and must have sound. Without a `check` key, only black fails the capture; a frozen or silent master is a warning. With a `check` key, every check that is not `false` fails it.

```json
"trailer": { "check": { "black": true, "frozen": { "maxMs": 8000 }, "sound": false } }
```

Set `"sound": false` for a game without sound. The manifest's `videoCheck` holds each verdict and the measured values (`blackMs`, `longestMs`, `peakDb`). A failed capture keeps its master for a person to watch. `record --capture` is not checked.

## Movie recorder (offline, frame-exact)

A preset with `"recorder": { "kind": "movie", ... }` does not use OBS. The game renders every frame offline at a fixed rate, and Cappy keeps exactly the operation's frames, hashes each frame, and encodes `master.mp4` itself (H.264, bt709). Use it for motion graphics, backgrounds, and anything that must be identical on every run.

```json
"background": {
  "recorder": { "kind": "movie", "fps": 30, "launchArgs": ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"], "lossless": true }
}
```

- `launchArgs` go into the game launch before the first `--` of `game.args`. `{movieFile}`, `{movieDir}`, and `{fps}` are filled in; the example starts Godot's Movie Maker. Movie Maker needs a real renderer: no `--headless`, and an off-screen window position keeps it out of the way.
- Options: `crf` (default 16) and `preset` for the master, `audio` (default true), and `lossless` (also keep `sequence.mkv`, lossless).
- The game's adapter must advertise `frame_exact`; the Godot addon does whenever Movie Maker is on.
- The manifest's `movie` section holds the frame rate, frame count, the game's frames, and a SHA-256 per frame. Two runs of a deterministic scenario give identical hashes.
- `record --capture` stays on OBS. Long renders may need a larger `timeouts.processMs` for the encode.

## Builds

```json
"builds": {
  "b": { "game": { "args": ["--path", "/absolute/path/to/game", "--", "--variant=b"] } }
}
```

Each field a build gives replaces the base `game` field, and a build's `env` is merged over `game.env` (`"n64": { "env": { "LOOK": "n64" } }`). `CAPPY_ENDPOINT`, `CAPPY_SESSION_TOKEN`, and `CAPPY_FRAME_RATE` are Cappy's and cannot be set. Select a build with `--build <name>` (`-b`) on `run`, `replay`, `record`, and `scenarios`; `base` means the plain `game`. `compare-builds` takes two build names directly, and batch files name one per job.

## Workspace

Everything Cappy makes goes under `.cappy/` in the project: `sessions/`, `captures/`, `comparisons/`, and `logs/`, plus an ownership registry. Add `.cappy/` to `.gitignore`. Cappy deletes only files it registered and whose hash still matches, and only through `cappy clean`.
