# Cappy CLI

```text
cappy <command> [options]
```

Run from a project directory containing `cappy.config.json`, or pass `-C <dir>`. The public npm package is `@uppercut-labs/cappy`. Install it with `npm install --global @uppercut-labs/cappy` and run `cappy`, or use `npx @uppercut-labs/cappy`. Contributors should build the checkout with `npm run build` and invoke `node packages/cli/bin/cappy.js <command>` from the repository root.

## Global options

| Option                | Meaning                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `-j, --json`          | Print exactly one JSON document on stdout. Progress text is suppressed; nothing contains ANSI escapes. |
| `-C, --project <dir>` | Project directory (default: the current directory).                                                    |
| `-c, --config <path>` | Configuration file, relative to the project (default: `cappy.config.json`).                            |
| `-h, --help`          | Show help.                                                                                             |
| `-v, --version`       | Show the Cappy version.                                                                                |

### Shorthands

Every flag has a shorthand, and each shorthand is one whole token:

- A multi-word flag uses its initials, so `--no-capture` is `-nc`.
- A one-word flag uses its first letter, or its first two letters when the first letter is taken. For example, `--preset` is `-p` and `--param` is `-pa`.
- `-C` is kept for `--project`.

Shorthands never group: `-nc` is not `-n -c`, and `-jh` is an error. A value follows as the next argument (`-pa difficulty=3`) and is never translated, even when it starts with `-`. An unknown shorthand fails with `USAGE_INVALID` (exit 2).

```bash
cappy run boss_intro -pa difficulty=3 -p trailer -t 4 -j
```

## Result envelope

Every command returns the same envelope, printed as JSON with `--json`:

```json
{
  "schemaVersion": 2,
  "command": "run",
  "correlationId": "op_…",
  "kind": "succeeded",
  "data": {},
  "warnings": []
}
```

`kind` is `succeeded` or `failed`. On failure, `error` carries `code`, `message`, `operation`, bounded `details`, and `retryable` when known. `data` may still carry partial results, such as doctor checks or the state a capture reached. A cancelled command is `failed` with the code `OPERATION_CANCELLED`. The tools of `cappy mcp` return the same envelope.

Up to 1.x, the envelope said `ok` instead of `kind`. [Migrating to Cappy 2.0](migrating-to-2.md) shows both forms.

| Exit code | Meaning                                                                       |
| --------- | ----------------------------------------------------------------------------- |
| 0         | success                                                                       |
| 1         | operation failed                                                              |
| 2         | invalid usage (bad flags, unknown session, existing take, invalid parameters) |
| 3         | invalid or missing configuration                                              |
| 4         | missing or unusable external dependency (game command, FFmpeg, OBS)           |
| 70        | internal error                                                                |
| 130       | cancelled                                                                     |

## Cancelling a command

Ctrl+C, SIGTERM or a closed terminal (SIGHUP; on Windows also Ctrl+Break) cancels `run`, `record`, `replay`, `scenarios`, `batch`, and `compare-builds` from their start. The command stops what it started, prints its result with the error `OPERATION_CANCELLED`, and exits 130. That also holds while OBS is starting, while the game is launching, and while the adapter prepares.

