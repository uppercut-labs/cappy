# Node adapter

Use a Node adapter for anything that is not a Godot game: a game running in an emulator, a native or custom-engine game, an offline renderer, a tool such as Blender. The adapter is a small Node script that Cappy launches as the game. It starts or drives the real thing and reports to Cappy for it.

Write it with the npm package `@uppercut-labs/cappy-adapter`, which implements the adapter protocol (handshake, heartbeat, scenario registry, operation state, replay handoffs) and a child-process runner. Do not hand-roll the WebSocket messages.

## Install

```bash
npm install --save-dev @uppercut-labs/cappy @uppercut-labs/cappy-adapter
```

The adapter package needs Node.js 22 or newer and has no dependencies of its own. Its README, in `node_modules/@uppercut-labs/cappy-adapter/`, is the full API reference.

## Write the adapter

Save this as `capture/adapter.mjs` in the project and replace the scenario and the launch command:

```js
import process from "node:process";
import { ProcessSupervisor, runAdapter } from "@uppercut-labs/cappy-adapter";

const supervisor = new ProcessSupervisor();

process.exit(
  await runAdapter({
    adapter: { name: "my-game-capture", version: "1.0.0" },
    game: { id: "my-game", name: "My Game" },
    capabilities: ["scenarios"],
    scenarios: [
      {
        id: "title_screen",
        name: "Title screen",
        parameters: { seconds: { type: "integer", default: 5, minimum: 1, maximum: 60 } },
        requiredCapabilities: ["scenarios"],
      },
    ],
    supervisor,
    handler: {
      prepareScenario({ parameters }) {
        return {
          async start(context) {
            context.started();
            context.event("TITLE_SHOWN", 0);
            await supervisor.run("my-emulator", ["--rom", "game.rom", "--seconds", String(parameters.seconds)]);
            return { result: { seconds: parameters.seconds } };
          },
          dispose: () => supervisor.killAll(),
        };
      },
    },
  }),
);
```

- `prepareScenario` returns an operation. Its `start` runs when Cappy says start; return `{ result }` to complete it, or throw a `CappyAdapterError` with a code to fail it.
- A scenario has exactly `id`, `name`, `parameters`, `requiredCapabilities`, and an optional `metadata` object. A parameter spec has `type` (`string`, `number`, `integer`, or `boolean`) and optionally `description`, `required`, `default`, `enum`, `minimum`, and `maximum`. Any other field fails the scenario list with `PROTOCOL_INVALID_MESSAGE`.
- Event names start with a letter and use letters, digits, `_`, `.`, `:`, and `-`. Put extra values in the event's payload, the third argument; Cappy refuses unknown message fields.
- For freeform recording and replay, add `startRecording` and `prepareReplay` to the handler and the `freeform_recording` and `replay` capabilities. Add `deterministic_replay` only if a replay reproduces the same events.

## Point Cappy at it

In `cappy.config.json`, the script is the game:

```json
"game": { "command": "node", "args": ["capture/adapter.mjs"] },
"adapter": { "port": 0, "expectedAdapter": "my-game-capture" }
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

The adapter then reads the folder with `optionValue(process.argv.slice(2), "--movie-dir")` and the frame rate from the `CAPPY_FRAME_RATE` environment variable, advertises `frame_exact`, writes frame n as `frame<n as 8 digits>.png` in that folder, and reports frames: `context.started({ frame })`, `context.event(name, t, payload, { fields: { frame } })`, and `fields: { frame }` on the returned result, where the last one is the first frame after the operation. Without those frame numbers the capture fails with `MOVIE_FRAMES_UNREPORTED`. See the movie recorder in [the configuration reference](configuration.md).
