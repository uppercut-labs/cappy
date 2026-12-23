# Cappy Architecture Decision Record

## ADR-001 - Replay is a first-class V1 subsystem

**Status:** Accepted

**Decision:** Cappy V1 includes replay recording and replay execution as a core capability alongside capture automation.

**Rationale:** Replaying a previously observed development moment is central to re-capturing it after camera, UI, rendering, or content changes.

**Consequences:** The core protocol and manifest model represent replay capability explicitly.

## ADR-002 - Support authored scenarios and freeform sessions

**Status:** Accepted

**Decision:** V1 supports both named, parameterized authored scenarios and spontaneous developer sessions that can be recorded for later replay.

**Rationale:** Authored scenarios provide the strongest deterministic capture path, while freeform recording preserves naturally discovered moments.

**Consequences:** Session/replay storage identifies its origin and capabilities. Tests cover both pathways.

## ADR-003 - Windows and macOS are V1 host platforms

**Status:** Accepted

**Decision:** Cappy's controller/capture host supports Windows and macOS from the first release. Linux acceptance is deferred. (Amended by ADR-021: Linux is supported post-V1, with OBS capture unverified.)

**Rationale:** Intended projects already span Windows and macOS.

**Consequences:** Process, path, subprocess, and tool-discovery abstractions must work on both hosts.

## ADR-004 - OBS records; FFmpeg post-processes

**Status:** Accepted. Amended by ADR-029: OBS stays the default, real-time recorder, and a preset may choose the offline movie recorder instead.

**Decision:** OBS controlled through OBS WebSocket is Cappy's primary V1 recording backend. FFmpeg/ffprobe handle post-processing, inspection, derivatives, and related media operations.

**Rationale:** Cappy's differentiated value is game orchestration, replay, synchronization, repeatability, metadata, and artifact management rather than rebuilding a recorder.

**Consequences:** V1 validates OBS and FFmpeg dependencies and verifies their observable outputs.

## ADR-005 - Graphviz DOT is the living-model source

**Status:** Accepted

**Decision:** Maintain Cappy's living system model as Graphviz DOT.

**Rationale:** DOT is deterministic, diffable, agent-friendly, and appropriate for Cappy's system/process boundaries.

**Consequences:** `docs/system-model.dot` is canonical; rendered previews are derived.

## ADR-006 - TypeScript and Node.js implement the V1 controller

**Status:** Accepted

**Decision:** Use TypeScript and Node.js for Cappy's core packages, CLI, protocol tooling, orchestration, and automated tests.

**Rationale:** The system is dominated by cross-platform process orchestration, JSON/schema work, WebSockets, filesystem operations, and CLI automation, all of which fit the existing TypeScript toolchain well.

**Consequences:** Engine adapters may use their native language while conforming to the protocol. Core packages use strict TypeScript.

## ADR-007 - V1 is CLI-first with machine-readable output

**Status:** Accepted

**Decision:** The primary operator surface is a CLI with concise human output and an explicit structured JSON mode for agents, scripts, and CI.

**Rationale:** Automation and composability matter more than a GUI in the first release.

**Consequences:** Commands and errors require stable exit behavior and structured result schemas. A desktop GUI is deferred.

## ADR-008 - Game adapters own replay semantics

**Status:** Accepted

**Decision:** Cappy defines replay lifecycle, capability negotiation, metadata, storage envelope, and commands, while each game adapter owns the actual replay representation and fidelity guarantees.

**Rationale:** A universal replay encoding would incorrectly assume common simulation semantics across engines and games.

**Consequences:** Replay payloads are opaque to core Cappy. Features such as seeking or alternate cameras are capability-gated.

## ADR-009 - Generated artifacts default to a managed per-project workspace

**Status:** Accepted

**Decision:** Cappy defaults generated state to an ignored `.cappy/` workspace, supports a configurable external artifact root, and deletes only artifacts it created and tracks as managed.

**Rationale:** This keeps project use simple while protecting user-owned and externally owned files.

**Consequences:** Source-controlled configuration lives outside `.cappy/`. Cleanup requires ownership metadata and never deletes imported/external files.

## ADR-010 - V1 game transport is localhost WebSocket with versioned JSON

**Status:** Accepted

**Decision:** Use a local WebSocket connection with versioned JSON protocol messages between Cappy and game adapters.

**Rationale:** Bidirectional event flow is required; WebSockets are available across Godot and common future engine/runtime targets and avoid coupling protocol semantics to Node IPC.

**Consequences:** Protocol schemas are versioned and validated on both sides. Authentication is limited to local-session isolation in V1; the listener must bind only to loopback by default.

## ADR-011 - OBS configuration remains OBS-owned

**Status:** Accepted

**Decision:** Cappy references and validates expected OBS configuration but does not author or mutate OBS scenes/profiles as part of normal V1 operation.

**Rationale:** OBS already owns capture composition. Automatically rewriting its project state would expand scope and introduce destructive configuration risk.

