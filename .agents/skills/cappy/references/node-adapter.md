# Node adapter

Use a Node adapter for anything that is not a Godot game: a game running in an emulator, a native or custom-engine game, an offline renderer, a tool such as Blender. The adapter is a small Node script that Cappy launches as the game. It starts or drives the real thing and reports to Cappy for it.

Write it with the npm package `@uppercut-labs/cappy-adapter`, which implements the adapter protocol (handshake, heartbeat, scenario registry, operation state, replay handoffs) and a child-process runner. Do not hand-roll the WebSocket messages.

## Install

```bash
npm install --save-dev @uppercut-labs/cappy @uppercut-labs/cappy-adapter@2.0.0
```

The adapter package needs Node.js 22 or newer and has no dependencies of its own. Its README, in `node_modules/@uppercut-labs/cappy-adapter/`, is the full API reference.

## Adapter style

For a new Node adapter:

- Write `cappy/adapter.mjs` with JSDoc checked against the kit's types. Speak the protocol through `@uppercut-labs/cappy-adapter`, not a second WebSocket client.
- Name it `cappy-<target>`, and set `adapter.expectedAdapter` to that exact name.
- Use snake_case scenario IDs and lowercase, single-word parameter names.
- Report the SHA-256 of the game file as `build`. Hash the file that runs, not the folder, wrapper, or adapter unless the adapter is itself the game.
- Use the protocol's failure codes and the kit's exits: 0 finished, 1 failed, 2 launched incorrectly.
- Leave recording to Cappy. Send logs to stderr, prefixing each line with the adapter name.

A Godot game keeps the shipped addon unmodified in `addons/cappy`.

When moving an existing adapter onto the kit, adopt the kit's exit codes, the protocol's failure codes, and `adapter.expectedAdapter`. Keep its **name, file path, scenario IDs, and build identity**. Cappy checks adapter name, scenario and build when replaying an existing session; leaving these and the launch path stable keeps recordings and launch configs usable.

## Write the adapter

Save this as `cappy/adapter.mjs` in the project and replace the scenario and the launch command:

```js
// @ts-check
import process from "node:process";
import { fileURLToPath } from "node:url";
import { fileSha256, ProcessSupervisor, runAdapter } from "@uppercut-labs/cappy-adapter";

/** @type {string} */
const gameFile = fileURLToPath(new URL("./game.mjs", import.meta.url));
/** @type {ProcessSupervisor} */
const supervisor = new ProcessSupervisor();

process.exit(await runAdapter({
  adapter: { name: "cappy-example", version: "1.0.0" },
  game: { id: "my-game", name: "My Game" },
  build: "sha256:" + await fileSha256(gameFile),
  capabilities: ["scenarios"],
  scenarios: [{
    id: "title_screen",
    name: "Title screen",
    parameters: { seconds: { type: "integer", default: 5, minimum: 1, maximum: 60 } },
    requiredCapabilities: ["scenarios"],
  }],
  supervisor,
  handler: {
    prepareScenario({ parameters }) {
      return {
        async start(context) {
          context.started();
          context.event("TITLE_SHOWN", 0);
          await supervisor.run(process.execPath, [gameFile, String(parameters["seconds"])]);
          return { result: { seconds: parameters["seconds"] } };
        },
        dispose: () => supervisor.killAll(),
      };
    },
  },
}));
```

This adapter launches a Node game from `game.mjs` beside it. The game receives the duration in seconds as its first argument and exits when it finishes. Supply your own entry point. Its streamed SHA-256 identifies the game, not the adapter or its folder.

