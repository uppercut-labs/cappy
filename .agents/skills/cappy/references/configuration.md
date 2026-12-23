# Configuration

`cappy.config.json` lives in the project directory. Pass another file with `--config <path>` (`-c`), relative to the project. Every field is validated before the game launches.

## Top level

| Field | Required | Meaning |
| --- | --- | --- |
| `schemaVersion` | yes | Always `1`. |
| `project` | yes | `{ "id", "name" }`. The ID ties sessions and captures to this project. |
| `game` | yes | `{ "command", "args", "cwd", "env" }`. How to launch the game. Prefer absolute paths. `env` adds environment variables. |
| `adapter` | no | `{ "host", "port", "requiredCapabilities", "expectedAdapter" }`. The host must be loopback; `port: 0` picks a free port. `expectedAdapter` is the adapter name the game must report (`cappy-godot` for the Godot addon); a launch that reaches another adapter fails with `ADAPTER_UNEXPECTED`. |
| `obs` | for OBS capture | `{ "url", "passwordEnv", "scene", "switchScene", "portable" }`. Not needed when every capture uses the movie or window recorder. |
| `tools` | no | `{ "ffmpeg", "ffprobe" }` paths when they are not on PATH. |
| `workspace` | no | `{ "root" }` to move the managed `.cappy/` folder. |
| `presets` | no | Named capture presets (below). |
| `defaultPreset` | no | Preset used when `--preset` is not given. Without one, a capture keeps only the master. |
| `builds` | no | Named alternative launch commands (below). |
| `timeouts` | no | `connectMs`, `readyMs`, `obsMs`, `processMs`, `livenessMs`. Raise `connectMs` for a slow first import and `processMs` for long movie encodes. `livenessMs` is how long the game may go without answering a heartbeat (6 s, or 5 minutes with the movie recorder). |

## OBS

- Unless a preset is managed (below), the user creates the scene in OBS with a Game, Window, or Display Capture source that shows the game window, and Cappy checks that it exists.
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

Every capture's master is checked before it counts as succeeded: it must not be black from start to end, must not stand still for longer than `maxMs` (5000), and must have sound. All three are on, also in a preset without a `check` key, and any of them fails the capture unless the preset sets it to `false`.

```json
"trailer": { "check": { "black": true, "frozen": { "maxMs": 8000 }, "sound": false } }
```

Set `"sound": false` for a game without sound. The manifest's `videoCheck` holds each verdict and the measured values (`blackMs`, `longestMs`, `peakDb`). A failed capture keeps its master for a person to watch. A capture whose picture is still black more than 250 ms after the scenario starts succeeds with a warning, and `videoCheck.black.blackAtStartMs` says for how long: look at the video, because the game's window probably opened late. The check needs FFmpeg before the game launches, and fails with `VIDEO_CHECK_FAILED` when it cannot run. Before Cappy 2.0, a preset without a `check` key failed only on black; `{ "black": true, "frozen": false, "sound": false }` keeps that. `record --capture` is not checked.

## OBS recorder options (Windows)

```json
"trailer": {
  "recorder": {
    "kind": "obs",
    "window": { "title": "My Game", "executable": "my-game.exe", "waitMs": 10000 },
    "blackAfterMs": 5000,
    "managed": true,
    "audio": "game"
  }
}
```

- `window` names the game's window by `title` (text it contains), `executable`, or `class` (both whole); every field given must match, in any letter case. The window may open up to `waitMs` after recording starts; Cappy then points the OBS source at it. An adapter needs no OBS code, address, or password for this. Without `managed`, the scene must have exactly one visible Window Capture or Game Capture source.
- `blackAfterMs` fails a capture whose live picture stays black that long. It defaults to 5000 with `window`; without `window`, nothing is sampled unless it is set.
- When the window is open before recording, Cappy sends `start` only once OBS shows something other than black. The game must show a picture before it is told to start, or the capture fails with `OBS_PICTURE_BLACK`.
- `managed` has Cappy create the scene, a window capture fitted to the canvas, and the game's sound, and reuse them later. During the capture its scene is live and all other sound is muted; both are put back afterwards. `audio` is `game` (default) or `none`.
- `"obs": { "portable": true }` records with Cappy's own OBS, installed once with `npx cappy obs install` (Windows x64). `url` and `passwordEnv` are then not used and the user's OBS is not touched. Use managed presets with it. `CAPPY_OBS_HOME` moves it from `.cappy-obs` in the home directory; set it for every command.
- A failed or cancelled capture keeps what the portable OBS recorded as its master. If OBS never confirms that it stopped, a warning names the file.
- Prefer `managed` with `portable` when the user has no OBS scene for the game yet. A 1.1.0 or older Cappy rejects these keys.