**Consequences:** Preflight fails clearly when configured OBS expectations are unavailable. Cappy controls recording state, not scene construction.

**Amended:** ADR-035 lets a preset opt in to Cappy pointing one source at the game's window or making a scene of its own. Without that opt-in, this decision stands.

## ADR-012 - Cleanup is an explicit command that deletes immediately

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** `cappy clean` deletes the managed items it selects when it runs. `--dry-run` previews the same selection without changing anything. Items are selected by ID (capture, session, comparison) or by the explicit bulk selectors `--failed`, `--older-than`, `--logs`, and `--all`; raw paths are not accepted. Cleaning a scenario capture also removes the scenario session it created. Cleaning a capture never removes a replayed session.

**Rationale:** The owner chose conventional CLI behavior over a confirm-by-default flow. Destructive safety already lives in the workspace primitive: only registered, unmodified, managed files inside the root can be deleted, whatever the command asks. Explicit selectors satisfy the rule that bulk cleanup needs an explicit command or flag. Selecting by item ID matches how people and manifests refer to captures and sessions.

**Consequences:** Agents and scripts should run `--dry-run` first when a selection is broad. Anything a live command owns is protected by the run locks. Refusals make the command exit 1 while still removing what it safely can.

## ADR-013 - Take numbers are never reissued

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** Removing a successful capture retires its take number for its source. Retired takes are recorded in the workspace registry (schema version 2), and take allocation treats them as used.

**Rationale:** Takes are cited outside Cappy, in bug reports, devlogs, and review notes. If take 3 could later mean a different capture, those citations would silently change meaning. SPEC section 16 already promised monotonic takes. The registry is the one file that already records what cleanup did, so the ledger lives there.

**Consequences:** Take numbering can have gaps. A version 1 registry is upgraded on its next write, and older Cappy builds refuse a version 2 registry instead of reissuing takes.

## ADR-014 - Derivative times may be anchored to timeline events

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** Clip start and end times, and still and thumbnail times, may be event anchors. An anchor names an event type, an occurrence (n-th or last), optional payload equality conditions (`where`, with dot-separated paths), and an offset in seconds. Anchors resolve against the capture's master-clock timeline during processing. Each preset derivative produces at most one output.

**Rationale:** Cappy's value is capturing semantic moments, and the synchronized timeline already exists by processing time. Payload conditions make an anchor precise without Cappy interpreting game semantics. Keeping one output per role keeps manifest roles one-to-one with preset derivatives.

**Consequences:** An unresolved anchor follows the existing required/optional derivative semantics. Resolved windows and event IDs are recorded in the manifest. Producing one clip per match was deferred, then promoted as ADR-017.

## ADR-015 - Comparison works on existing captures of the same source

**Status:** Accepted (2026-09-25, post-V1). Narrows the V1 non-goal on cross-build comparison.

**Decision:** `cappy compare <a> <b>` compares two successful captures of the same source, aligned at their operation start events. It produces a triptych video (A, B, and the difference), per-frame SSIM/PSNR, worst-frame stills, and a timeline diff under a new managed `comparisons/` area, with its own manifest. `--min-ssim` gates on mean SSIM, recording `regressed` and exiting 1. The timeline diff is informational.

**Rationale:** How a build is switched is project-specific, and replay capture already produces the inputs. Comparing existing captures reuses FFmpeg, which is already a dependency, and needs no change to orchestration. Mean SSIM is robust to the one-frame capture jitter that a per-frame minimum would flag as a regression.

**Consequences:** Cappy does not launch two builds itself; that orchestration stays in `Ideas.md`, as do per-frame and timeline gates. A comparison references its captures but never owns them, so cleaning a comparison keeps them.

## ADR-016 - CLI shorthands are whole-token initials

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** Every long flag has a single-dash shorthand. A multi-word flag uses its initials (`--dry-run` is `-dr`). A one-word flag uses its first letter, and on a collision the less-used flag takes two letters. Shorthands are whole tokens, so POSIX grouping is not supported. `-C` is kept for `--project`.

**Rationale:** The owner prefers memorable initials-style shorthands (`--full-command` as `-fc`) across the whole CLI. Node's `parseArgs` supports only single-letter shorts, so an alias layer that translates whole tokens keeps parsing strict and predictable.

**Consequences:** One alias table, checked by tests for collisions and for following the rule, is translated before argument parsing. Every new flag must fit the rule.

## ADR-017 - One output per matching event, on request

**Status:** Accepted (2026-09-25, post-V1). Amends the "one output per role" part of ADR-014.

**Decision:** `occurrence: "every"` on a clip's `start`, or on a still's or thumbnail's `at`, produces one output per matching event, named `<role>-1`, `<role>-2`, and so on in timeline order, capped at 100. Each clip's `end` pairs with the first qualifying event after its own start. Config validation rejects role names that would collide with generated names.

**Rationale:** Montages and per-event evidence (every coin, every hit) are common, and writing one derivative per occurrence by hand does not scale when the count varies. Numbering outputs keeps each one a separate, hashed artifact, and the cap bounds the work.