- `prepareScenario` returns an operation. Its `start` runs when Cappy says start; return `{ result }` to complete it, or throw a `CappyAdapterError` with a code to fail it.
- A scenario has exactly `id`, `name`, `parameters`, `requiredCapabilities`, and an optional `metadata` object. A parameter spec has `type` (`string`, `number`, `integer`, or `boolean`) and optionally `description`, `required`, `default`, `enum`, `minimum`, and `maximum`. Any other field fails the scenario list with `PROTOCOL_INVALID_MESSAGE`.
- Event names start with a letter and use letters, digits, `_`, `.`, `:`, and `-`. Put extra values in the event's payload, the third argument; Cappy refuses unknown message fields.
- For freeform recording and replay, add `startRecording` and `prepareReplay` to the handler and the `freeform_recording` and `replay` capabilities. Add `deterministic_replay` only if a replay reproduces the same events.

Use `@uppercut-labs/cappy-adapter` 2.0.0 or newer. An adapter written for 1.x keeps working on 1.1.2; the kit's README lists what changed in 2.0. On Windows, 1.1.0 could leave the game's processes running after a capture stopped.

## Point Cappy at it

In `cappy.config.json`, the script is the game:

```json
"game": { "command": "node", "args": ["cappy/adapter.mjs"] },
"adapter": { "port": 0, "expectedAdapter": "cappy-example" }
```

`game.args` paths are relative to the project directory unless `game.cwd` says otherwise. `expectedAdapter` makes a launch that reaches some other adapter fail instead of capturing the wrong thing.

## Check it

```bash
npx cappy scenarios -C <project-dir>
npx cappy run title_screen --no-capture -C <project-dir>
```

Run the scenario twice with `--json` and compare `data.events`. If the times differ between runs, the adapter is timing events by the clock.

## Rules

- Event time is operation-relative presented time in milliseconds, computed from the game's tick or frame number. Never use `Date.now()` for it.
- Send a `build` that changes when the game does. For a ROM, an ELF, or any single-file game, use the file's SHA-256.
- Start child processes through the `ProcessSupervisor` passed to `runAdapter`, so they stop when Cappy disconnects. A leftover emulator blocks the next capture.
- The adapter never talks to OBS or FFmpeg and never edits OBS scenes. Cappy owns the recorder.
- An emulator or native window still has to be visible to OBS for a real-time capture. The user sets up the OBS scene; do not create or change it.

## Frame-exact rendering

When the game can render every frame offline at a fixed rate (an emulator's frame dump, a replay renderer), use a preset with the movie recorder and pass it the folder:

```json
"movie": { "recorder": { "kind": "movie", "fps": 60, "launchArgs": ["--movie-dir", "{movieDir}"] } }
```

An adapter that writes no sound needs `"check": { "sound": false }` in that preset, or the capture fails with `VIDEO_SILENT`.

The adapter then reads the folder with `readMovieLaunch()`, which returns a validated `{ directory, frameRate }` pair or `undefined` for an ordinary launch, advertises `frame_exact`, writes frame n with `movieFramePath(directory, n)` in that folder, and reports frames: `context.started({ frame })`, `context.event(name, t, payload, { fields: { frame } })`, and `fields: { frame }` on the returned result, where the last one is the first frame after the operation. Without those frame numbers the capture fails with `MOVIE_FRAMES_UNREPORTED`. See the movie recorder in [the configuration reference](configuration.md).

## Which kit helper fits the job?

| Adapter input or output | Helper in the kit | What the game still decides |
| --- | --- | --- |
| One executable, ROM or other game file | `fileSha256(path)` streams the file. Prefix the digest with `sha256:` when reporting a build. | Which file identifies the actual build. |
| A child process | `ProcessSupervisor` owns the process and stops it on disconnect. | Arguments, when the game started, and what success means. |
| A game writes a text log | `followLines(path, onLine, { from, signal })` follows complete lines. Await `stop()` to drain the final snapshot. | Which lines mean start, event, end, or failure; event time comes from the game. |
| An offline renderer | `readMovieLaunch()` validates the destination and rate; `movieFramePath(directory, frame)` names each frame and `frameTimeMs(frame, fps)` reports game time. | Frame pixels, optional audio, and the first and exclusive last frame of the operation. |
