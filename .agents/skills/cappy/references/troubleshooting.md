# Troubleshooting

Run the failing command again with `--json` and read `error.code`, `error.message`, and `error.details`. The exit code gives the category: 1 operation failed, 2 invalid usage, 3 configuration, 4 missing dependency, 70 internal error, 130 cancelled. Each command writes `.cappy/logs/<correlation-id>.jsonl` with the full sequence.

## Before any code

- `node -v` must report 24 or newer. Older Node fails at startup, before Cappy can report a code.
- `npx cappy --version` must print a version. If it does not, the Cappy package is not installed where the command runs; install it as its README describes.
- Every command needs the project: run it from the folder with `cappy.config.json`, or pass `-C <project-dir>`.

## Error codes

| Code | Usual cause | What to do |
| --- | --- | --- |
| `USAGE_INVALID` | Unknown command or flag, grouped shorthands (`-jh`), or a bad value. | Check `npx cappy --help`. Shorthands are whole tokens: `-nc`, not `-n -c`. |
| `CONFIG_NOT_FOUND` | No `cappy.config.json` in the project directory. | Pass `-C <project-dir>` or create the file. |
| `CONFIG_PARSE_ERROR` | The file is not valid JSON. | Fix the JSON; comments and trailing commas are not allowed. |
| `CONFIG_INVALID` | A field is missing or out of range. | `error.details` lists every problem with its path. |
| `DOCTOR_CHECKS_FAILED` | At least one doctor check failed. | Read each `fail` check in `data.checks`; each carries its own code. |
| `GAME_LAUNCH_FAILED` | `game.command` was not found or could not start. | Use an absolute path, or put the engine on PATH. `doctor` checks this without launching. |
| `GAME_EXITED` | The game quit before its adapter connected. | Run the same command and arguments by hand and read the engine's error. A wrong `--path` is common. |
| `ADAPTER_CONNECT_TIMEOUT` | The game started but never connected. | The addon is missing or disabled, the autoload is not named `Cappy`, the command launched the editor or another project, or it launched a release export without `cappy/allow_release_builds` (see the Godot adapter reference). A slow first import may need a larger `timeouts.connectMs`. |
| `CAPABILITY_MISSING` | The game did not advertise a capability the command, preset, or `adapter.requiredCapabilities` needs. | Register a scenario (`scenarios`), a replay provider (`replay`), or declare `time_scale` and `alternate_cameras` for presentation. Register during startup, before the handshake. |
| `ADAPTER_UNEXPECTED` | The adapter that connected is not the one `adapter.expectedAdapter` names. | The command launched a different game or adapter. Fix `game.command` and `game.args`, or correct the name in `adapter.expectedAdapter`. |
| `SCENARIO_NOT_FOUND` | The scenario ID is not registered. | Run `cappy scenarios` and use an ID it lists. |
| `PARAMETER_INVALID` | A `--param` value fails the scenario's spec or its validate hook. | Check types and ranges shown by `cappy scenarios`. |
| `OPERATION_TIMEOUT` | The game never called `mark_ready()`, `complete()`, or `fail()`. | Make every operation end exactly once, including on error paths. |
| `ADAPTER_OPERATION_FAILED` | The game called `op.fail(code, message)`. | `error.message` carries the game's message and `error.details.adapterCode` its code. |
| `TOOL_NOT_FOUND` | FFmpeg or ffprobe is not on PATH. Every capture needs both, unless its preset turns off every `check` and makes no derivatives. | Install it with the user's approval, or set `tools.ffmpeg` and `tools.ffprobe`. |
| `OBS_NOT_CONFIGURED` | A capture command ran without an `obs` section. | Add one, or use `replay --no-capture` to verify without OBS. |
| `OBS_SECRET_MISSING` | The variable named by `obs.passwordEnv` is not set in this shell. | Have the user export it in the same shell. Never put the password in the config file. |
| `OBS_UNREACHABLE` | OBS is not running, or its WebSocket server is off or on another port. With `obs.portable`, Cappy's OBS did not start. | Start OBS, enable Tools > WebSocket Server Settings, and match `obs.url`. For the portable OBS, read the log that `error.details.log` names. |
| `OBS_AUTH_FAILED` | The password in the environment variable is wrong. | Have the user re-export the password from OBS's WebSocket settings. |
| `OBS_SCENE_MISSING` | The preset's or `obs.scene` scene does not exist in OBS, or it does not have exactly one window source for `recorder.window`. | The user fixes the scene in OBS, or the preset sets `recorder.managed` so Cappy makes one. Names are case-sensitive. |
| `OBS_WINDOW_NOT_FOUND` | No open window matched `recorder.window` within `waitMs`, or before the operation ended. | Compare the names with `error.details.openExecutables` and the window's real title. Raise `waitMs` for a slow start. A minimized window does not count. The master is kept in the capture's folder. |
| `OBS_PICTURE_BLACK` | The picture OBS recorded stayed black for `blackAfterMs`. | Look at the kept master. The source records the wrong window, the game renders nothing, or it opens with a long black fade; for a fade, raise `blackAfterMs`. When the log has no `operation.started`, the game's window was open and black before the scenario: Cappy waits for a picture before it sends `start`, so let the game show something before it reports `ready`. |
| `OBS_PORTABLE_MISSING` | The config sets `obs.portable` and Cappy's portable OBS is not installed, or lost files. | Run `npx cappy obs install` with the user's approval, with the same `CAPPY_OBS_HOME` if one is set. |
| `OBS_ALREADY_RECORDING` | OBS was already recording, or another Cappy command is using the portable OBS. | Stop that recording in OBS, or wait for the other command. Cappy never takes over a recording it did not start. |
| `OBS_START_FAILED` | OBS refused or did not confirm recording. | Close OBS first-launch dialogs and permission prompts, check free disk space and the output folder, and try again. |
| `MASTER_MISSING`, `MASTER_INVALID` | OBS did not leave a usable recording where it reported. | Check OBS's recording path and format settings and that the disk is not full. |
| `VIDEO_BLACK` | Every frame of the finished master is black. | Watch the master in the capture folder. The OBS scene has no source that shows the game, or the game rendered nothing. |
| `VIDEO_FROZEN` | The picture stood still longer than the preset's `check.frozen.maxMs`. | Watch the master. If the game really hung or OBS captured a stale window, fix that. If the still picture is intended, raise `maxMs` or set `check.frozen` to `false`. |
| `VIDEO_SILENT` | The master has no audio stream, or its audio is silence. | Check that OBS captures the game's audio and that the game is not muted. For a game without sound, set `check.sound` to `false`. |
| `VIDEO_CHECK_FAILED` | FFmpeg or ffprobe could not check the master or printed something Cappy cannot read. | `error.details.stderr` has FFmpeg's message. A timeout means `timeouts.processMs` is too small. |
| `DERIVATIVE_OPTIONS_INVALID` | A preset option is invalid (exit 3, before launch). | `error.details` lists every problem. |
| `DERIVATIVE_ANCHOR_UNRESOLVED` | No event matched an anchor. | Check the event name and `where` against the capture's timeline (`cappy timeline export <capture-id>`), or mark that derivative optional. |
| `DERIVATIVE_WINDOW_EMPTY` | An anchored window falls entirely outside the master. | Adjust the offsets. |
| `TAKE_EXISTS` | `--take <n>` names a take that already succeeded or was retired by `clean`. | Omit `--take` to get the next number. |
| `SESSION_NOT_FOUND` | The session ID does not exist in this project's workspace. | Use the ID `record` printed, with the same `-C`. |
| `SESSION_INVALID` | The session's `session.json` cannot be read. | When the message says a newer Cappy wrote it, update Cappy: 1.x cannot read sessions recorded with 2.0. Otherwise the file is damaged; record a new session. |
| `SESSION_NOT_REPLAYABLE` | The session has no replay payload: it came from `run`, or it was cancelled. | Replay only sessions that `record` finished. |
| `REPLAY_INCOMPATIBLE` | The session belongs to another project or adapter, or the game no longer advertises `replay` or `deterministic_replay`. | Replay with the same game and adapter; a different game build only warns. |
| `REPLAY_PAYLOAD_INVALID` | The stored payload no longer matches its hash. | The session was modified on disk; record a new one. |
| `CAPTURE_NOT_FOUND` | A capture ID given to `compare`, `timeline export`, or `clean` does not exist. | List `.cappy/captures/`. |
| `COMPARE_INCOMPATIBLE` | The two captures do not share a source. | Compare replays of one session, or runs of one scenario with the same parameters. |
| `COMPARISON_REGRESSED` | A gate failed (exit 1). | Expected when builds differ; `error.details` lists the failed gates. Inspect `worst-*` stills and the triptych. |
| `EXPORT_TARGET_EXISTS` | `timeline export --out` names an existing file. | Choose a new path; Cappy never overwrites exports. |
| `CLEAN_INCOMPLETE` | Some selected files were refused. | Cappy removed what it could prove it owns; `data.refused` says why the rest stayed. |
| `WORKSPACE_REGISTRY_INVALID` | `.cappy/cappy-workspace.json` is unreadable. | Cappy refuses to guess ownership. Ask the user before touching the workspace. |
| `ADAPTER_UNRESPONSIVE` | The game stopped answering heartbeats for `timeouts.livenessMs`. | A frozen or very slow main loop. Raise `timeouts.livenessMs` for heavy loading; movie captures already allow 5 minutes. |
| `MOVIE_FRAMES_UNREPORTED` | A movie capture's adapter did not report the operation's start or end frame. | Update the addon to one that reports frames, or use an OBS preset. |
| `MOVIE_FRAMES_MISSING`, `MOVIE_FRAMES_INVALID` | The game did not write every frame of the operation, or wrote frames of different or odd sizes. | Check that `launchArgs` start offline rendering into `{movieFile}`, and that the window size does not change during the operation. |
| `MOVIE_FRAMES_NOT_DRAWN` (in `details.adapterCode`) | Godot skipped drawing some frames, so the movie would repeat old pictures. | Keep the game's window on the screen and not minimized. On macOS, don't place a borderless window off-screen. |
| `MOVIE_FRAMES_BLANK` | Every sampled frame is one flat colour, apart from a thin border or a few stray pixels. | The game did not render: it ran with `--headless`, its camera saw nothing, or the renderer failed. |
| `MOVIE_ENCODE_FAILED` | FFmpeg could not hash or encode the frames, or the master did not match them. | `error.details.stderr` has FFmpeg's message. A timeout means `timeouts.processMs` is too small for the render. |
| `WINDOW_NOT_FOUND` | No window of the preset's `recorder.application` appeared within `waitMs`, or the window closed during the recording. | `error.details.applications` or `titles` lists what was on screen; use one of those names. Raise `waitMs` for a slow start. If the window closed, read the game's log for a crash. |
| `SCREEN_RECORDING_DENIED` | macOS does not let the application Cappy runs in record the screen. | The user allows that terminal or editor in System Settings, Privacy & Security, Screen & System Audio Recording, then restarts it. |
| `RECORDER_UNSUPPORTED` | The window recorder needs Apple silicon and macOS 14 or later. | Use an OBS preset on this machine. |
| `BATCH_INVALID` | The batch file is missing, not JSON, or has an invalid job (exit 2). | `error.details.issues` lists every problem. Set params, presets, and builds in the file, not as flags. |
| `BATCH_INCOMPLETE` | At least one batch job failed (exit 1). | `data.jobs` gives each job's status and error; rerun with `--keep-going` to run the rest anyway. |
| `OPERATION_CANCELLED` | Ctrl+C or a cancelled MCP request (exit 130). | Cappy closed the game and any OBS it started, and stopped its recording. A capture may keep a partial master; `clean --failed --dry-run` shows what is left. |

## Symptoms without a code

- **Nothing happens when pressing Play in the Godot editor.** Expected: the adapter is inert unless Cappy launched the game.
- **A release export never connects.** Expected: release exports ignore Cappy unless `cappy/allow_release_builds` is on. The game's log says `ignoring the controller in a release build`.
- **The capture is black (`OBS_PICTURE_BLACK` or `VIDEO_BLACK`) or shows the wrong window.** The OBS scene's source does not show the game. On Windows, name the window with `recorder.window` so Cappy finds it and refuses a black picture as it records. Launching with `--headless` also leaves nothing to capture. On macOS, OBS needs Screen Recording permission for display or window capture.
- **Clips start at the wrong moment.** Event times must be simulation milliseconds from the operation's start, not wall-clock or engine uptime.
- **A replay drifts from the recording.** The game's simulation is not deterministic for that payload: unseeded randomness, frame-rate-dependent logic, or input read outside the recorded log.