**Consequences:** Manifest roles are no longer one-to-one with preset derivatives when `"every"` is used, but each generated role is predictable. Required/optional semantics apply per output.

## ADR-018 - Comparisons can gate on frames and on the timeline

**Status:** Accepted (2026-09-25, post-V1). Extends ADR-015.

**Decision:** Besides `--min-ssim` (mean), `cappy compare` accepts `--min-frame-ssim`, `--max-drift-ms`, and `--require-same-events`. Failing any gate records `regressed` and exits 1, and the manifest (`comparisonVersion: 2`) lists the `gates` given and the `failedGates`.

**Rationale:** The mean hides a glitch that lasts a few frames, and pixels miss logic regressions such as an event that no longer fires. Explicit, opt-in gates let CI choose its strictness. The defaults stay informational, which keeps the one-frame capture jitter from producing false failures.

**Consequences:** Comparison manifests move to version 2, replacing `threshold` with `gates`. Timeline gates look only at adapter events.

## ADR-019 - Named builds in configuration

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** `builds` in `cappy.config.json` names game overrides (`command`, `args`, `cwd`, each replacing the base `game` field). `run`, `replay`, `record`, and `scenarios` take `--build <name>`. `cappy compare-builds` captures one session or scenario with two builds and compares them, as the sequence of the standalone commands. `base` names the base game. Manifests record `build.name`.

**Rationale:** Comparing builds is the main use of `compare`, and one configuration that names each build is simpler than juggling config files. It keeps build switching declarative and source-controlled. Composing the existing commands, rather than a new pipeline, keeps every artifact ordinary and every safety rule in force.

**Consequences:** Cappy still never builds games. A build is just another launch command. `compare-builds` stops at the first failed step.

## ADR-020 - Timelines are exported, not consumed

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** `cappy timeline export` writes a capture's or session's timeline as JSON (with published JSON Schemas generated from the runtime schemas), CSV, or WebVTT, to standard output or to a new, unmanaged file.

**Rationale:** Other tools, such as review or commentary tools, can read Cappy timelines without Cappy depending on them, which is what `Ideas.md` asked for: an exportable envelope with no coupling. WebVTT makes events visible over the video in any player. Generating the schemas from the runtime schemas keeps them honest.

**Consequences:** The exported JSON is versioned (`timelineExportVersion`). Export files belong to the user, and Cappy never overwrites or deletes them.

## ADR-021 - Linux is a supported host, with OBS unverified

**Status:** Accepted (2026-09-25, post-V1). Amends ADR-003.

**Decision:** Linux is a supported Cappy host. Acceptance runs in a Debian bookworm (arm64) container on the owner's Mac (OrbStack), with Node.js 24, FFmpeg, and headless Godot 4.7.2, through `scripts/acceptance/linux-container.sh`. Real OBS capture on Linux is recorded as unverified.

**Rationale:** The shared core already avoids platform-specific semantics and uses POSIX process groups. A container gives repeatable evidence without a separate Linux machine. Linux hosts are also where CI and headless capture run.

**Consequences:** Linux results are recorded separately in `docs/acceptance.md` and never inferred from macOS. Verifying real OBS on Linux (for example with a virtual display) stays in `Ideas.md`.

## ADR-022 - Presentation for replays; event times are presented time

**Status:** Accepted (2026-09-25, post-V1)

**Decision:** Replay captures carry presentation parameters, as scenarios already did. Cappy defines two keys: `timeScale` (0.1 to 4), which needs the new `time_scale` capability, and `camera`, which needs `alternate_cameras`. Cappy adds those capabilities to the preset's requirements. Adapter event times are presented time, meaning what is on screen. Simulation time may be added to the payload. The Godot adapter and demo implement slow motion and a close camera.

**Rationale:** Re-capturing a moment at another speed or from another camera is the first step toward cinematic replay. Presented time keeps anchors, clips, and comparisons aligned with the master at any speed. The alternative, simulation time plus a declared scale, would push conversion into every consumer.

**Consequences:** The protocol gains an optional `presentation` on replay requests, an additive change within protocol version 1. Comparisons warn when presentations differ. Camera rails, free camera, shot lists, and multi-angle passes remain in `Ideas.md`.

## ADR-023 - Prepare Uppercut Labs ownership and npm distribution

**Status:** Accepted (2026-09-28).

**Decision:** Maintain and publish the project as `uppercut-labs/cappy`, crediting Devin Thomas as author and maintainer. Use the MIT license. Prepare one public npm package, `@uppercut-labs/cappy`, exposing the existing `cappy` CLI, and keep implementation and fixture workspaces private under their `@uppercut-labs/cappy-internal-*` and `@uppercut-labs/cappy-fixture-*` names. The npm package is not published as part of this work. The Godot addon remains available from versioned GitHub source; until a release tag exists, documentation must describe the current checkout accurately rather than imply a released addon.