- By the time the command returns, the game is gone, and so is the [portable OBS](presets.md#a-portable-obs) if the command started it.
- That includes a game whose launcher ended before it. On Windows there is one exception: a game that the launcher did not start itself, but through another program that has ended too.
- What the portable OBS or the window recorder had recorded becomes the `master` of the cancelled capture. A cancelled recording in your own OBS is stopped, and its file stays where your OBS wrote it.
- Windows ends Cappy 5 seconds after its console window was closed. That is enough for all of this, unless the recording is several GB: one that Cappy had not finished reading by then stays in the `recordings` folder of the [portable OBS's directory](#cappy-obs-install), and the capture has no manifest. Press Ctrl+C instead to give it the time it needs.
- In a terminal the game receives Ctrl+C too, and may quit first. So when a game quits, disconnects, or reports a failure, Cappy waits up to half a second for a Ctrl+C before it counts that as a failure.
- Once a capture's recording has stopped, Cappy finishes that capture: it checks the master and makes the derivatives. A batch then starts no further job, and `compare-builds` compares nothing.
- A second Ctrl+C ends Cappy at once, without a result, and ends the game and the portable OBS with it.

## `cappy doctor`

Checks configuration, the managed workspace, the game command, FFmpeg/ffprobe, OBS, and the window recorder without launching the game or recording. Each check reports `pass`, `warn`, `fail`, or `skip`:

`config`, `workspace.root`, `workspace`, `workspace.gitignore`, `game`, `ffmpeg`, `ffprobe`, `obs`, `obs.scenes`, `recorder.window`

Warnings such as an un-ignored `.cappy/`, an older Godot addon, or addon files that differ from the lock do not fail doctor. OBS is only read (`GetVersion`, `GetSceneList`). The scenes of managed presets are not expected to exist, because Cappy creates them. With `obs.portable`, the `obs` check reports whether Cappy's portable OBS is installed and whole, and whether a capture is using it; doctor does not start it. The `recorder.window` check appears when a preset uses the [window recorder](presets.md#window-one-macos-window-without-obs) and says what is missing; it looks the Screen Recording permission up and never opens the macOS prompt. On a platform without that recorder it is a warning, unless the default preset needs it.

## `cappy addon install [path]`

Install or update the Godot addon directly from the current Cappy package. Omit `path` for the current project, or pass the directory that contains `project.godot`. A relative path is resolved from the project directory selected by `-C`. No capture config is required.

This writes `addons/cappy/` and `addons/cappy.lock.json`. Existing unrelated files are left alone, and an identical install writes nothing. Enable the plugin or set up its autoload after installing.

## `cappy obs install`

Windows x64 only. Downloads the official portable release of OBS Studio that this version of Cappy is pinned to (33.0.3, 236 MB) from the OBS project's GitHub releases, checks its size and SHA-256, and unpacks it (about 620 MB). Captures use it when the config sets [`obs.portable`](presets.md#a-portable-obs). A capture never downloads it: without it, the capture fails with `OBS_PORTABLE_MISSING` (exit 4).

It goes into `.cappy-obs` in your home directory, or the folder named by the `CAPPY_OBS_HOME` environment variable, which later commands need too. Running the command again does nothing unless files are missing; then it installs them again and keeps the settings. To remove the portable OBS, delete that folder.

After installing, the command starts this OBS once, hidden, and closes it again, to check that it works. Windows Firewall may ask about it then, because OBS listens for connections. You can refuse: Cappy connects from the same computer only. If OBS does not start, the command reports `OBS_UNREACHABLE` (exit 4) and names its log; the installed files stay. Ctrl+C during that first start closes OBS again and exits 130, and the installed files stay as well. A failed download or check installs nothing and reports `TOOL_FAILED`.

## `cappy scenarios`

Launches the game, completes the handshake, and lists registered scenarios with their parameter schemas and required capabilities, plus the adapter's identity, build, and capabilities. Nothing is recorded. The game is stopped afterwards.

## `cappy run <scenario>`

Captures an authored scenario.

| Option                   | Meaning                                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-pa, --param key=value` | Scenario parameter; repeatable. Parsed and validated against the adapter's schema; defaults are applied.                                            |
| `-p, --preset <name>`    | Capture preset (default: `defaultPreset`, or a master-only preset). See [presets.md](presets.md) for derivatives and event anchors.                 |
| `-t, --take <n>`         | Explicit take number. Fails with `TAKE_EXISTS` if that take already succeeded.                                                                      |
| `-nc, --no-capture`      | Run the scenario without recording anything: no OBS, no FFmpeg, no capture or take. The scenario session is still stored, with its `timeline.json`. |

Pipeline: preflight (config, preset options, FFmpeg/ffprobe, workspace, OBS scene and idle state) before the game launches; scenario and parameter validation; take allocation; scenario session record; `ready`; confirmed OBS start; scenario start; events; completion; confirmed OBS stop; verified master moved into `captures/<capture-id>/`; ffprobe; the [finished-video check](presets.md#finished-video-check); derivatives; manifest. `data.state` is `succeeded` only when everything passed. A master that fails the check exits 1 with `VIDEO_BLACK`, `VIDEO_FROZEN`, or `VIDEO_SILENT`. A capture that needs the check fails before the game launches when FFmpeg is missing. Ctrl+C [cancels](#cancelling-a-command) (exit 130) and stops the recording Cappy started.

With a preset whose recorder is `movie` ([presets.md](presets.md#recorders)), there is no OBS: the game renders every frame offline, and after the scenario Cappy keeps exactly its frames, hashes them, and encodes the master itself. `data.recorder` is `movie`, and `data.movie` reports the frame rate, frame count, size, and the game's frames the master holds.

With the recorder `window`, on Apple silicon macOS, there is no OBS either: once the adapter is ready, Cappy records the application's window and sound itself. `data.recorder` is `window`, and `data.window` names the window and gives the master's size. A capture that fails or is cancelled in the middle keeps what was recorded until then.

With `--no-capture`, `data` is `{ captured: false, sessionId, scenario, status, events, timeline, log }`, and `--take` is refused. The preset's presentation and required capabilities still apply; its recorder and derivatives do not.

## `cappy record`

Records a freeform, replayable session while you play.

| Option                     | Meaning                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `-d, --duration <seconds>` | Stop automatically.                                                                                           |
| `-ca, --capture`           | Also record an OBS master into the session.                                                                   |
| `-p, --preset <name>`      | Preset whose scene `--capture` uses. An OBS preset only: a movie or window preset fails with `USAGE_INVALID`. |

Press Enter to stop and keep the session; Ctrl+C [cancels](#cancelling-a-command) it (state `cancelled`, exit 130). With `--capture` and the portable OBS, a cancelled or failed session keeps what was recorded until then, and the result names it as `data.master`. The adapter's replay payload is stored byte-for-byte in `sessions/<session-id>/replay.bin`.

`data` is `{ session, replayable, events, log }`, plus `master` with `--capture`. `session` is the [session file](storage.md#session-files): `session.state.kind` says how the recording ended.

## `cappy replay <session-id>`

Captures a stored session's replay through the same pipeline as `run`, with a manifest whose source is the replayed session. Options: `-p, --preset`, `-t, --take`, and:

| Option              | Meaning                                                    |
| ------------------- | ---------------------------------------------------------- |
| `-nc, --no-capture` | Play the session back without OBS or FFmpeg, to verify it. |

Before anything launches, the stored payload must still match its SHA-256 and the session must belong to this project. After the handshake, the adapter must match the recording adapter and advertise the capabilities the replay needs (`replay`, plus `deterministic_replay` when the recording had it). A different game build only warns. Sessions recorded by Cappy 1.x replay too.

## `cappy compare <capture-a> <capture-b>`

Compares two successful captures of the same source. Usually these are replay captures of one session, made with two game builds. A is the reference.

```bash
cappy replay ses_…                       # with build 1
cappy replay ses_…                       # with build 2
cappy compare cap_A cap_B --min-ssim 0.97
```

| Option                           | Meaning                                                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `-ms, --min-ssim <score>`        | Gate: the mean SSIM must be at least this score (0 to 1).                                          |
| `-mfs, --min-frame-ssim <score>` | Gate: every frame's SSIM must be at least this score, which catches a glitch lasting a few frames. |
| `-mdm, --max-drift-ms <ms>`      | Gate: no matched game event may drift more than `ms` either way.                                   |
| `-rse, --require-same-events`    | Gate: every game event type must occur equally often in A and B.                                   |

Without gates, scores and the timeline diff are informational, and a completed comparison exits 0. If any gate fails, the comparison is recorded as `regressed` and exits 1 with `COMPARISON_REGRESSED`, whose details list the failed gates. The manifest (`comparisonVersion: 2`) records the `gates` given and the `failedGates`. A value out of range fails with `USAGE_INVALID` (exit 2) before any media work.

What `compare` does:

- Both captures must be `succeeded` and share a source: the same replayed session, or the same scenario with the same parameters. Their masters must still match their manifests. Anything else is refused before any media work: `COMPARE_INCOMPATIBLE` or `COMPARE_INPUT_INVALID` (exit 1), and `CAPTURE_NOT_FOUND` or `USAGE_INVALID` (exit 2).
- Each capture's `SCENARIO_STARTED` or `REPLAY_STARTED` is time zero. The compared span is the shorter of the two operations.
- B is scaled to A's size, and both are sampled at A's frame rate.
- Results go under `comparisons/<cmp-id>/`:
  - `triptych.mp4`: A, B, and their difference amplified four times, side by side;
  - `frames.json`: per-frame SSIM and PSNR;
  - `worst-<n>-a.png`, `worst-<n>-b.png`, and `worst-<n>-diff.png`: A, B, and the difference at up to three lowest-SSIM moments, at least a second apart (`n` = 1 is the worst). Each shows the frame at or before the moment;
  - `manifest.json`.
- A timeline diff compares the adapter events of the two captures, by type and in order of occurrence, with times measured from each aligned start. For each type it reports the counts in A and B, the occurrences missing from B or extra in B, and the mean and largest drift (B's time minus A's). A count difference adds a warning. The timeline diff never changes the status or exit code; only `--min-ssim` does.
- It needs FFmpeg and ffprobe, and exits 4 without them. It never launches the game or touches OBS.
- FFmpeg runs inside the comparison directory. On Windows, an FFmpeg wrapper script (`.cmd`) cannot run in a network-share (UNC) directory, so use `ffmpeg.exe` itself when the managed root is on a share.
- A warning notes when both captures report the same game build, or neither reports one.

`data` carries:

- the comparison ID and `status` (`succeeded`, `regressed`, or `failed`);
- both captures, with their aligned starts;
- `alignment` and `normalization`;
- `scores`: SSIM mean, minimum, and the minimum's time; PSNR mean and minimum, which are `null` when every frame is identical;
- `worstFrames` and `timelineDiff`;
- the artifacts, and the manifest path. A failed FFmpeg run exits 1 with `COMPARISON_FAILED` and leaves only a `failed` manifest.

## Named builds and `--build`

`builds` in `cappy.config.json` names alternative launch commands for the game, for example two exports of it, or the same project with different arguments:

```json
"game": { "command": "godot", "args": ["--path", "/games/demo"] },
"builds": {
  "v1": { "game": { "args": ["--path", "/builds/v1"] } },
  "v2": { "game": { "command": "/builds/v2/Demo.x86_64", "args": [] } }
}
```

- Each field a build gives (`command`, `args`, `cwd`) replaces the base `game`'s field.
- A build's `env` is merged over `game.env`, so builds can differ only in their environment: `"look-n64": { "env": { "LOOK": "n64" } }`. Neither may set `CAPPY_ENDPOINT`, `CAPPY_SESSION_TOKEN`, or `CAPPY_FRAME_RATE`, which Cappy sets for every launch (`CONFIG_INVALID`, exit 3).
- `-b, --build <name>` on `run`, `replay`, `record`, and `scenarios` launches that build. `base` means the plain `game`, and no build may be named `base`.
- An unknown build fails with `BUILD_NOT_FOUND` (exit 2) before anything launches.
- A capture's manifest records the build as `build.name`, next to the `gameBuild` the adapter reports.
- `doctor` checks every build's command (`game.<name>`).

## `cappy compare-builds <session | scenario> <build-a> <build-b>`

Captures the same moment with two builds, then compares them:

```bash
cappy compare-builds ses_… v1 v2 --min-ssim 0.97 --require-same-events
cappy compare-builds boss_intro base v2 -pa difficulty=3
```

- A session ID (`ses_…`) is replay-captured with each build. Anything else is a scenario, run with each build and the given `--param` values.
- `--preset` applies to both captures, and the comparison gates (`-ms`, `-mfs`, `-mdm`, `-rse`) apply to the comparison.
- Each step is the ordinary command, so the result is two captures and a comparison, each with its own manifest.
- `data` holds `builds`, `a`, `b`, and `comparison`. The exit code is the comparison's (0, or 1 when it regresses).
- The first failed capture stops the command, with that capture's error and exit code.
- The two build names must differ, and `--build` and `--no-capture` do not apply.

## `cappy batch <file.json>`

Captures a list of scenarios and replays one after another, each with its own parameters, preset, and build:

```json
{
  "continueOnFailure": false,
  "defaults": { "preset": "background", "params": { "seconds": 10 } },
  "jobs": [
    { "name": "ps1 dusk", "scenario": "flyover", "params": { "look": "ps1", "time": "dusk" } },
    { "name": "n64 noon", "scenario": "flyover", "params": { "look": "n64" }, "build": "n64" },
    { "session": "ses_…", "preset": "trailer" }
  ]
}
```

```bash
cappy batch renders.json --keep-going --out renders-summary.json
```

| Option              | Meaning                                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `-kg, --keep-going` | Run every job even when one fails (the file's `continueOnFailure` does the same).                                |
| `-o, --out <path>`  | Also write the summary as a new file, relative to the project. It is never overwritten (`EXPORT_TARGET_EXISTS`). |

- A file is a list of jobs, or an object with `jobs`, optional `defaults` (`preset`, `build`, and `params`, merged under each job's), and `continueOnFailure`.
- A job is a `scenario` with `params`, or a `session` to replay; `name` labels it in the summary.
- Each job is the ordinary `run` or `replay`, so it gets its own capture, take, manifest, log, and correlation ID.
- The file is validated, and every preset and build checked, before anything launches: `BATCH_INVALID`, `PRESET_NOT_FOUND`, or `BUILD_NOT_FOUND` (exit 2). `--param`, `--preset`, `--build`, `--take`, and `--no-capture` belong in the file and are refused on the command line.
- By default the first failed job stops the batch and the rest are `skipped`. Ctrl+C always stops it, with exit 130.
- `data` is the summary: `batchVersion`, `file`, `counts` (total, succeeded, failed, cancelled, skipped), and per job its status, capture ID, take, manifest, and any error. Any failed job makes the command exit 1 with `BATCH_INCOMPLETE`.

## `cappy timeline export <capture-id | session-id>`

Exports a timeline for other tools:

```bash
cappy timeline export cap_… -fo vtt -o events.vtt   # captions over the capture's video
cappy timeline export cap_… -fo csv > events.csv
cappy timeline export ses_…                          # JSON on standard output
```

| Option                   | Meaning                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `-fo, --format <format>` | `json` (the default), `csv`, or `vtt`.                                                                                                 |
| `-o, --out <path>`       | Write a new file (relative to the project) instead of standard output. An existing file is never overwritten (`EXPORT_TARGET_EXISTS`). |

The formats:

- A capture's timeline is on the master clock, so it lines up with its video. A session's timeline is on the session's clock.
- **JSON**: `{ timelineExportVersion, source, clock, sync?, events }`. It is described by [schemas/timeline-export.schema.json](schemas/timeline-export.schema.json), and each event by [schemas/timeline-event.schema.json](schemas/timeline-event.schema.json). Both are generated from Cappy's runtime schemas by `npm run schemas`.
- **CSV**: `seq,t_ms,type,source,duration_ms,id,payload`, RFC 4180 quoting, and the payload as compact JSON.
- **WebVTT**: one cue per event, lasting its `durationMs` or one second, whichever is longer. The cue is identified by the event ID, and its text is the event type followed by its payload as `key=value` pairs. Load it as subtitles in a player, or pass it to FFmpeg.

Export files belong to you: Cappy never registers, overwrites, or deletes them. With `--json`, `data` carries the format, source, event count, and either the `content` or the `path`.

## `cappy clean [<id>...]`

Deletes captures, sessions, comparisons, and logs that Cappy created, at once. See [storage.md](storage.md#cappy-clean) for exactly what each item covers and what is protected.

| Option                    | Meaning                                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `<id>...`                 | Capture (`cap_…`), session (`ses_…`), or comparison (`cmp_…`) IDs.                                                                            |
| `-f, --failed`            | Failed, cancelled, and interrupted captures, sessions, and comparisons.                                                                       |
| `-l, --logs`              | Every command log.                                                                                                                            |
| `-a, --all`               | Every capture, session, comparison, and log.                                                                                                  |
| `-ot, --older-than <age>` | Only bulk-selected items older than an age such as `90m`, `12h`, `7d`, or `2w`. Alone, it applies to `--all`. It cannot be combined with IDs. |
| `-dr, --dry-run`          | Report what would be removed and change nothing.                                                                                              |

`data` reports `items` (ID, kind, files, bytes), `removed`, `missing`, `refused`, `kept`, `skipped`, `retiredTakes`, and `bytesFreed`. With `--dry-run`, `removed` and `bytesFreed` describe what would happen. A refused file or ID makes the command exit 1 with `CLEAN_INCOMPLETE`, after everything else selected has been removed. A command with no selector, or with `--older-than` and IDs, exits 2.

## Logs and correlation

`record`, `run`, and `replay` write `logs/<correlation-id>.jsonl` in the managed workspace. A batch's jobs each write their own. The same correlation ID is in the JSON result, the session, the manifest, and every timeline event.