## Movie recorder (offline, frame-exact)

A preset with `"recorder": { "kind": "movie", ... }` does not use OBS. The game renders every frame offline at a fixed rate, and Cappy keeps exactly the operation's frames, hashes each frame, and encodes `master.mp4` itself (H.264, bt709). Use it for motion graphics, backgrounds, and anything that must be identical on every run.

```json
"background": {
  "recorder": { "kind": "movie", "fps": 30, "launchArgs": ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"], "lossless": true },
  "check": { "sound": false }
}
```

- `launchArgs` go into the game launch before the first `--` of `game.args`. `{movieFile}`, `{movieDir}`, and `{fps}` are filled in; the example starts Godot's Movie Maker. Movie Maker needs a real renderer, so no `--headless`, and a window that stays on the screen and is not minimized. Otherwise Godot may skip frames, and the addon fails with `MOVIE_FRAMES_NOT_DRAWN`.
- Options: `crf` (default 16) and `preset` for the master, `audio` (default true), and `lossless` (also keep `sequence.mkv`, lossless).
- The game's adapter must advertise `frame_exact`; the Godot addon does whenever Movie Maker is on.
- The manifest's `movie` section holds the frame rate, frame count, the game's frames, and a SHA-256 per frame. Two runs of a deterministic scenario give identical hashes.
- `record --capture` stays on OBS. Long renders may need a larger `timeouts.processMs` for the encode.

## Window recorder (Apple silicon macOS, no OBS)

A preset with `"recorder": { "kind": "window", ... }` records one application's window and that application's sound in real time, without OBS. It needs Apple silicon and macOS 14 or later.

```json
"window": { "recorder": { "kind": "window", "application": "PPSSPP" } }
```

- `application` is the application's whole name or bundle identifier, in any case. `title` is text the window's title contains. `waitMs` (10000) is how long to wait for the window once the game is ready. `fps` defaults to 60 and `audio` to true.
- macOS must allow the application Cappy runs in (the terminal or editor) under System Settings, Privacy & Security, Screen & System Audio Recording. The user grants it and restarts that application. `cappy doctor` reports it as `recorder.window` without opening a prompt.
- The master holds the whole window, title bar included, at the window's size in pixels. Launch the game borderless for a picture of the game alone. Other windows may cover it, but it must stay on the current desktop and on one display.
- The sound of other programs started from the same terminal session is recorded too.
- A failed or cancelled capture keeps what was recorded as its master. `record --capture` stays on OBS.

## Builds

```json
"builds": {
  "b": { "game": { "args": ["--path", "/absolute/path/to/game", "--", "--variant=b"] } }
}
```

Each field a build gives replaces the base `game` field, and a build's `env` is merged over `game.env` (`"n64": { "env": { "LOOK": "n64" } }`). `CAPPY_ENDPOINT`, `CAPPY_SESSION_TOKEN`, and `CAPPY_FRAME_RATE` are Cappy's and cannot be set. Select a build with `--build <name>` (`-b`) on `run`, `replay`, `record`, and `scenarios`; `base` means the plain `game`. `compare-builds` takes two build names directly, and batch files name one per job.

## Workspace

Everything Cappy makes goes under `.cappy/` in the project: `sessions/`, `captures/`, `comparisons/`, and `logs/`, plus an ownership registry. Add `.cappy/` to `.gitignore`. Cappy deletes only files it registered and whose hash still matches, and only through `cappy clean`.