**Approved scope:** Transfer the existing GitHub repository and prepare its public contents and npm package for review. Do not publish to npm and do not add or change product features. Preserve existing acceptance limits: macOS and Windows acceptance remains historical evidence, and real OBS capture on Linux remains unverified.

**Rationale:** A single executable package gives consumers a stable scoped install while keeping the implementation modular for contributors. Repository transfer preserves history and authorship; separating release preparation from publication leaves the package ready for a deliberate release decision.

**Consequences:** Consumer instructions use `npm install --global @uppercut-labs/cappy` or `npx @uppercut-labs/cappy`. Contributor instructions use `node packages/cli/bin/cappy.js` from the checkout and never rely on unscoped `npx cappy`. Documentation must state that publication is pending and distinguish packaging checks from prior host acceptance evidence.

## ADR-024 - The Godot adapter stays inert in release exports

**Status:** Accepted (2026-09-28, post-V1)

**Decision:** In a release export (`OS.is_debug_build()` is false), the Godot adapter ignores `CAPPY_ENDPOINT` and `CAPPY_SESSION_TOKEN` unless the project setting `cappy/allow_release_builds` is true. In every build, it refuses an endpoint whose host is not exactly `127.0.0.1`, `localhost`, or `[::1]`, and any endpoint with userinfo (an `@` in the authority), since `WebSocketPeer` would connect to the host after the `@`.

**Rationale:** Games ship with the addon because it is an autoload, and anyone who could set two environment variables could otherwise drive a shipped game over the protocol. Excluding the addon from release export presets does not work, because the autoload entry would point at a missing script. A project setting keeps capture of release builds possible, for example with an `override.cfg` beside a capture build. Anyone who can write that file already controls the installation. The loopback check matches the controller, which only binds loopback (SPEC section 20).

**Consequences:** Capturing or comparing release exports needs the setting. Debug exports and editor runs are unchanged. The simulator adapter is unaffected.

## ADR-025 - The npm package carries the Godot addon and the agent skill

**Status:** Accepted (2026-09-28). Supersedes ADR-023's note that the addon comes from GitHub source.

**Decision:** The source repository stays private. `@uppercut-labs/cappy` therefore ships everything a user needs: the CLI (`dist/cappy.js`), the Godot addon (`addons/cappy/`), and the agent skill (`.agents/skills/cappy/`). The package manifest has no `repository`, `homepage`, or `bugs` fields, and no packaged file names a source repository. `scripts/check-package.mjs` fails the tarball if the addon or skill is missing or if any file mentions `github.com` or a git URL.

**Rationale:** People cannot reach a private repository, so a link to it is a dead end and an addon "from versioned source" is not available to them. Shipping the addon beside the CLI also keeps the two at the same version. The unscoped `cappy` name on npm belongs to an unrelated package, so documentation names the scoped package and never tells people to run `npx cappy` before installing.

**Consequences:** Godot users copy `node_modules/@uppercut-labs/cappy/addons/cappy/` into their game and copy it again after upgrading. Changes to the addon or skill ship only with a new package version.

## ADR-026 - The source repository is public

**Status:** Accepted (2026-09-29). Supersedes ADR-025's premise that the repository stays private; the package contents it decided are unchanged.

**Decision:** `uppercut-labs/cappy` is public. The npm manifest links it again (`repository`, `homepage`, `bugs`). The package still ships the CLI, the Godot addon, and the agent skill, and `scripts/check-package.mjs` now allows links to `uppercut-labs/cappy` and fails on any other repository. Text files are LF in every checkout (`.gitattributes`).

**Rationale:** The published CLI is unminified, so a private repository hid little while blocking issues, fixes, and a source link from npm. Shipping the addon in the package still keeps it at the CLI's version. 0.1.0 was packed on Windows and carried CRLF line endings; forcing LF makes a Windows pack match a Linux one.

**Consequences:** The skill keeps installing from npm and never builds from source; its test still rejects GitHub links, clone, and build wording. Schema `$id`s move from the old `devin-thomas/cappy` URL, which GitHub redirects, to `uppercut-labs/cappy`.

## ADR-027 - Local capture MCP and hosted guidance

**Status:** Accepted (2026-10-20).

**Decision:** Ship typed stdio capture tools in the existing npm package. Use
the official SDK, command implementations and structured results. Serialize
operations, require a bounded recording duration, and separate cleanup preview
from explicit deletion. Serve public documentation, skill retrieval and setup
instructions through a stateless Streamable HTTP Worker at the product's `/mcp`.

**Rationale:** A hosted Worker cannot directly control a visitor's game, OBS or
filesystem. The owner explicitly selected hosted guidance plus local capture
instead of a relay or managed capture machines.

**Consequences:** Documentation and tool descriptions distinguish guidance from
execution. Hosted guides use the same built Markdown as the docs site. The
installed package checker verifies real MCP initialization and calls. Existing
media/probe shutdown remains bounded by completion or configured timeout.

## ADR-028 - One Cappy source for public launch surfaces

**Status:** Accepted (2026-10-20).

