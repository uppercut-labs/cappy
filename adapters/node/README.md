# Node adapters

A Node adapter connects anything that is not a Godot game to Cappy: a game running in an emulator, a native or custom-engine game, an offline renderer, a tool such as Blender. It is a small Node script that Cappy launches as the game. The script starts or drives the real thing and speaks the [adapter protocol](../../docs/protocol.md) for it.

The protocol part comes from the npm package `@uppercut-labs/cappy-adapter`: the handshake, the heartbeat, the scenario registry, the operation state Cappy checks, replay payload handoffs, and a child-process runner that stops what it started. You write the handler that runs the game.

```bash
npm install --save-dev @uppercut-labs/cappy @uppercut-labs/cappy-adapter@2.0.0
```

It needs Node.js 22 or newer; Cappy itself needs 24.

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

## A minimal adapter

`cappy/adapter.mjs`:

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

`cappy.config.json` launches the script as the game:

```json
{
  "schemaVersion": 1,
  "project": { "id": "my-game", "name": "My Game" },
  "game": { "command": "node", "args": ["cappy/adapter.mjs"] },
  "adapter": { "port": 0, "expectedAdapter": "cappy-example" },
  "obs": { "url": "ws://127.0.0.1:4455", "passwordEnv": "CAPPY_OBS_PASSWORD", "scene": "Capture" },
  "presets": { "master-only": {} },
  "defaultPreset": "master-only"
}
```

Check it without OBS:

```bash
npx cappy scenarios
npx cappy run title_screen --no-capture
```

## The handler

| Handler method | Cappy asks for | What you return |
| --- | --- | --- |
| `prepareScenario({ scenario, parameters, presentation })` | A scenario, with parameters already checked against your specs. | An operation. Build the state, then let Cappy start it. |
| `startRecording(request, context)` | A freeform recording. Needs the `freeform_recording` capability. | An operation whose `stop` returns the replay payload. Call `context.started()` yourself. |
| `prepareReplay({ bytes, handoff, presentation })` | A stored session to play back. The payload's SHA-256 is already checked. | An operation. |

An operation has three optional methods: `start(context)` runs when Cappy says start, `stop(context)` when Cappy asks a recording or replay to end, and `dispose(reason)` once however it ends. Return `{ result, replay }` from `start` or `stop` to complete the operation, or throw a `CappyAdapterError` with a code to fail it.

`context` has `started()`, `event(name, t, payload)`, `completed(result, replay)`, `failed(code, message)`, and `signal`, an `AbortSignal` that aborts when the operation ends. The package's own README covers the rest: error codes, replay handoffs by file, and the process supervisor.

## Rules that make captures repeat

- **Time comes from the game.** `t` in `context.event` is operation-relative presented time in milliseconds. Compute it from the simulation tick or the frame number the game reports, never from `Date.now()`.
- **The build names what ran.** For a ROM or an ELF, send its SHA-256 as `build`, so a manifest records exactly which binary was captured.
- **Stop what you started.** Start child processes through the `ProcessSupervisor` you hand to `runAdapter`; it stops them when Cappy disconnects.
- **Leave the recorder to Cappy.** An adapter never talks to OBS or FFmpeg.
- **Extra values go in the event payload.** Cappy refuses a message with a field the protocol does not define.

## Frame-exact adapters and the movie recorder

When the game can render offline, every frame at a fixed rate, use the [movie recorder](../../docs/presets.md#movie-offline-and-frame-exact): no OBS, and the same frames on every run. Pass the movie folder to the script in the preset:

```json
"movie": { "recorder": { "kind": "movie", "fps": 60, "launchArgs": ["--movie-dir", "{movieDir}"] } }
```

An adapter that writes no sound needs `"check": { "sound": false }` in that preset, because Cappy fails a master without sound.

Under a movie launch the adapter:

1. reads the folder with `readMovieLaunch()`, which returns a validated `{ directory, frameRate }` pair or `undefined` for an ordinary launch;
2. advertises the `frame_exact` capability;
3. writes frame n with `movieFramePath(directory, n)` in that folder (and audio, if any, as `frame.wav`);
4. reports frame numbers: `context.started({ frame })` with the frame that shows the operation's time zero, `context.event(name, t, payload, { fields: { frame } })` with the first frame that shows each event, and `fields: { frame }` on the result with the first frame after the operation.

Cappy keeps exactly the frames from the first to the last of the operation, so lead-in frames, such as an emulator's boot, never reach the master.

## The example

[`example/cappy/adapter.mjs`](example/cappy/adapter.mjs) is a complete adapter with no game behind it: a ball in a box, stepped at 60 Hz. It has a scenario with parameters and a validation rule, a freeform recording that replays the same events, a build hash, and offline frames for the movie recorder. From this repository:

```bash
npm install && npm run build
cd adapters/node/example
node ../../../packages/cli/bin/cappy.js scenarios
node ../../../packages/cli/bin/cappy.js run ball_drop --no-capture
node ../../../packages/cli/bin/cappy.js run ball_drop                  # a frame-exact movie; needs FFmpeg
node ../../../packages/cli/bin/cappy.js record --duration 3            # prints the session ID
node ../../../packages/cli/bin/cappy.js replay <session-id>
```

`tests/integration/node-adapter.test.ts` runs the example through the CLI on every change, which also keeps the published client package and Cappy's controller on the same protocol.

## Which kit helper fits the job?

| Adapter input or output | Helper in the kit | What the game still decides |
| --- | --- | --- |
| One executable, ROM or other game file | `fileSha256(path)` streams the file. Prefix the digest with `sha256:` when reporting a build. | Which file identifies the actual build. |
| A child process | `ProcessSupervisor` owns the process and stops it on disconnect. | Arguments, when the game started, and what success means. |
| A game writes a text log | `followLines(path, onLine, { from, signal })` follows complete lines. Await `stop()` to drain the final snapshot. | Which lines mean start, event, end, or failure; event time comes from the game. |
| An offline renderer | `readMovieLaunch()` validates the destination and rate; `movieFramePath(directory, frame)` names each frame and `frameTimeMs(frame, fps)` reports game time. | Frame pixels, optional audio, and the first and exclusive last frame of the operation. |
