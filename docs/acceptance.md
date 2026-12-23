# V1 host acceptance

Each supported host is accepted separately. A result on one operating system is never taken as evidence for another. Items not yet run are listed as unresolved, not as supported. Both V1 hosts, macOS and Windows, are accepted. Linux was accepted post-V1, with real OBS capture unverified (see [Linux](#linux-accepted-obs-unverified)).

## How to run acceptance on a host

```bash
npm install
npm run typecheck
npm run lint
npm test                                   # normal suite; needs no OBS, Godot, or FFmpeg
CAPPY_REAL_TOOLS=1 npm test                # adds real FFmpeg/ffprobe and headless Godot 4.x
CAPPY_OBS_SMOKE=1 CAPPY_OBS_SCENE=Capture npm test   # adds real OBS capture (OBS running, WebSocket on)
npm run model:check                        # Graphviz (WebAssembly) model validation
```

On Windows, also run `pwsh -NoProfile -File scripts/acceptance/windows-ctrl-c.ps1` from an interactive console.

Then follow [getting-started.md](getting-started.md) end to end with the Godot demo, including step 7 (captures with OBS).

## macOS: accepted

Host: macOS 27.0 (arm64), Node.js 24.18.0, Godot 4.7.2, FFmpeg/ffprobe 9.0.1, OBS Studio 32.2.2 (WebSocket 5.7.4). Run 2026-09-25 (America/Chicago).

| Area                           | Result | Evidence                                                                                                                                                                                                                                                                   |
| ------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck, lint, whitespace    | Pass   | `npm run typecheck`, `npm run lint`, `git diff --check`                                                                                                                                                                                                                    |
| Normal suite                   | Pass   | `npm test`: 189 passed, 10 skipped (opt-in real-tool tests)                                                                                                                                                                                                                |
| Real FFmpeg/ffprobe            | Pass   | `CAPPY_REAL_TOOLS=1 npm test`: a real H.264/AAC master probed; real mp4, clip, thumbnail, and still derivatives; a zero-frame still fails and keeps the master                                                                                                             |
| Real Godot scenario and replay | Pass   | headless Godot 4.7.2: scenario registry, deterministic `orb_launch` timelines, validation hook, freeform record and replay, replay captured through the full pipeline (with the fake OBS)                                                                                  |
| Processes                      | Pass   | game launched with endpoint and token; process group stopped after `scenarios`; a game that never connects is killed after `connectMs`; a game that exits early is reported                                                                                                |
| Signals                        | Pass   | the real `cappy` binary exits 130 on SIGINT with cancelled metadata; Enter stops a recording                                                                                                                                                                               |
| Paths                          | Pass   | traversal, absolute, drive-letter, symlinked-directory, and swapped-symlink cases rejected; real paths used for Git-ignore checks under `/private/var` temp folders                                                                                                        |
| Getting started, steps 1-6     | Pass   | build, `godot:demo`, config, `doctor`, `scenarios`, `record`, `replay --no-capture` followed literally in a new project                                                                                                                                                    |
| Real OBS capture               | Pass   | `CAPPY_OBS_SMOKE=1 CAPPY_OBS_SCENE=Capture npm test`: doctor passes against real OBS with password authentication; a real recording is confirmed started and stopped, verified, moved out of `~/Movies`, probed, and processed; the manifest does not contain the password |
| Getting started, step 7        | Pass   | with real OBS and real Godot: `run orb_launch --param power=4` produced a 1280x720 QuickTime master, MP4 and thumbnail derivatives, and a manifest with `timing.sync`; `replay <session-id>` captured the recorded Godot run the same way                                  |
| Graphviz model check           | Pass   | `npm run model:check` with Graphviz 16.1.0 (WebAssembly); a malformed model is rejected; `npm run model:render` writes `docs/system-model.svg`                                                                                                                             |

## Windows: accepted

Host: Windows 11 (NT 10.0.26200, x64), Node.js 24.18.0, Godot 4.7.2, FFmpeg/ffprobe 6.0, OBS Studio 32.2.2 (WebSocket 5.7.4). Run 2026-09-25 (America/Chicago).

| Area                          | Result | Evidence                                                                                                                                                                                                                                                              |
| ----------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck, lint               | Pass   | `npm run typecheck`, `npm run lint`                                                                                                                                                                                                                                   |
| Normal suite                  | Pass   | `npm test`: 187 passed, 12 skipped (10 opt-in real-tool tests, 2 POSIX-only signal tests)                                                                                                                                                                             |
| Real FFmpeg, Godot, and OBS   | Pass   | with every opt-in switch on: 197 passed, 2 skipped (the POSIX-only signal tests)                                                                                                                                                                                      |
| `cmd.exe` launches            | Pass   | fake FFmpeg/ffprobe run through `.cmd` launchers across the doctor, capture, derivative, and failure tests                                                                                                                                                            |
| Processes                     | Pass   | a game that never connects is stopped with `taskkill /T /F`; game processes end after each command                                                                                                                                                                    |
| Paths                         | Pass   | drive-letter, traversal, and junction cases rejected; masters moved from `C:\Users\<user>\Videos` into the workspace; nothing left behind                                                                                                                             |
| Getting started, steps 1-7    | Pass   | `doctor` (all checks pass), `scenarios`, `record`, `replay --no-capture`, `run orb_launch --param power=4`, and `replay <session-id>` with real Godot and OBS; both manifests `succeeded` with 1280x720 MP4 masters, MP4 and thumbnail derivatives, and `timing.sync` |
| Graphviz model check          | Pass   | `npm run model:check` (WebAssembly Graphviz 16.1.0)                                                                                                                                                                                                                   |
| Ctrl+C from a Windows console | Pass   | `scripts/acceptance/windows-ctrl-c.ps1`, run in an interactive console: exit 130, `OPERATION_CANCELLED`, session `cancelled`, no processes left                                                                                                                       |

The OBS run used a separate portable OBS (`--portable`, WebSocket port 4456) with a color-source test scene, so the host's own OBS configuration was not touched.

Found and fixed during the Windows run: npm on Windows does not create the `cappy` command shim when the bin target does not exist at install time, so `npx cappy` failed after `npm install` followed by `npm run build`. The bin is now a committed launcher (`packages/cli/bin/cappy.js`) that loads the build and explains when it is missing.

## Post-V1 increments (CAP-011 to CAP-015)

These cover whole-token flag shorthands, `cappy clean` with retired takes, event-anchored derivatives, and `cappy compare`. Each host is accepted separately, as for V1. Both hosts ran the Godot demo with real Godot 4.7.2, real FFmpeg, and a real OBS whose `Capture` scene is a color test source. The masters therefore prove the capture, anchoring, comparison, and cleanup pipeline, not the game's pixels. Cappy never changes OBS scenes.

Run the same flow on a host with a project configured like the one below, then run the commands in order:

```json
"presets": {
  "accept": { "derivatives": [
    { "kind": "mp4", "role": "delivery" },
    { "kind": "clip", "role": "second-bounce", "options": { "start": { "event": "BOUNCE", "offset": -0.5, "where": { "bounce": 2 } }, "end": { "event": "SETTLED", "offset": 0.5 } } },
    { "kind": "still", "role": "settled", "required": false, "options": { "at": { "event": "SETTLED" } } },
    { "kind": "thumbnail", "role": "launch", "options": { "at": { "event": "LAUNCH" } } } ] },
  "replay": { "derivatives": [ { "kind": "thumbnail", "role": "thumb", "options": { "at": { "event": "REPLAY_STARTED" } } } ] },
  "broken": { "derivatives": [ { "kind": "clip", "role": "finale", "options": { "start": { "event": "BOSS_DEFEATED" }, "duration": 1 } } ] }
}
```

```bash
cappy run orb_launch -pa power=4 -p accept   # anchored clip, still, and thumbnail
cappy record -d 3
cappy replay <session> -p replay             # twice
cappy compare <capture-1> <capture-2> -ms 0.95
cappy run orb_launch -p broken               # fails: its anchor never happens
cappy clean --failed -dr                     # then without -dr
cappy clean <comparison> <capture-1> -dr     # then without -dr
cappy replay <session> -p replay -t 1        # refused: take 1 is retired
```

### macOS: accepted

Host: macOS 27.0 (arm64), Node.js 24.18.0, Godot 4.7.2 (windowed), FFmpeg/ffprobe 9.0.1, OBS Studio 32.2.2 (WebSocket 5.7.4). Run 2026-09-25 (America/Chicago) with the final code, after every fix listed on this page.

| Area                               | Result | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck, lint, whitespace, model | Pass   | `npm run typecheck`, `npm run lint`, `git diff --check`, `npm run model:check`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Normal suite                       | Pass   | `npm test`: 253 passed, 14 skipped (opt-in)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Every real tool                    | Pass   | `CAPPY_REAL_TOOLS=1 CAPPY_OBS_SMOKE=1 CAPPY_OBS_SCENE=Capture npx vitest run`: 267 passed                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Anchored derivatives               | Pass   | The `second-bounce` clip ran from `BOUNCE` (`bounce` = 2) minus 0.5 s (1322.9 ms) through `SETTLED` plus 0.5 s, and was clamped to the master's end (2300 ms) with a warning. This master ended before `SETTLED` (2322.9 ms), so the `settled` still was clamped to 2300 ms, with a warning, and still got the master's last frame (1280x720 PNG). The `launch` thumbnail is at `LAUNCH`. The manifest records every window and event ID.                                                                              |
| Comparison                         | Pass   | Two replay captures of one recorded session compared `succeeded`, aligned on `REPLAY_STARTED` over 2984 ms at 1280x720 and 30 fps (89 frames, SSIM 1.0 against the static test scene). Worst frames at 0, 1000, and 2000 ms. The timeline diff shows five event types with equal counts and 0 ms drift (deterministic replay). The same-build warning appeared.                                                                                                                                                        |
| Cleanup                            | Pass   | `clean --all -dr` on a project with no workspace created nothing. `clean --failed -dr` previewed the failed capture (`DERIVATIVE_ANCHOR_UNRESOLVED`) and its scenario session, and the real run removed exactly those files. `clean <comparison> <capture-1>` removed both, exactly as previewed, retired take 1 of the replayed session, and kept the session. Repeating it exits 1 with `not_found`. Registry schema 2. `replay … -t 1` exits 2 with `TAKE_EXISTS` (retired). No registry lock file was left behind. |
| Shorthands                         | Pass   | Every command above used shorthands (`-pa`, `-p`, `-d`, `-ms`, `-dr`, `-t`, `-j`)                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Found and fixed during this run: an anchored still at `SETTLED` got no frame. The OBS master reported 2333 ms, but its last decodable frame was at 2267 ms, and seeking past it yields nothing. Stills, thumbnails, and comparison worst-frame stills now read the second of video that ends at the requested time and keep its last frame, the frame at or before that time. A real-FFmpeg regression test with a master whose audio outlasts its video covers this.

Found and fixed after an independent review of CAP-011 to CAP-015, before the final runs on both hosts:

- `clean` could walk into an item directory, or a whole storage area, that was a link or junction, and remove empty directories outside the managed root. Such items are now refused as `symlink` and never walked. Only folders named like Cappy IDs count as items.
- Registry updates from concurrent commands could overwrite each other. Every update now holds an exclusive lock file, and a stale lock is broken after 10 s. A test with four concurrent writers keeps all 40 entries and every retired take.
- Option values starting with `-` (`--config -c`) were rejected by strict parsing. They now pass as values.
- `clean --dry-run` could create `.cappy/` or a missing storage area. It now opens the workspace read-only.
- Any live command now protects every `active` session from `clean`, as SPEC 11.7 says.
- The V1 "OBS disconnects during the scenario" test fired on a fixed 400 ms timer, which made it fragile under Windows' heavier parallel load. It now disconnects just after OBS receives `StartRecord`.
- The real-FFmpeg "identical masters" comparison test failed once on macOS right after a restart. Its test pattern moves, and the two captures' aligned starts differ by a few milliseconds. When they land on either side of a frame boundary, the frames compare one apart, which scored 0.9984 against the test's 0.999. The test now uses a static pattern, which scores 0.99997 in the same case. Product behavior is unchanged: that one-frame capture jitter is why the gate uses mean SSIM (ADR-015).

### Windows: accepted

Host: Windows 11 (NT 10.0.26200, x64), Node.js 24.18.0, Godot 4.7.2 (headless), FFmpeg/ffprobe 6.0, portable OBS Studio 32.2.2 (WebSocket 5.7.4, port 4456, color test scene). Run 2026-09-25 (America/Chicago) over SSH, with the tree synced from macOS.

| Area                     | Result | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck, lint, model   | Pass   | `npm run typecheck`, `npm run lint`, `npm run model:check`                                                                                                                                                                                                                                                                                                                                                                   |
| Normal suite             | Pass   | `npx vitest run`: 251 passed, 16 skipped (opt-in and POSIX-only)                                                                                                                                                                                                                                                                                                                                                             |
| Every real tool          | Pass   | `CAPPY_REAL_TOOLS=1 CAPPY_OBS_SMOKE=1` with real FFmpeg, Godot, and OBS: 265 passed, 2 skipped (the POSIX-only signal tests). The OBS smoke file also passes on its own (2 passed), and the final version of `compare.test.ts` passes with real FFmpeg (13 passed).                                                                                                                                                          |
| Anchored derivatives     | Pass   | The `second-bounce` clip ran from `BOUNCE` (`bounce` = 2) minus 0.5 s (1300.9 ms) through `SETTLED` plus 0.5 s, and was clamped to the master's end (2333 ms) with a warning. The `settled` still is at `SETTLED` (2300.9 ms), 1280x720, and the `launch` thumbnail is at `LAUNCH`.                                                                                                                                          |
| Comparison               | Pass   | Two replay captures of one recorded session compared `succeeded`, aligned on `REPLAY_STARTED` over 3014 ms at 1280x720 and 30 fps (90 frames, SSIM 1.0). Worst frames at 0, 1000, and 2000 ms, and all 12 outputs present. The timeline diff shows five event types with equal counts and at most 0.001 ms drift. The same-build warning appeared.                                                                           |
| Cleanup                  | Pass   | `clean --failed -dr` previewed the failed capture (`DERIVATIVE_ANCHOR_UNRESOLVED`) and its scenario session, and the real run removed exactly the previewed files. `clean <comparison> <capture-1>` did the same, retired take 1 of the replayed session, and kept the session. Repeating it exits 1 with `CLEAN_INCOMPLETE`. Registry schema 2. `replay … -t 1` exits 2 with `TAKE_EXISTS`. No master was left in `Videos`. |
| Shorthands in PowerShell | Pass   | Typed at a prompt, `npx cappy clean --all -dr -C <dir> -j` and `npx cappy doctor -j -c missing.json` behave as documented. (A PowerShell script function must call `node packages/cli/bin/cappy.js @args`, because npm's `npx.ps1` shim drops splatted arguments there.)                                                                                                                                                     |

Found and fixed during the Windows runs:

- An adapter-server connect timeout that fired after the server closed threw an uncaught `TypeError` while reading the closed socket's address. This was a V1 latent bug that the heavier parallel load exposed. The endpoint is now fixed when the server starts listening.
- Four workspaces opened at once on a fresh root could fail with "not writable": Windows refuses to rename over a file another handle is reading. Creating a missing registry now takes the registry lock too, and registry reads and renames retry briefly on Windows' transient `EPERM`, `EACCES`, and `EBUSY`.
- Under the full parallel real-tool load, several V1 integration tests exceeded Vitest's 5 s default. The suite timeout is now 30 s.
- The real OBS took more than 10 s to identify under that load, so the smoke test's own config now allows `obsMs` 30 s.

## Second post-V1 batch (CAP-017 to CAP-022)

This batch covers every-match derivatives, comparison gates, named builds and `compare-builds`, timeline export, and presentation for replays. Both hosts ran the Godot demo with a `bounces` preset (an `"every"` clip over `BOUNCE`), the demo's variant as build `b`, and `normal` and `slowmo` (`timeScale` 0.5, `close` camera) presets.

### macOS: accepted, including a real visual difference

Host: macOS 27.0 (arm64), Node.js 24.18.0, Godot 4.7.2 (windowed), FFmpeg 9.0.1, OBS Studio 32.2.2. Run 2026-09-25 (America/Chicago).

The owner granted OBS Screen Recording permission and approved a separate OBS scene, "Cappy Game", so these captures show the game's own pixels. The existing "Capture" scene was not changed. Cappy switched scenes with `obs.switchScene`, and the program scene was set back to "Capture" afterwards.

"Cappy Game" holds a macOS Screen Capture source of the main display, cropped to the demo window's content. The game is launched with `--position 240,240 --always-on-top`, so the window is always in the same place. Application capture of `org.godotengine.godot` produced no frames of the demo window on this host, which is why display capture is used.

| Area                                     | Result | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Suites                                   | Pass   | typecheck, lint, `npm test` (284 passed, 18 skipped), and every real tool including OBS (`CAPPY_REAL_TOOLS=1 CAPPY_OBS_SMOKE=1 …`: 302 passed), plus `npm run model:check`                                                                                                                                                                                                                                                                                        |
| Every-match clips                        | Pass   | One clip per bounce: `bounce-1` to `bounce-4`, each window 150 ms either side of its `BOUNCE`. The last is clamped to the master's end with a warning.                                                                                                                                                                                                                                                                                                            |
| `compare-builds` catches a visual change | Pass   | `compare-builds orb_launch base b -pa power=4 --min-ssim 0.999` exits 1 with `COMPARISON_REGRESSED` (`failedGates: ["minSsim"]`): mean SSIM 0.9971, minimum 0.9954, mean PSNR 36.6 dB. The builds report `0.1.0` and `0.1.0+b`, and B's manifest has `build.name: "b"`. The worst-frame stills show the base's small orange orb, the variant's larger green orb, and a difference image highlighting exactly the orbs. The same comparison without gates exits 0. |
| Timeline export                          | Pass   | `timeline export <capture> -fo vtt -o events.vtt`: FFmpeg reads all 10 cues.                                                                                                                                                                                                                                                                                                                                                                                      |
| Slow-motion replay                       | Pass   | A recorded session replayed with `slowmo` produces the same 13 events in the same order over 2.0 times the span (3017 ms to 6033 ms), with each `simT` equal to the normal-speed time. Comparing it with the normal-speed replay warns about the different presentation.                                                                                                                                                                                          |

Found during this run: querying the capture source's display list over OBS WebSocket (`GetInputPropertiesListPropertyItems` for `display_uuid`) crashed OBS 32.2.2 on macOS. The display UUID was read from macOS instead, and OBS was restarted.

### Windows: accepted (pipeline; color-source scene)

Host: Windows 11 (NT 10.0.26200), Node.js 24.18.0, Godot 4.7.2 (headless), FFmpeg 6.0, portable OBS 32.2.2 on port 4456 with its color-source "Capture" scene. Run 2026-09-25 (America/Chicago).

| Area               | Result          | Evidence                                                                                                                                                                                          |
| ------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Suites             | Pass            | typecheck, lint, `npx vitest run` (282 passed, 20 skipped), and every real tool including OBS: 300 passed, 2 skipped (the POSIX-only signal tests)                                                |
| Every-match clips  | Pass            | Four clips, one per `BOUNCE`, the last clamped with a warning.                                                                                                                                    |
| `compare-builds`   | Pass (pipeline) | The base build and variant `b` (`0.1.0` and `0.1.0+b`) captured and compared `succeeded`. The color-source scene cannot show the game's pixels, so a visual regression is verified on macOS only. |
| Timeline export    | Pass            | FFmpeg reads all 10 WebVTT cues.                                                                                                                                                                  |
| Slow-motion replay | Pass            | The same 14 events over 2.000 times the span, and the presentation warning when compared with the normal-speed replay.                                                                            |

## Linux: accepted, OBS unverified

Linux became a supported host post-V1 (ADR-021, amending ADR-003). It is accepted in a throwaway container, rerun with `scripts/acceptance/linux-container.sh`. The script copies the repository into the container, installs FFmpeg and Godot there, and runs the full validation, so it needs only Docker or OrbStack on the host.

Host: Debian GNU/Linux 12 (bookworm), aarch64 (OrbStack on the owner's Mac, kernel 7.0.11), Node.js 24.21.0, npm 11.19.0, FFmpeg 5.1.9 (Debian), Godot 4.7.2 (official linux.arm64, headless). Run 2026-09-25 (America/Chicago) at CAP-021's code.

| Area                        | Result     | Evidence                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck, lint, model      | Pass       | `npm run typecheck`, `npm run lint`, `npm run model:check`                                                                                                                                                                                                                                                                                                                                                    |
| Normal suite                | Pass       | `npx vitest run`: 284 passed, 18 skipped (opt-in)                                                                                                                                                                                                                                                                                                                                                             |
| Real FFmpeg and Godot       | Pass       | `CAPPY_REAL_TOOLS=1 npx vitest run`: 300 passed, 2 skipped (the real-OBS smoke tests). This includes all 7 headless Godot tests: scenarios, record and replay, replay capture, the variant build through `compare-builds`, and half-speed close-camera replay. It also includes real-FFmpeg derivatives and every-match clips, comparisons with SSIM and worst frames, and WebVTT export read back by FFmpeg. |
| POSIX processes and signals | Pass       | The process-group, signal, and Ctrl+C-cancellation tests (skipped on Windows) pass on Linux.                                                                                                                                                                                                                                                                                                                  |
| Real OBS capture            | Unverified | Not run. OBS on a headless Linux host needs a virtual display (for example Xvfb) or a Linux desktop; `Ideas.md` keeps this. Capture tests on Linux use the fake OBS with real masters.                                                                                                                                                                                                                        |

No Linux-specific fix was needed.

## Uppercut Labs npm distribution preparation (2026-09-28)

This verifies the installed distribution separately from the historical capture
acceptance above. No npm package, GitHub release, or tag was published by this
migration. The repository was transferred intact to `uppercut-labs/cappy` and
made public after reviewing tracked contents and scanning all prior commits.

| Host                                                        | Source validation                                                                                                      | Installed package evidence                                                                                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS 27, arm64, Node 24.21.0                               | Typecheck, lint, 284 tests passed / 18 skipped, model, distribution build                                              | Local/global npm launchers; help/version; missing-config and missing-tools JSON; scenario discovery; record/replay without capture; SIGINT cancellation                                      |
| Windows 11, x64, Node 24.18.0, npm 11.16.0                  | Clean checkout and npm ci; typecheck, lint, 282 tests passed / 20 skipped with four workers; model, distribution build | Same tarball as macOS/Linux installed locally/globally; actual `.cmd` launchers; diagnostics, discovery, record/replay; installed entrypoint cancelled through a native console Ctrl+C event |
| Debian bookworm container, arm64, Node 24.21.0, npm 11.19.0 | Fresh source copy and npm ci; build, typecheck, lint, 284 tests passed / 18 skipped, model, distribution build         | Local/global npm launchers; help/version; diagnostics, discovery, record/replay; SIGINT cancellation                                                                                         |

The tested `@uppercut-labs/cappy@0.1.0` archive contains four files: manifest,
README, MIT license, and the executable. Its only runtime dependencies are
registry packages `ws` and `zod`; no implementation/fixture workspaces ship as
dependencies. SHA-256:

```text
276e64cd7a4b6cc1072229f079aba69363103ffa816e2297a4783a70ab25f237
```

`npm run package:check` packs the public workspace, installs outside the
checkout, and exercises these cases. It can also check a specific artifact with
`-- --tarball <path>`. The Windows cancellation helper allocates a fresh console
and enables Ctrl+C handling before launching the installed executable, avoiding
SSH's inherited ignore flag. It verifies exit 130, persisted cancelled metadata,
and simulator-child cleanup. This is an automated native console-event check;
the local/global `.cmd` launchers are separately verified for normal commands.

The first Windows full suite hit a transient fake-OBS stop timeout under the
default parallel load. Running with four workers passed; `vitest.config.ts` now
sets that bound on Windows, without changing product timeouts. No real OBS,
Godot, or FFmpeg capture acceptance was rerun for this packaging change. The
historical real-tool evidence and Linux OBS limitation remain as recorded above.

GitHub [CI on revision 50b5eb1](https://github.com/uppercut-labs/cappy/actions/runs/36431049845)
passed on all three hosted runners. [Release preparation](https://github.com/uppercut-labs/cappy/actions/runs/36431184220)
retained the tested artifact and skipped publication. The first hosted Windows
package check exposed GNU tar's drive-letter parsing under Git Bash; using the
archive basename with its directory as the working directory fixed the check.

## Frame-exact capture (2026-10-03, CAP-036 to CAP-041)

Windows 11 Pro (10.0.26200), x64, Node.js 25.0.0, npm 12.1.0, FFmpeg 6.0 (gyan.dev essentials), Godot 4.7.2.stable.official (Forward+ on Vulkan, NVIDIA GPU). No OBS was used or needed.

Godot Movie Maker frame numbering was measured with a probe project that painted each frame with `Engine.get_process_frames()` and `Engine.get_frames_drawn()` (read in `_process`) and the process-frame count seen in `_physics_process`, at 30 and 60 fps, launched through Node with a hidden, off-screen window. Every `frameN.png` decoded to N in all three channels: Movie Maker writes the frame drawn in main-loop iteration N as file N, which is what the addon reports. `OS.get_cmdline_args()` does not include engine flags such as `--fixed-fps`. At 30 fps Movie Maker wrote 48 kHz audio, 1600 samples per frame.

End to end, through the built CLI (`node packages/cli/bin/cappy.js`) with the assembled demo, `game.args` `["--path", "<demo>", "--position", "-10000,-10000"]`, and a preset with `recorder: { kind: "movie", fps: 30, lossless: true, launchArgs: ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"] }` plus still, clip, and mp4 derivatives:

| Run                             | Tree                  | Game frames | Master frames         | SHA-256 of the 69 frame hashes                                     | Master SHA-256                                                     |
| ------------------------------- | --------------------- | ----------- | --------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `run orb_launch -pa power=4` #1 | before the 0.2.0 bump | 4-72        | 69 (2300 ms, 960x540) | `fd2284f6c8fda39cb3ed4edcaec2149c5becc9c0b641f00cddba8e54500649d7` | `3e5b8383e1878c20…`                                                |
| #2                              | before the 0.2.0 bump | 5-73        | 69                    | same                                                               | same                                                               |
| #1                              | 0.2.0                 | 5-73        | 69                    | same                                                               | `12a6862908fdfd6781a4571668ee7f1313931e8972c761105e9e08186449e291` |
| #2                              | 0.2.0                 | 5-73        | 69                    | same                                                               | same                                                               |

In every run the first frame's pixel hash is `c32504b95bc5d54fc19793022f8a0b6150a13bb36e0457c15d001f8476323ac2` and the last frame's is `aee9c3737f2fec76aa4357063b118db82f6c535d2177120bce6e9bdb2fc7a9f8`. The master read back as h264 High, yuv420p, tv range, bt709 primaries, transfer, and matrix, 30/1, 69 frames, with 48 kHz AAC. The timeline: `LAUNCH` at 0 ms (frame 0), `BOUNCE` at 1166.67 ms (frame 35), 1800 (54), 2133.33 (64), and 2300 (69), and `SETTLED` at 2300 (69), with no clock warnings. The lossless sequence decoded to the same hashes, and the scratch frames were gone afterwards.

A batch (`cappy batch jobs.json --out summary.json`) with a movie scenario job (`orb_launch` at power 2 and gravity 0.5: 99 frames) and a movie replay job (a 1.5 s recorded session: 45 frames) succeeded.

Suites on this host: typecheck and lint passed; `npm test` passed (329 tests, 27 skipped); `npm run model:check` passed; `npm run package:check` passed for `@uppercut-labs/cappy@0.2.0` (local and global installs, scenario discovery, record and replay without capture, cancellation) once the check accepted npm 12's `npm pack --json` output. Node.js 25 is newer than the documented Node.js 24 requirement, and npm 12 warns about it. `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npx vitest run --maxWorkers=2` passed (352 tests, 4 skipped: the OBS smoke tests), including headless Godot and Godot Movie Maker. At the default Windows concurrency of four workers, three existing real-FFmpeg processing tests and one record test timed out once while Godot ran beside them; they pass on their own and with two workers.

## Frame-exact capture on the 1.0.3 line (2026-12-17)

The frame-exact branch above was cut before 1.0.1. It was merged onto the published 1.0.3 source and checked again on Linux, the first host other than Windows to run the movie recorder.

Ubuntu 24.04.5 LTS in a container (Linux 6.18, x64), Node.js 24.24.0, npm 11.21.3, FFmpeg 6.1.1, Godot 4.7.2.stable.official. No OBS. The container has no GPU, so Godot ran on a virtual display (`xvfb-run -a -s "-screen 0 1280x720x24"`), found no Vulkan surface, and fell back to its OpenGL 3 renderer on Mesa's software rasterizer.

- `npm run typecheck`, `npm run lint`, `npm run model:check`, and `npm run site:check` passed. `npm test` passed (349 tests, 25 skipped).
- `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 xvfb-run ... npx vitest run` passed (372 tests, 2 skipped: the two real-OBS smoke tests). That run includes the real-FFmpeg movie master and the "Godot Movie Maker" test, which renders `orb_launch` twice through the real CLI and compares frame hashes.
- `npm run build:distribution` and `npm run package:check` passed for `@uppercut-labs/cappy@1.0.3` (local and global installs, scenario discovery, record and replay without capture, cancellation).
- End to end through the built CLI with the assembled demo, `game.args` `["--path", "<demo>", "--position", "-10000,-10000"]`, and a preset with `recorder: { kind: "movie", fps: 30, lossless: true, launchArgs: ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"] }` plus a still at `SETTLED`: two runs of `run orb_launch -pa power=4` each kept game frames 4 to 73 as 69 master frames (2300 ms, 960x540) with identical per-frame hashes (first `3257235324b2d9ae7e5c52d9793571cc12e781928fbe284fbb54c7cbbbf68a66`, last `a202380e4a6ced2206b0dab732dc37773368c156264524d4b9435829e579f1d9`) and byte-identical masters (`a7c7c5df748f019a7e93e1eeb35f35cbbbf715d553b2b39b8c3bd437eb1ab98d`). The master read back as h264 High, yuv420p, tv range, bt709, 30/1, 69 frames. The timeline put `LAUNCH` on frame 0 and `SETTLED` on frame 69 with `sync.reference: "movie_frames"`.

The pixel hashes differ from the Windows record above, as expected from a different renderer: frames are identical from run to run on one host and renderer, not across them.

### Node adapters (CAP-042 and CAP-043)

Same host. The Node example adapter in `adapters/node/example/` ran through the built CLI against `@uppercut-labs/cappy-adapter` 1.0.0 from npm, with no OBS and no display.

- `npm test` passed (360 tests, 26 skipped), and the real-tool run above passed with the example included (384 tests, 2 skipped: the two real-OBS smoke tests). `npm run package:check` passed with the Node adapter reference in the tarball (16 files).
- `run ball_drop` twice with the movie recorder at 30 fps: 37 master frames each from source frames 2 to 39 (the two lead-in frames trimmed), 160x90, identical frame hashes, byte-identical masters, events `DROP`, `BOUNCE`, `BOUNCE`, `SETTLED` on frames 0, 8, 16, and 21, and no warnings.
- `record --duration 2.2`, then `replay --no-capture`: the same seven events at the same times. The movie replay of that session kept 67 frames with every event on its frame.
- No Node adapter was captured in real time through OBS here.

## 1.1.0 release candidate (2026-12-22)

The npm tarball packed from this tree has SHA-256 `645ca7dfe7e89592c6c36c34cba58de1739089686561837052581de1064d175c`.

**Apple silicon macOS** (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2.stable.official): `npm ci`, typecheck, lint, `npm run model:check` and `npm run site:check` passed. `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npm test` passed (398 tests, 3 skipped: two real-OBS smoke tests and the Linux release export). `npm run build:distribution` and the package check on the tarball passed. This is the first run of the movie recorder on macOS.

The same suite with `@uppercut-labs/cappy-adapter` 1.1.2 in place of 1.1.0 found one failure, in a Godot test that doesn't use that package. The test kept Godot's user folder apart only through the XDG variables, which macOS and Windows ignore, so it left a replay file in the real folder and failed on every later run. It now sets `HOME`, `APPDATA` and `LOCALAPPDATA` too. It passes repeatedly on macOS and Windows and leaves the real folder alone.

**Windows 11 x64** (Node.js 24.22.2, FFmpeg 8.1.2, Godot 4.7.2 on Vulkan, a separate portable OBS Studio 33.0.3 with WebSocket 5.7.6): the tarball was installed into an empty project, `cappy addon install` put its Godot addon in the demo, and `cappy doctor` passed every check.

| Capture of `run orb_launch --param power=4`            | Result                                                                                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OBS, window capture of the demo at 1280x720 and 60 fps | `succeeded`: 140 frames. The picture was checked by eye from launch to settle. Master SHA-256 `9d60fe57a10812f2a2cc471994096c98a3232b37e48dfc9decf70ede656622f8`                                  |
| Movie recorder at 60 fps, twice                        | `succeeded` both times: 138 frames from source frames 5 to 143, identical frame hashes, byte-identical masters. Master SHA-256 `3a82c3a20ac8c71490238a723cb2b5b98201e07e2861a101d93a051b2892c1cd` |

A capture made while the OBS scene had no game source recorded a black picture and still reported `succeeded`. Cappy checks that the master is a valid video, not that it shows the game.

## 1.2.0 release candidate (2026-12-22)

The npm tarball packed from this tree has SHA-256 `32de151e546688c5cea2c1a35e5ec103336bbb6179ae2e4cb7da46cc03046df2`.

**Apple silicon macOS** (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2.stable.official): typecheck, lint, `npm run model:check`, `npm run site:check` and the package check passed. `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npm test` passed (533 tests, 4 skipped).

**Windows 11 x64** (Node.js 24.22.2, FFmpeg 8.1.2, Godot 4.7.2 on Vulkan, OBS Studio 33.0.3 with WebSocket 5.7.6), from the tarball in an empty project, while a person was working on the same computer:

| Check                                                                                                 | Result                                                                                                                |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `cappy obs install`                                                                                   | Downloads, verifies and unpacks OBS, starts it once and closes it. A second run changes nothing                       |
| Managed capture through the portable OBS, twice, with a game window that opens after recording starts | `succeeded`. The picture appears within 1.3 seconds of the window, fills the frame, and carries only the game's sound |
| The same capture in an OBS the user already had open, twice                                           | `succeeded`, and the scene that was live is live again afterwards                                                     |
| The other OBS during the portable captures                                                            | Its scenes, inputs and mutes are unchanged                                                                            |
| A window that stays black                                                                             | Fails with `OBS_PICTURE_BLACK` and keeps the master                                                                   |
| A window that never opens                                                                             | Fails with `OBS_WINDOW_NOT_FOUND` and keeps the master                                                                |
| An OBS scene with no source                                                                           | Fails with `VIDEO_BLACK`. 1.1.0 reported success                                                                      |
| A silent recording with `check` set                                                                   | Fails with `VIDEO_SILENT`                                                                                             |
| Movie recorder, twice                                                                                 | `succeeded`, byte-identical masters                                                                                   |
| Keyboard focus, sampled about seven times a second for 228 seconds                                    | Never taken by OBS or the game, and no OBS left running                                                               |

Found and fixed on real OBS, which the fake OBS had not shown:

- With no saved panel layout, OBS activates its window at the start even when it is hidden in the tray, and takes the keyboard from the user. Cappy now gives its portable OBS an empty saved layout.
- Windows Firewall asks about a new OBS the first time it listens. `cappy obs install` now starts it once, so the question comes then and not during a capture.
- A change sent while OBS is still loading its scenes can lock OBS up for good. Cappy only reads until the scenes are there, waits, and replaces its own OBS once if it still locks up.

## 1.3.0 release candidate: the window recorder (2026-12-22)

The npm tarball packed from this tree has SHA-256 `7a8d5e73fb9f6b743182c2349558c1dbf63d589cf92d336db34504346f235fae`.

**Apple silicon macOS** (macOS 27.2.1, Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2.stable.official, Swift 6.4.2): typecheck, lint, `npm run model:check`, `npm run site:check` and the package check passed. `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 CAPPY_WINDOW_SMOKE=1 npm test` passed (573 tests, 6 skipped).

The package check refused a tarball without the recorder, one with changed Swift sources, and one whose recorder was not executable.

The tarball was installed into an empty folder and its `cappy` made these captures. The contact sheets were checked by eye.

| Capture                                                                           | Result                                                                                                                                                                                    |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PPSSPP 1.19.3 running the PSP SDK's cube sample with a tone added, twice in a row | `succeeded` both times: 1920x1144 at 60 fps, 364 and 365 frames, sound for the whole length, all three video checks passed. The cube turns in every picture, under the window's title bar |
| The Godot demo, `run orb_launch --param power=4`, twice in a row                  | `succeeded` both times: 960x604, 143 and 142 frames, the orb from launch to rest. The demo has no sound, so the preset turns that check off                                               |
| Two projects at the same time, six rounds                                         | All 12 captures `succeeded`. They recorded side by side for about two seconds in each round                                                                                               |
| A title and an application that do not exist                                      | `WINDOW_NOT_FOUND`, exit 1, with the titles or applications that were on screen                                                                                                           |
| PPSSPP quits in the middle                                                        | `WINDOW_NOT_FOUND`, exit 1. The manifest is `failed` and keeps a playable master of 208 frames                                                                                            |
| Ctrl+C in a terminal during the recording                                         | Exit 130. The manifest is `cancelled` and keeps a playable master of 251 frames                                                                                                           |
| Cappy ended with SIGKILL during the recording                                     | The recorder stopped by itself within two seconds and left a playable file in the capture's `.window/` folder                                                                             |

In a session with the Screen Recording permission, `cappy doctor`, the installed recorder and a copy of it in a capture folder all reported it, and a capture succeeded. In a session without it, two copies of the recorder at different paths both reported that it is missing, and the one asked to record refused.

The recorder kept another application's sound out: with that application sounding at a peak of -40 dBFS, the recording of a silent one stayed at digital silence. The same test records an application without a Dock icon, which ScreenCaptureKit gives no name for.

A test application turns its window white and starts a tone when its adapter reports an event. In six measured captures the first white frame was 24 to 43 ms after the event on the timeline, and the tone 0 to 21 ms after it. That includes the time the application and macOS take to show and sound the change.

## 1.3.1 release candidate (2026-12-22)

The npm tarball packed from this tree has SHA-256 `c11c629c6647ca783e64ff8636f4ab00eda6796a4460be51c1916882de2f8064`.

| Host                                                           | Suite                                                                                | Result                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------- |
| Apple silicon macOS (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npm test`                                    | 589 passed, 12 skipped |
| The same                                                       | the tests that record a real application window                                      | 6 passed               |
| Linux x64 (Ubuntu 24.04)                                       | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 xvfb-run -a npm test`, and the package check | 586 passed, 15 skipped |

On Windows 11 x64 with OBS Studio 33.0.3, the tarball's `cappy` made these captures while someone worked at the computer. No capture window took the focus.

| Capture                                                                               | Result                                                                                 |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The Godot demo through OBS                                                            | `succeeded`                                                                            |
| The Godot demo with the movie recorder, twice                                         | `succeeded`, byte-identical, and the same bytes as from 1.3.0                          |
| An empty OBS scene, and a silent take whose preset wants sound                        | refused with `VIDEO_BLACK` and `VIDEO_SILENT`                                          |
| A window that opens three seconds into the recording, through the portable OBS, twice | `succeeded`; the picture follows the window within a second                            |
| A window that stays black, and one that never opens                                   | refused with `OBS_PICTURE_BLACK` and `OBS_WINDOW_NOT_FOUND`, each with its master kept |
| A managed scene in the user's own OBS                                                 | `succeeded`, and that OBS was left as it was                                           |

## 2.0.0 release candidate (2026-12-22)

The npm tarball packed from this tree has SHA-256 `b5a8b13aa0eb1ff838e4ac63fcb3d792348faf4916e65366df5cbf881022278a`.

| Host                                                           | Suite                                                                                | Result                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------- |
| Apple silicon macOS (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npm test`                                    | 755 passed, 12 skipped |
| Linux x64 (Ubuntu 24.04)                                       | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 xvfb-run -a npm test`, and the package check | 752 passed, 15 skipped |

Both suites replay, compare, clean and list workspaces that the 1.0.3, 1.1.0 and 1.3.1 packages recorded.

On Windows 11 x64 with OBS Studio 33.0.3, the tarball's `cappy` made these captures. No capture window took the focus.

| Capture                                                                               | Result                                                                                                      |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The Godot demo through OBS, and with the movie recorder twice                         | `succeeded`; the movies are byte-identical                                                                  |
| A silent take whose preset has no `check`                                             | refused with `VIDEO_SILENT`                                                                                 |
| An empty OBS scene, and a silent take whose preset wants sound                        | refused with `VIDEO_BLACK` and `VIDEO_SILENT`                                                               |
| A session recorded by 1.3.1, replayed through OBS                                     | `succeeded`; the session file is unchanged, still version 1                                                 |
| Ctrl+C during `record`                                                                | exit 130, `OPERATION_CANCELLED`, and the session's state is `cancelled`                                     |
| Ctrl+C while the portable OBS starts, and while the game launches                     | exit 130, `OPERATION_CANCELLED`, and no OBS or game left running                                            |
| Ctrl+C during a capture through the portable OBS                                      | exit 130, `OPERATION_CANCELLED`; the recording is the capture's master, and nothing stays in the OBS folder |
| A window that opens three seconds into the recording, through the portable OBS, twice | `succeeded`                                                                                                 |
| A window that stays black, and one that never opens                                   | refused with `OBS_PICTURE_BLACK` and `OBS_WINDOW_NOT_FOUND`, each with its master kept                      |
| A managed scene in the user's own OBS                                                 | `succeeded`, and that OBS was left as it was                                                                |

1.2.0 fails the Ctrl+C captures with the portable OBS: before the game connects it ends without printing a result, and it leaves a cancelled recording in the OBS folder instead of the capture.

On Apple silicon macOS, the tarball recorded the windows of PPSSPP and PCSX2, and replayed a session that 1.x had recorded through the window recorder. Its file stayed version 1.

## 2.0.1 release candidate (2026-12-22)

The npm tarball packed from this tree has SHA-256 `9d9a4607b7dd1798553ab6aa0656dcd9ca11a388cb24236c7cc3fe78ef8358bc`, on macOS and on Linux.

| Host | Suite | Result |
| --- | --- | --- |
| Apple silicon macOS (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npm test`, and the package check | 756 passed, 12 skipped |
| Linux x64 (Ubuntu 24.04) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 xvfb-run -a npm test`, and the package check | 753 passed, 15 skipped |

A game whose borderless window sits off-screen, on Apple silicon macOS with a display: Godot drew 6 of the shot's 90 frames, and 2.0.0 reported a success. With the tarball's addon, 4 of 4 captures fail with `MOVIE_FRAMES_NOT_DRAWN`. With the window's edge kept on the screen, 4 of 4 succeed, and the picture changes in 88 of 89 steps.

The movie recorder's new check has not run on Windows. Frame numbering measured there, above, shows that Godot's count of drawn frames keeps up with its count of frames.

## 2.0.2 release candidate (2026-12-23)

The npm tarball packed from this tree has SHA-256 `9999ec270c93717c5d2d765467821250b54aaa7f950181b8322507ffb2aad0c4`, on macOS and on Linux.

| Host | Suite | Result |
| --- | --- | --- |
| Apple silicon macOS (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npm test`, and the package check | 765 passed, 12 skipped |
| Linux x64 (Debian 12, Node.js 24.24.0, FFmpeg 5.1.9, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 xvfb-run -a npm test`, and the package check | 762 passed, 15 skipped |

On Windows 11 x64, the tarball's `cappy` made these captures:

| Capture | Result |
| --- | --- |
| A Melee clip whose character is small on flat green in every frame, through the movie recorder. 2.0.0 fails it with `MOVIE_FRAMES_BLANK` | `succeeded`, 10 frames at 3840x2160, no blank warning, sound passed |
| Ctrl+Break during a recording in the portable OBS | exit 130, `OPERATION_CANCELLED`, 7.4 seconds of video kept as the `master`, no game and no OBS left |
| Ctrl+Break while the portable OBS starts, and while the game launches | exit 130, no game and no OBS left |
| The Godot demo through OBS, and twice through Movie Maker | `succeeded`; the two movies are byte-identical |
| An empty OBS scene, and a silent recording | refused with `VIDEO_BLACK` and `VIDEO_SILENT` |

Closing a real terminal window on Windows has not been tried.

## 2.0.3 release candidate (2026-12-23)

The npm tarball packed from this tree has SHA-256 `09264415c76ed179b3396ffddb10e8db09ef861ff1b3bf087898c8b9ce743410`, on macOS and on Linux.

| Host | Suite | Result |
| --- | --- | --- |
| Apple silicon macOS (Node.js 24.22.3, FFmpeg 9.1, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 npx vitest run`, as two shards, and the package check | 790 passed, 14 skipped |
| Linux x64 (Debian 13, Node.js 24.22.3, FFmpeg 7.1.5, Godot 4.7.2) | `CAPPY_REAL_TOOLS=1 CAPPY_GODOT_MOVIE=1 xvfb-run -a npx vitest run`, and the package check | 787 passed, 17 skipped |
| Windows 11 x64 (Node.js 24.22.2, FFmpeg 8.1.2) | `CAPPY_REAL_TOOLS=1 npx vitest run` | 720 passed, 82 skipped |

The finished-video check's tests also pass with FFmpeg 5.1.1 and 6.0.1 on Linux x64.

On Windows 11 x64, the tarball's `cappy` made these captures. OBS is Cappy's portable OBS 33.0.3 unless the row says otherwise.

| Capture | Result |
| --- | --- |
| The Melee clip of 2.0.2, through the movie recorder | `succeeded`, 10 frames at 3840x2160 with the same pixels as 2.0.2 |
| Lossless recordings (`RecQuality=Lossless`), five finished and five cancelled with Ctrl+C in a row | 10 of 10 kept. 2.0.2 kept 9 of 10, and failed a finished one with `MASTER_INVALID` |
| A window that is open before the recording and black for 6 seconds | The scenario started 0.19 seconds after the picture came, and none of it is black. 2.0.2 lost 3.07 seconds and reported a success |
| The same window, black for good | `OBS_PICTURE_BLACK` after 5 seconds; the adapter was never told to start. 2.0.2 reported a success |
| A window that opens three seconds into the recording, twice, and once in a separate OBS | `succeeded`, with a warning that the first 3.93 and 4.6 seconds of the scenario are black |
| Ctrl+C, Ctrl+Break, and closing the console window, each while OBS starts, while the game launches, and during the recording | exit 130 and `OPERATION_CANCELLED` nine times, the three recordings kept, no game and no OBS left |
| Closing the console window: how long Cappy took | 0.5 to 1.9 seconds of the 5 that Windows allows |
| A game that never quits, whose launcher (PowerShell or `cmd`) ended first, three ways | Gone each time. 2.0.2 left it running each time, and one of the three never returned |

## Remaining limitations

- The window recorder leaves its scratch folder, `captures/<capture-id>/.window/`, behind when Cappy itself is killed. `cappy clean` does not remove it, because its files were never registered. A kill before the first picture leaves no video there.
- The window recorder has run on one kind of machine and one macOS release. macOS 14 to 26 and a second display are untested.

- The movie recorder is verified with Godot 4.7.2 on Windows (Vulkan), on Apple silicon macOS, and on Linux (OpenGL 3 on a software rasterizer, under a virtual display). Movie Maker needs a renderer, so `--headless` cannot use it; a host without a display needs a virtual one.

- `record --capture` saves its master into a session, not a capture, so the finished-video check does not see it.
- `recorder.window`, managed scenes and the portable OBS need Windows.
- Real OBS capture on Linux is unverified (see above).
- The visual-regression check with real OBS was verified on macOS only. Windows ran the same flow against a color-source scene.
- The acceptance OBS scenes are color test sources on both hosts, so the comparisons prove the pipeline, not visual differences in the game. Visual scoring against real changes is covered by the real-FFmpeg tests: a changed region lowers SSIM, and the worst frame falls inside it.
- On Windows, `compare` cannot use an FFmpeg wrapper script (`.cmd`) when the managed root is on a network share (UNC path), because `cmd.exe` refuses a UNC working directory. Point `tools.ffmpeg` at `ffmpeg.exe` in that case. This is untested on a share.
- The Windows Ctrl+C check is a script, not part of `npm test`: it must run in an interactive console, because processes started over SSH inherit an "ignore Ctrl+C" attribute that Node does not clear.