**Decision:** Keep landing/docs/Worker and film source in this public repository.
Use Cappy's custom domain plus narrow `/cappy` docs-host routes. Preserve the
supplied original mascot and real SVG; use Blender purple glass around that
artwork, not a mascot redesign. Both sites carry working branded agent handoffs
and the Uppercut Labs, Starter Pack and dvn ecosystem footer.

**Rationale:** Source-backed documentation and verified real capture examples
give humans and agents the same reliable product entry point.

**Consequences:** Verify opening phone controls and actual Dark Reader behavior.
Keep private instructions, credentials, raw records and generated frame sequences
out of public source. The twelve-second film uses approved existing footage and
requires an assembled-preview approval before final export.

## ADR-029 - An offline, frame-exact movie recorder beside OBS

**Status:** Accepted (2026-10-03, post-V1). Amends ADR-004.

**Decision:** A capture preset chooses its recorder: `"recorder": { "kind": "obs" }` (the default when absent) or `"recorder": { "kind": "movie", "fps": 30, "launchArgs": [...] }`. With `movie`, Cappy does not touch OBS. It creates a scratch directory inside the capture, adds the preset's `launchArgs` to the game launch (before the game's first `--`, or at the end), and substitutes the tokens `{movieFile}`, `{movieDir}`, and `{fps}` there and in `game.args`. The game renders every frame offline into `frame<n as 8 digits>.png`, and Cappy sets `CAPPY_FRAME_RATE` for it. A new capability, `frame_exact`, says an adapter reports frames: `started`, `event`, and `completed` carry `frame`, and the operation is frames [`started.frame`, `completed.frame`). Cappy keeps exactly those frames, checks them (present, one even size, not all blank), hashes each frame's decoded RGBA pixels with SHA-256 into the manifest, and encodes the master itself (H.264 high profile, yuv420p, bt709-tagged, constant frame rate, the game's trimmed audio as AAC), verifying the encode frame for frame. `lossless: true` also keeps an FFV1 `sequence.mkv` whose decoded frames must match the hashes. The timeline uses `timing.sync.reference: "movie_frames"`: frame n starts at n * 1000 / fps ms, so the offset and uncertainty are 0, and events carry their master frame.

**Rationale:** Motion graphics and moving backgrounds need every frame, at an exact time, however long a frame takes to render, and the same frames on every run. Real-time recording cannot promise either: a slow frame is dropped or repeated, and OBS's start is only known within its confirmation latency. Engines already render offline at a fixed rate (Godot's Movie Maker), so the recorder only has to tell the game where and how fast to render and trust the adapter's frame numbers, not the wall clock. Launch tokens and `launchArgs` keep the shared packages engine-neutral (the package boundary test forbids engine knowledge there): the engine's flags live in the project's configuration, and any engine that can write a numbered PNG sequence fits. Hashing decoded pixels rather than PNG bytes makes the hashes independent of PNG compression and checkable against the lossless sequence.

**Consequences:** Movie captures need `frame_exact` (`CAPABILITY_MISSING` otherwise) and FFmpeg even without derivatives. The liveness timeout defaults to 5 minutes for them, since a frame can take far longer than real time (`timeouts.livenessMs` sets it explicitly). `record --capture` stays on OBS. Raw frames are scratch output and are removed when the job ends, whatever its outcome; only the master, derivatives, optional sequence, and manifest remain. Godot's measured frame numbering is recorded in `adapters/godot/README.md`.

## ADR-030 - Launch environment, liveness, and runs without capture are configurable

**Status:** Accepted (2026-10-03, post-V1).

**Decision:** `game.env` adds environment variables to every game launch and `builds.<name>.env` is merged over it; `CAPPY_ENDPOINT`, `CAPPY_SESSION_TOKEN`, and `CAPPY_FRAME_RATE` cannot be configured. `timeouts.livenessMs` sets the heartbeat timeout (default 6 s, or 5 minutes for the movie recorder). `cappy run --no-capture` runs a scenario without any recorder, as `replay --no-capture` already could, and stores the scenario session with its timeline.

**Rationale:** Builds of one game often differ only in environment (a feature flag, a look, a data set), and the fixed 6 s heartbeat dropped games whose main loop stalls legitimately. Running a scenario without capture is the quickest way to check a scenario's events, and a stored timeline keeps that check reviewable.

**Consequences:** Environment values are configuration, never written to manifests or logs. A scenario run without capture creates a session but no capture or take.

## ADR-031 - Batches compose standalone captures

**Status:** Accepted (2026-10-03, post-V1).

**Decision:** `cappy batch <file.json>` runs a list of jobs in order: each job is a scenario (with `params`) or a session (a replay), with its own `preset` and `build`, as the standalone `run` or `replay` command. The batch stops at the first failed job unless `--keep-going` or the file's `continueOnFailure` is set; a cancelled job always stops it. Every preset and build is checked before anything launches. The summary is the command result, and `--out <path>` writes it as a new, user-owned file.

