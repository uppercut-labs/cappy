# Cappy Adapter Protocol

Version 1. This is the contract a game adapter implements to be driven by Cappy. The schemas in `packages/protocol/src/messages.ts` (private workspace `@uppercut-labs/cappy-internal-protocol`) are authoritative; this page explains them.

Two implementations exist, so most games never write these messages by hand: the [Godot addon](../adapters/godot/README.md), and the npm package `@uppercut-labs/cappy-adapter` for [Node adapters](../adapters/node/README.md), which covers anything that is not a Godot game.

## Transport

- Cappy listens on a loopback WebSocket (`127.0.0.1` by default). It refuses to bind anything else.
- The game connects as a client. When Cappy launches the game it sets two environment variables:
  - `CAPPY_ENDPOINT`: the WebSocket URL, for example `ws://127.0.0.1:47100`.
  - `CAPPY_SESSION_TOKEN`: a random per-launch token that the adapter echoes in its hello.
  - `CAPPY_FRAME_RATE`: set only when a preset uses the movie recorder: the fixed frame rate the game renders at (see [Frame-exact adapters](#frame-exact-adapters)).
- Every message is one UTF-8 JSON text frame with a `type` field. Binary frames are protocol violations.
- A message may not exceed 4 MiB.

## Handshake

The adapter's first message is `hello`:

```json
{
  "type": "hello",
  "protocol": { "min": 1, "max": 1 },
  "token": "<CAPPY_SESSION_TOKEN>",
  "adapter": { "name": "cappy-godot", "version": "1.3.1" },
  "game": { "id": "cappy-godot-demo", "name": "Cappy Godot Demo" },
  "build": "optional build identity",
  "capabilities": ["scenarios", "freeform_recording", "replay"]
}
```

Cappy replies with one of:

- `{ "type": "welcome", "protocol": 1, "controller": { "name": "cappy", "version": "1.3.1" } }`: negotiation succeeded, at the highest shared version.
- `{ "type": "reject", "code": "...", "message": "..." }`, followed by a close. Codes include `PROTOCOL_UNAUTHENTICATED` (wrong token), `PROTOCOL_VERSION_INCOMPATIBLE`, `PROTOCOL_INVALID_MESSAGE`, `CAPABILITY_MISSING`, `ADAPTER_UNEXPECTED` (the project's `adapter.expectedAdapter` names another adapter), and `OPERATION_BUSY` (another adapter is already connected).

Unknown hello fields and unknown capability names are accepted, so newer adapters work with older controllers. A missing capability fails the handshake only when the project requires it.

After `welcome`, the adapter should send its scenario registry (`scenarios`).

Cappy may send its first request immediately after `welcome`, often in the same network read. Adapters must keep reading and processing messages from the moment the socket opens; a message that arrives right behind the welcome must not be dropped.

## Operations

At most one operation is active at a time. Cappy creates an operation ID (`op`), and every message about that operation carries it.

| Operation | Cappy sends | Adapter replies |
| --- | --- | --- |
| Authored scenario | `prepare_scenario` {op, scenario, parameters, presentation?} | `ready`, then after `start`: `started`, `event`*, `completed` or `failed` |
| Freeform recording | `record_start` {op} | `started`, `event`*, then after `stop`: `completed` with `replay` |
| Replay | `prepare_replay` {op, replay, presentation?} | `ready`, then after `start`: `started`, `event`*, `completed` or `failed` |

- `stop` {op} asks a running freeform recording or replay to finish.
- `cancel` {op} aborts the operation in any state, also while the adapter is still preparing it. The adapter should tear down and may stay silent.
- `failed` {op, code, message} reports adapter-side failure at any point, for example `SCENARIO_NOT_FOUND`, `INVALID_PARAMETERS`, or `REPLAY_UNSUPPORTED`. Use `UNSUPPORTED_OPERATION` for an unsupported kind of operation, `REPLAY_CORRUPT` for an unreadable replay handoff or a byte/hash mismatch, and `OPERATION_FAILED` when an operation cannot write its replay. Game-defined failures can keep their own codes.

### Events

```json
{ "type": "event", "op": "op_…", "t": 350, "event": "SPELL_CAST", "durationMs": 120, "payload": { "spell": "fireball" } }
```

`t` is operation-relative monotonic milliseconds, never wall-clock time. Cappy stamps each event with its receipt order (`seq`) and the operation's correlation ID.

With the `frame_exact` capability, `started`, `event`, and `completed` also carry `frame` (see [Frame-exact adapters](#frame-exact-adapters)).

`t` is presented time: what is on screen, which is the recorder's clock. It equals simulation time unless presentation changes the speed. At `timeScale` 0.5 an event 1000 ms into the simulation is sent with `t` 2000. An adapter may add the simulation time to the payload as `simT`.

### Presentation

`prepare_scenario` and `prepare_replay` may carry `presentation`, an object from the capture preset. Cappy defines two keys; any others are the adapter's own:

- `timeScale`: a number from 0.1 to 4 (0.5 is half speed). Advertise the `time_scale` capability to accept it.
- `camera`: a camera name the adapter defines. Advertise `alternate_cameras` to accept it. Fail the operation, for example with code `UNKNOWN_CAMERA`, for a name you do not have.

Cappy checks those capabilities before recording. A replay played with a presentation must be the same simulation; only what is shown, and when, changes.

### Replay payloads

Replay payloads belong to the adapter. Cappy stores and returns them without interpreting them.

- Inline: `{ "kind": "inline", "encoding": "base64", "data": "…", "sha256": "…", "format": "…" }`, up to 1 MiB decoded. Cappy verifies the SHA-256.
- File: `{ "kind": "file", "path": "…", "sha256": "…", "bytes": 123, "format": "…" }`, for larger payloads. Adapter-supplied paths are untrusted and never grant deletion authority.

## Frame-exact adapters

An adapter whose game renders offline at a fixed frame rate (for example Godot's Movie Maker, `--write-movie` with `--fixed-fps`) advertises the `frame_exact` capability and numbers its frames. Cappy's movie recorder requires it (SPEC 12.1).

- The game writes frame n as `frame<n as 8 digits>.png` (`frame00000042.png`) beside the movie file Cappy names, and, if it has audio, `frame.wav` beside it, with frame n's audio starting at sample n * rate / fps.
- `started` carries `frame`: the frame that shows the operation's time zero.
- Each `event` carries `frame`: the frame that first shows it.
- `completed` carries `frame`: the first frame after the operation. The operation's frames are [`started.frame`, `completed.frame`), so an operation of D seconds at F fps is exactly D * F frames, and a loop repeats seamlessly.
- Event `t` stays presented time. On the frame clock, frame k after the start shows time k * 1000 / fps ms, so `t` should be within one frame of the event's frame time; Cappy warns when it is not, because the game's clock then does not follow the rendered frames.
- `CAPPY_FRAME_RATE` tells the adapter the rate Cappy asked for, so it can turn frames into milliseconds.

```json
{ "type": "started", "op": "op_…", "frame": 41 }
{ "type": "event", "op": "op_…", "t": 1166.67, "event": "BOUNCE", "frame": 76 }
{ "type": "completed", "op": "op_…", "frame": 110 }
```

## Scenario registry

```json
{
  "type": "scenarios",
  "scenarios": [
    {
      "id": "boss_intro",
      "name": "Boss intro",
      "parameters": { "difficulty": { "type": "integer", "minimum": 1, "maximum": 3, "default": 2 } },
      "requiredCapabilities": ["scenarios"]
    }
  ]
}
```

Parameter types are `string`, `number`, `integer`, and `boolean`, with optional `required`, `default`, `enum`, `minimum`, and `maximum`. Cappy may request the registry again at any time with `list_scenarios`.

## Liveness

Cappy sends `{ "type": "ping", "nonce": "…" }` every 2 seconds. The adapter must answer `{ "type": "pong", "nonce": "…" }`. If no pong arrives within the liveness timeout, the adapter is treated as unresponsive: the active operation fails (`ADAPTER_UNRESPONSIVE`) and the connection is dropped. The timeout is `timeouts.livenessMs` in the project configuration; by default 6 seconds, or 5 minutes when the movie recorder captures, because an offline frame can take far longer than real time and the adapter answers only between frames.

## Failures

Malformed JSON, schema violations, and messages that do not fit the current operation state fail the active operation with a structured error (`PROTOCOL_INVALID_MESSAGE` or `PROTOCOL_OUT_OF_STATE`). Cappy also tells the adapter with `{ "type": "error", "code", "message", "op"? }`. A `completed` before `started` can never count as success. A disconnect fails the active operation with `ADAPTER_DISCONNECTED`.
