# Cappy adapters

An adapter is the part of a capture that lives with the game. It connects back to Cappy over the [adapter protocol](../docs/protocol.md), says which scenarios it can run, and reports what happens. Cappy owns the launch, the recorder, the media, and the storage; the adapter owns the game.

There are two ways to get one.

| Adapter | Use it for | Where it is |
| --- | --- | --- |
| [Godot addon](godot/README.md) | A Godot 4.x game. The addon runs inside the game as an autoload. | [`godot/`](godot/), and `addons/cappy/` in the npm package `@uppercut-labs/cappy`. |
| [Node adapter](node/README.md) | Everything else: a game in an emulator, a native or custom-engine game, an offline renderer, a tool such as Blender. The adapter is a small Node script that Cappy launches as the game. | Written per project with the npm package `@uppercut-labs/cappy-adapter`. [`node/example/`](node/example/) is a complete one. |

Other engines can also speak the protocol directly. It is a JSON WebSocket protocol with one page of rules, and both adapters above are implementations of that page.

## Shapes a Node adapter takes

A Node adapter is the process Cappy launches, so it can stand in front of anything. These are the shapes that have worked.

| Shape | How it works | Recorder |
| --- | --- | --- |
| Process wrapper | The adapter starts the real program (an emulator with a ROM, a native build) as a child process, turns what the program reports into events, and stops it when Cappy hangs up. | OBS |
| Log follower | The game prints tagged lines, each with its tick, to a log the adapter can read (an emulator's log file, the child's standard output). The adapter turns each line into an event at the time its tick stands for. | OBS |
| File handshake | For a guest that can only read and write files, such as a console program on a memory card folder: the adapter drops a file to arm the capture and another to start it, and reads an events file the guest appends to. | OBS |
| Offline renderer | The adapter renders every frame of a replay or a frame dump to numbered PNG files, however long each takes, and reports the frame that shows each event. Needs the `frame_exact` capability. | Movie |
| Recipe replay | For a tool that builds its result from a description: recording stores the recipe, and replay builds it again and checks the result. It advertises `replay` without `deterministic_replay` unless the rebuild is exact. | Either |

The first three record in real time through OBS. The fourth uses the [movie recorder](../docs/presets.md#movie-offline-and-frame-exact), which needs no OBS and gives the same frames on every run.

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

## What every adapter gets right

- **Identity.** A stable adapter name and version, the game's ID, and a `build` that changes when the game does. For a ROM, an ELF, or any game that is one file, the build is that file's SHA-256.
- **Time from the game, not the clock.** An event's `t` is operation-relative presented time in milliseconds. Derive it from the simulation tick or the frame number, so two runs of the same input report the same timeline. Wall-clock time drifts with the machine.
- **Only what it can do.** Advertise a capability only when the game supports it: `deterministic_replay` only if a replay reproduces the same events, `frame_exact` only when rendering offline. A project can require capabilities with `adapter.requiredCapabilities`, and scenarios can require their own.
- **Scenarios that validate.** Declare parameters with types and ranges so Cappy checks them before the game is asked. Refuse what only the game can judge with `INVALID_PARAMETERS`.
- **An opaque replay.** The replay payload is the adapter's own format. Name the format, and refuse one it cannot play with `REPLAY_UNSUPPORTED`. Cappy stores the bytes and never reads them.
- **A clean exit.** When Cappy cancels or disconnects, stop everything the adapter started. A leftover emulator holds the window, the port, and the next capture.
- **No recorder of its own.** The adapter never talks to OBS or FFmpeg. If the capture needs something the recorder cannot do, that is a change to Cappy, not a second recorder inside the adapter.

## Checking an adapter

These need no OBS and no display, so they run anywhere, including CI:

```bash
npx cappy scenarios -C <project-dir>                      # the handshake and the scenario list
npx cappy run <scenario> --no-capture -C <project-dir>    # the scenario's events, without recording
npx cappy record --duration 3 -C <project-dir>            # a freeform session, if the adapter records
npx cappy replay <session-id> --no-capture -C <project-dir>
```

Run the scenario twice and compare the events. If they differ, the adapter is timing something by the clock.