**Rationale:** Video pipelines render many variants of one moment (looks, parameters, builds). Composing the standalone commands, as `compare-builds` does, keeps every capture an ordinary item with its own take, manifest, log, and run lock, and adds no new storage area.

**Consequences:** A batch has no item of its own in the workspace; its captures are cleaned like any others. A summary file belongs to the user and is never overwritten.

## ADR-032 - Adapters beyond Godot are Node scripts on the published client package

**Status:** Accepted (2026-12-17, post-V1).

**Decision:** A game that is not a Godot game connects through a Node adapter: a script that Cappy launches as the game, written with the npm package `@uppercut-labs/cappy-adapter`. That package is the protocol client (handshake, heartbeat, scenario registry, operation state, replay handoffs) and is released on its own, outside this repository. This repository documents the route (`adapters/README.md`, `adapters/node/README.md`, and a skill reference), carries one complete example (`adapters/node/example/`), and runs that example through the CLI in `npm test`. The client package is a development dependency for that test only; nothing Cappy ships depends on it. `adapter.expectedAdapter`, a configuration key since V1 that was never checked, is now enforced at the handshake (`ADAPTER_UNEXPECTED`).

**Rationale:** Projects had already connected emulated games, a native-engine template, offline frame renderers, and a tool this way, each with a hand-rolled copy of the protocol, while the repository listed Godot as the only adapter. Per-engine adapters inside this repository would repeat the handshake and operation rules once per engine; a script on a shared client keeps those rules in one place and leaves each project only the part that is about its game. Running the example in the test suite makes the published client and this controller a tested pair, so neither can change a message the other depends on without a failing test. Launch scripts name their adapter, so the expected-adapter check stops a wrong command or path from capturing the wrong game.

**Consequences:** `adapters/` lists two routes, the Godot addon and Node adapters. The example exercises scenarios, freeform recording and replay, and the movie recorder, so it must keep working with every protocol change. A change to the protocol that the published client cannot speak needs a client release first. Adapters that live inside an engine or an emulator without a scripting route stay in [Ideas.md](Ideas.md).

## ADR-033 - Releases publish to npm from a GitHub release through trusted publishing

**Status:** Accepted (2026-12-22). Supersedes the protected `npm-production`
environment, the `CAPPY_NPM_PUBLISH_ENABLED` variable and the gated publish job
described in the release runbook before 1.0.4.

**Decision:** A release is built, tested and checked on the maintainer's machine.
Publishing the GitHub release with the tarball attached starts
`.github/workflows/publish.yml`, which uploads that tarball to npm through trusted
publishing. No npm token exists and no approval step sits between the release and
npm. The workflow runs no package code and publishes without a provenance
statement, since it does not build the tarball. The `release.yml` workflow keeps
only the preparation job.

**Rationale:** npm is ending token publishing, and trusted publishing works only
from hosted CI runners. Publishing the release is already the owner's release
decision, so a second approval added delay without adding a check.

**Consequences:** The tarball is the exact bytes that were tested. Releases carry no
npm provenance. The trusted publisher must name `publish.yml` with no environment.

## ADR-034 - Every master is checked for black, stillness, and sound

**Status:** Accepted (2026-12-22, 1.2.0). Amended by ADR-041.

**Decision:** Cappy decodes each capture's master once and checks that it is not black throughout, does not stand still, and has sound. A preset without a `check` key fails only on black and warns on the other two; a preset with one fails on every check it leaves on. The manifest records the measured values with the verdicts.

**Rationale:** A recorder confirming start and stop says nothing about what was recorded; an OBS scene with no source produced a fully black recording that succeeded. A black master is never wanted, so it fails by default. Silent and still captures are sometimes intended, and failing them by default would break working captures in a minor release. `freezedetect` alone averages the whole picture, so a small object moving on a flat screen reads as frozen at its default tolerance; comparing 8x8 blocks with `mpdecimate` first keeps small motion and still ignores encoder noise. Black is strict, every pixel of every frame, because games on a black background are common and failing a real capture costs more than missing a nearly black one.

**Consequences:** A preset with a `check` key needs FFmpeg even without derivatives. Without the key, a missing FFmpeg only adds a warning, so configurations written before the check keep working. The check adds a decode of the master to each capture. A silent game warns until its preset sets `sound: false`.

## ADR-035 - A preset may let Cappy follow the game's window and manage a scene

**Status:** Accepted (2026-12-22, post-V1). Amends ADR-011.

**Decision:** An OBS preset can name the game's window (`recorder.window`). Cappy looks for it in the list OBS gives, before and during the recording, and points the capture scene's one window source at it. With a window named, or `blackAfterMs` set, Cappy samples the live scene and fails a capture that stays black. With `recorder.managed`, Cappy also creates the scene, a window capture fitted to the canvas, and the game's application audio, and reuses them from then on. Each capture may send only the requests its own options need, and no option allows a request that removes something. The options are off unless a preset sets them.

**Rationale:** Some games open their window late, such as an emulator started by an adapter, so projects had each written their own OBS client, with the address and password, only to choose a window. A capture of an empty or wrong source recorded a black video and was reported as a success. OBS already matches windows, but only for a source set to the right one, and it cannot say that nothing matched. Creating inputs was where hand-written setups failed: OBS answers a removal before the input is gone, so remove-and-create leaves an empty scene. Reusing inputs avoids that. Sampling what the scene shows, rather than the source, checks what is recorded.

**Consequences:** Windows are named the way OBS names them on Windows, so these options need OBS there. A managed capture in the user's own OBS switches the live scene and mutes other sound while it records, and puts both back; if Cappy is killed in between, the user must unmute. A game that opens on a black screen longer than `blackAfterMs` needs a larger value. A failed capture of this kind keeps its master in the capture's folder, because looking at it is how the cause is found.

## ADR-036 - Cappy can run a portable OBS of its own

**Status:** Accepted (2026-12-22, post-V1).

**Decision:** On Windows x64, `obs.portable` records with a portable OBS that Cappy installs, starts, and stops. `cappy obs install` downloads one official release, whose version, size, and SHA-256 are pinned in the code from the OBS project's published checksums. It is unpacked whole into a folder for the user, not the project. Each capture starts it in the system tray with its own port and password and stops it afterwards. A capture never downloads anything.

**Rationale:** Setting up OBS is the longest step before a first capture, and a managed scene in the user's own OBS still switches scenes in a program they may be using. A separate instance removes both. A pinned checksum makes the installed program a known one, and updating it is a reviewed change to Cappy. The release is kept whole because OBS loads none of its core modules, the WebSocket server included, when one is missing. A download of this size needs a decision, so it has its own command. Starting it for each capture leaves nothing running in the background. A change sent while OBS is still loading can lock it up for good, which only ending the process cures, so Cappy waits for the scenes before it writes and replaces its own OBS once if that still happens.

**Consequences:** The first capture setup downloads 236 MB, once per user. Each capture waits at least a few seconds, and on a busy computer up to half a minute, for OBS to load. OBS updates arrive with Cappy releases. The profile Cappy writes records 1920x1080 at 60 fps, and the user may edit it. Captures that share the portable OBS run one at a time. macOS and Linux have no equivalent.

## ADR-037 - A macOS window recorder without OBS

**Status:** Accepted (2026-12-22, 1.3.0).

**Decision:** On Apple silicon macOS, a preset may record one application window with a small Swift program that uses ScreenCaptureKit, instead of OBS. The program is built from source in this repository with no third-party dependency, and the built, ad hoc signed program is committed and shipped in the npm package beside its sources. It carries the hash of those sources, and the tests and the package check compare the two on every platform. It captures a display with every other window left out, not the window by itself.

**Rationale:** An emulator or game capture on a Mac needed OBS running, a scene made by hand, and two permissions, only to record one window. Committing the program lets a release be packed, and CI check a package, without a Mac; the embedded hash keeps an old program from shipping with new sources. A ScreenCaptureKit stream of a single window drops to about one frame a second when other windows cover it, as they often do for a game started from a terminal or over ssh; the display stream kept 60 in the same test. Writing the file with AVAssetWriter instead of ScreenCaptureKit's own recording output gives a constant frame rate and the exact time of the first frame, which the timeline needs. The `mac-window-tools` package in the public game-kit finds windows and takes stills, but its documentation leaves video recording out and it is not published as something a Swift build can depend on by version, so only its matching rules (ordinary windows, the largest first, the oldest on a tie) are followed here.

**Consequences:** Changing the Swift sources needs a Mac to rebuild the program, and `npm test` fails until that is done. The package grows by about 250 kB on every platform. The picture includes the window's title bar. macOS attributes sound by the application that started a program, so programs started from one terminal session are recorded together. Intel Macs, other platforms, and `record --capture` stay on OBS.

## ADR-038 - The Godot addon has typed methods and two global classes

**Status:** Accepted (2026-12-22, 2.0.0). Breaking for game code.

**Decision:** The adapter script declares `class_name CappyAdapter` and the operation script `class_name CappyOperation`. Scenario parameter specs, registration options, and an operation's `parameters` and `presentation` are `Dictionary[String, Variant]`, and declared capabilities are `Array[String]`. A result stays a plain `Dictionary`. The addon's own scripts and the demo keep using `preload`.

**Rationale:** The names follow the file names. The autoload is `Cappy`, and Godot refuses a class with an autoload's name. The `Cappy` prefix keeps them apart from a game's classes, and games already gave these names to their preload constants. Parameter specs stay `Variant` values so a bad spec still reaches the addon's check and is reported by scenario and parameter name. A typed result would be refused by Godot before `complete` runs, and Cappy would wait on an operation that never ends, while a refused registration shows at once. Global class names resolve only after Godot has imported the project, which the addon cannot assume of its own scripts.

**Consequences:** Game code passes typed dictionaries and arrays where it built plain ones, or passed literals through `call()` or an untyped variable. A project that treats `shadowed_global_identifier` as an error removes its preload constants. A game that names the classes without preloading them needs an import after the addon is installed.

## ADR-039 - Results name their variant with `kind`

**Status:** Accepted (2026-12-22, 2.0.0). Breaking for readers of results.

**Decision:** The envelope of every `--json` command and MCP tool says `kind: "succeeded"` or `kind: "failed"` where it said `ok`, and its `schemaVersion` is 2. No `ok` key is kept beside it. A cancelled command stays a failure with the code `OPERATION_CANCELLED` and exit code 130. The record of an MCP inventory item says `kind: "none"`, `"unreadable"` or `"read"` where it said `state`. Cappy's internal results use `kind` as well. The adapter protocol, the config schema and the manifests keep their formats.

**Rationale:** The manifests already say `succeeded` and `failed`, so a result now uses the same two words, and every union Cappy owns has the same discriminator. The schema version lets a script tell the two shapes apart. Keeping `ok` as well would leave two answers to one question in a format that is meant to have one.

**Consequences:** `!result.ok` is true for every 2.0 result, so a script that is not updated treats a success as a failure. Exit codes and error codes did not change, and a script that reads only those needs no edit. `docs/migrating-to-2.md` shows both forms.

## ADR-040 - A session's origin and state are named variants

**Status:** Accepted (2026-12-22, 2.0.0). Breaking for readers of `session.json` and of `data.session` in the result of `cappy record`.

**Decision:** `session.json` is schema version 2. `origin` is `{ kind: "scenario", id, parameters }` or `{ kind: "freeform" }`. `state` is `active`, `completed`, `failed` or `cancelled` by `kind`; the end time is inside the three finished states, and the stored replay inside `completed`. Cappy reads version 1 files, converts them in memory, and writes only version 2. Reading never rewrites a file. A file with a higher version is refused with `SESSION_INVALID` and a message that says a newer Cappy wrote it. The error details, the text output, `run --no-capture` and the MCP inventory keep `status` and `origin` as strings.

**Rationale:** Version 1 kept the scenario, the end time and the replay beside the fields that decide whether they apply, so a session could contradict itself, and Cappy had to check for that whenever it read one. Now the types and the schema can't hold those combinations. Recorded sessions are a developer's own material and often can't be made again, so all of them must still replay. Converting on read leaves the originals, and the hashes the ownership registry holds for them, untouched.

**Consequences:** Cappy 1.x refuses a version 2 session with `SESSION_INVALID`. A project can go back to 1.x and still replay what 1.x recorded, but not what 2.0 recorded. The version 1 schema stays in the source, in a file of its own. Workspaces recorded by the released packages are test fixtures.

## ADR-041 - The finished-video check is on by default

**Status:** Accepted (2026-12-22, 2.0.0). Breaking for captures of silent or still games. Amends ADR-034.

**Decision:** A preset without a `check` key behaves exactly as one with `"check": {}`: a black, a frozen, or a silent master fails the capture. So such a capture needs FFmpeg before the game launches, and a check that cannot run fails it with `VIDEO_CHECK_FAILED`. The default lives in the check's rules and in the preflight, not in the config schema. Cappy no longer writes the verdict `warning`.

**Rationale:** 1.2.0 warned about still and silent masters because failing them would have broken working captures in a minor release. A warning in a result that says `succeeded` is easy to miss, and a capture without the game's sound has usually gone wrong. One rule for both forms of a preset is also easier to explain than two kinds of "on". A default in the schema would change the parsed preset, and with it the preset fingerprint of every manifest.

**Consequences:** A preset for a silent game says `"check": { "sound": false }`. A preset that wants the 1.x result says `"check": { "black": true, "frozen": false, "sound": false }`. The manifest schema keeps reading `warning`, because 1.x manifests hold it.

## ADR-042 - A command can be cancelled from its start, and leaves nothing running

**Status:** Accepted (2026-12-22, 2.0.0).

**Decision:** Every command that can start OBS or a game listens for Ctrl+C and SIGTERM before it does. One abort signal per command carries the interrupt, and an MCP client's cancel, to every step: the start of the portable OBS, the game launch, everything asked of the adapter, and the recorders. A partial recording in the portable OBS is kept as the capture's master. A failure that the game could have caused waits up to 500 ms for the interrupt behind it.

**Rationale:** Cappy listened only after the game had connected. An earlier Ctrl+C killed it at once, printed no result, and left the portable OBS running until the next capture. On Windows a terminal's Ctrl+C reaches the game as well, and the game often answered first, so a cancelled capture was reported as failed. A cancelled recording stayed in a folder nobody looks in. The window recorder already kept what it had, and now the portable OBS does the same. The user's own OBS writes into the user's own folder, so Cappy leaves those files alone.

**Consequences:** A game that fails or quits is reported up to half a second later. Commands that run others, `batch` and `compare-builds`, listen across their steps, and each step still listens for its own Enter. FFmpeg runs in its own process group on macOS and Linux, so a timeout ends whatever it started, and Cappy ends it when Cappy itself is ended.
