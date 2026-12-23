# Cappy Godot adapter

A Godot 4.x addon that connects a game to Cappy. It implements the [adapter protocol](../../docs/protocol.md): handshake, capabilities, scenario registration, timeline events, freeform recording, and replay. The game never talks to a recorder or media tools; Cappy handles capture.

## Install

Run from the Godot project directory after installing Cappy, or pass the directory containing `project.godot`:

```bash
npm install --save-dev @uppercut-labs/cappy
npx cappy addon install
# From another directory: npx cappy addon install ./path-to-godot-project
```

This copies the bundled addon to `addons/cappy/` and locks its version and file SHA-256s in `addons/cappy.lock.json`. Run it again after upgrading Cappy. It replaces Cappy's own files, preserves other files, and writes nothing when the addon is already current. Commit the lock with the addon. Leave the addon unmodified.

Enable **Cappy** under Project Settings > Plugins, or add the autoload yourself:

```ini
[autoload]
Cappy="*res://addons/cappy/cappy_adapter.gd"
```

`cappy doctor` warns about old versions or files that differ from the lock. Cappy also warns at the handshake when a running game reports an old addon; it does not refuse the session. Local MCP exposes the same install as `cappy_addon_install`, with an optional path inside the configured project.

The adapter is inert unless Cappy launched the game (`CAPPY_ENDPOINT` and `CAPPY_SESSION_TOKEN` are set). When Cappy disconnects, a game it launched quits; set `Cappy.quit_on_disconnect = false` to keep running.

Release exports stay inert even when those variables are set, so a shipped game cannot be driven by anyone who sets them. To capture a release export, set the project setting `cappy/allow_release_builds` to `true` for that build only. The simplest way is an `override.cfg` next to the exported executable, which Godot reads at startup:

```ini
[cappy]

allow_release_builds=true
```

The adapter also refuses any endpoint that is not on loopback.

## Classes and types

The addon declares two global classes, `CappyAdapter` (the `Cappy` autoload) and `CappyOperation` (one scenario, recording or replay), so game code can name them as types without loading the addon's scripts. Godot learns global class names when it imports the project. After installing or upgrading the addon, open the project in the editor once, or run this before a launch that has no editor, such as in CI:

```bash
godot --headless --path ./path-to-godot-project --import
```

The public methods have written types. Where a method or property takes a JSON object with named keys, the type is `Dictionary[String, Variant]`: the `parameters` and `options` of `register_scenario`, and an operation's `parameters` and `presentation`. `declare_capabilities` takes an `Array[String]`. `op.complete()` takes any `Dictionary` as its result, and `op.event()` any value as its payload.

Godot converts a `{...}` or `[...]` literal to these types when it knows the type of the object being called, as it does for `Cappy` and for a variable typed `CappyOperation`. A value built earlier in a plain `Dictionary` or `Array`, or any literal passed through `call()` or through a variable without a static type, is refused with a script error such as:

```text
SCRIPT ERROR: Invalid type in function 'register_scenario' in base 'Node (CappyAdapter)'. The dictionary of argument 3 (Dictionary) does not have the same element type as the expected typed dictionary argument.
```

A refused `register_scenario` leaves the scenario unregistered, so Cappy does not list it.

## Register a scenario

```gdscript
func _ready() -> void:
	Cappy.register_scenario(
		"boss_intro", "Boss intro",
		{"difficulty": {"type": "integer", "minimum": 1, "maximum": 3, "default": 2}},
		_prepare_boss, _start_boss,
		{"validate": _validate_boss})

func _validate_boss(parameters: Dictionary[String, Variant]) -> String:
	return ""  # A non-empty string rejects the parameters.

func _prepare_boss(op: CappyOperation) -> void:
	# Build the scene for op.parameters, then:
	op.mark_ready()

func _start_boss(op: CappyOperation) -> void:
	op.event("BOSS_APPEAR", 0.0)
	# ... later, from gameplay:
	op.event("SPELL_CAST", tick * 1000.0 / 60.0, {"spell": "fireball"})
	op.complete({"result": "win"})  # or op.fail("CODE", "why")
```

Parameters are validated against their specs (type, enum, range, required) before `prepare` runs, with defaults applied. If a parameter spec itself is invalid, registration is skipped and Godot logs `CAPPY_PARAMETER_SPEC_INVALID` in debug and release builds. Event times are operation-relative milliseconds; deterministic games should derive them from their simulation tick.

## Freeform recording and replay

```gdscript
Cappy.set_replay_provider(_record_start, _record_stop, _replay_prepare, _replay_start, true)
```

- `_record_start(op)`: start recording your own replay data.
- `_record_stop(op)`: call `op.complete(result, payload_bytes, "your-format")`.
- `_replay_prepare(op)`: decode `op.replay_payload` (the exact bytes you recorded), then `op.mark_ready()` or `op.fail(...)`.
- `_replay_start(op)`: play it back, emit events, and `op.complete()`.

The last argument declares `deterministic_replay`. Cappy stores the payload byte-for-byte and never interprets it. `op.cancelled` fires if Cappy cancels; `op.stop_requested` fires when a running replay should end early.

## Presentation: slow motion and cameras

Scenarios and replays receive the capture preset's `op.presentation`, for example `{"timeScale": 0.5, "camera": "close"}`. The game applies it, and declares that it can:

```gdscript
Cappy.declare_capabilities(["time_scale", "alternate_cameras"])

func _replay_prepare(op: CappyOperation) -> void:
	Engine.time_scale = op.time_scale()   # 1.0 unless presentation.timeScale is set
	# ...switch to op.presentation.get("camera", "default"), or op.fail("UNKNOWN_CAMERA", ...)
	op.mark_ready()
```

Keep passing simulation time to `op.event()`. Cappy's timeline needs presented time, meaning what is on screen, so at a time scale other than 1 the addon sends `t / time_scale()` and adds `simT` (the simulation time) to a dictionary payload. `op.elapsed_msec()` returns simulation time as well. Put the time scale back to 1 when the operation ends.

## Movie Maker: frame-exact capture

With a capture preset whose recorder is `movie`, Godot renders offline with Movie Maker and Cappy builds the master from exactly the operation's frames. The preset's `launchArgs` start Movie Maker:

```json
"game": { "command": "godot", "args": ["--path", "/absolute/path/to/my-game"] },
"presets": {
  "background": {
    "recorder": { "kind": "movie", "fps": 30, "launchArgs": ["--write-movie", "{movieFile}", "--fixed-fps", "{fps}"] },
    "check": { "sound": false }
  }
}
```

`"check": { "sound": false }` is for a scene without sound. Leave it out when the capture should have some: Cappy then fails a silent master.

Movie Maker needs a real renderer, so do not pass `--headless`. Keep the game's window on the screen and not minimized while it renders. Godot doesn't draw a window that the system hides, and Movie Maker then writes the last picture again. The addon notices this and fails the operation with `MOVIE_FRAMES_NOT_DRAWN`. On macOS a borderless window placed off-screen is hidden in this way, while one with a title bar always keeps an edge on the screen. Godot puts engine arguments before `--`, and Cappy inserts `launchArgs` there.

When `Engine.get_write_movie_path()` is set, the addon is frame-exact. It advertises `frame_exact` and stamps `started`, every `op.event()`, and `op.complete()` with the current Movie Maker frame. The operation covers the frames from the one on which it started up to, but not including, the one on which it completed. `Cappy.frame_rate()` is the rate (`CAPPY_FRAME_RATE` from Cappy, otherwise the `editor/movie_writer/fps` setting), `Cappy.current_frame()` is the frame being produced, and `op.elapsed_frames()` counts frames since the start. `op.elapsed_msec()` counts rendered frames (frames x 1000 / rate) instead of wall-clock time, so games that time their events with it stay exact. Games that time events by their physics tick, like the demo, already are.

Frame numbering, measured with Godot 4.7.2 (Windows, Forward+ on Vulkan, at 30 and 60 fps): Movie Maker writes the frame drawn at the end of main-loop iteration N as `frame<N as 8 digits>.png`, starting at 0 with the first iteration. Throughout iteration N, in `_physics_process` and `_process` alike, `Engine.get_process_frames()` is N, and `Engine.get_frames_drawn()` read in `_process` is N too (it counts up once the frame is drawn). So the frame on which the addon handles Cappy's `start` shows the game's state right after the scenario's start callback, and frame N + k shows k frames of simulation later. Engine command-line arguments such as `--fixed-fps` do not appear in `OS.get_cmdline_args()`, which is why Cappy passes the rate in `CAPPY_FRAME_RATE`. Movie Maker also writes `frame.wav` (48 kHz, 1600 samples per frame at 30 fps), which Cappy trims to the same frames.

Determinism: the operation's frames depend only on what the game draws from the start frame on. Two renders of the demo's `orb_launch` started on different Movie Maker frames (4 and 5) produced identical per-frame hashes and byte-identical masters. Anything that reads the wall clock, unseeded randomness, or work that finishes on another thread can still differ from run to run.

## Upgrading game code from the 1.x addon

Cappy 2.0.0 changes the addon's interface. Run `cappy addon install` again, then check the following. A game that only passes literals to `Cappy` and to typed operations needs no change.

**Pass typed dictionaries and arrays.** A dictionary or array built in a variable needs a declared type:

```gdscript
# 1.x
var specs: Dictionary = {}
specs["difficulty"] = {"type": "integer", "default": 2}
var names: Array = ["time_scale"]

# 2.0
var specs: Dictionary[String, Variant] = {}
specs["difficulty"] = {"type": "integer", "default": 2}
var names: Array[String] = ["time_scale"]

Cappy.register_scenario("boss_intro", "Boss intro", specs, _prepare_boss, _start_boss)
Cappy.declare_capabilities(names)
```

To convert a dictionary you already have, copy it into a typed one with `specs.assign(untyped)`.

**Do the same for calls Godot cannot check in advance.** Code that reaches the addon through `call()`, or through a variable typed `Node` or `RefCounted`, cannot pass a literal to a typed parameter:

```gdscript
# 1.x
cappy.call("register_scenario", "shot", "Shot", {"take": {"type": "integer"}}, _prepare, _start)

# 2.0
var specs: Dictionary[String, Variant] = {"take": {"type": "integer"}}
cappy.call("register_scenario", "shot", "Shot", specs, _prepare, _start)
```

Typing the variable as `CappyAdapter` or `CappyOperation` and calling the method directly also works, because Godot then knows which type to convert the literal to.

**Type values you assign to an operation.** Reading `op.parameters` and `op.presentation` is unchanged, including into a plain `Dictionary`. Code that assigns them, such as a game's own test that builds an operation, needs a `Dictionary[String, Variant]`.

**In a test that builds an operation itself, listen to its signal.** Since 1.1.0 an operation no longer gets the adapter. It takes an id and a kind, and reports every message through `message_ready`:

```gdscript
# 1.0
var op := CappyOperation.new(stub_adapter, "op_1", "scenario")

# 2.0
var messages: Array[Dictionary] = []
var op := CappyOperation.new("op_1", "scenario")
op.message_ready.connect(func(message: Dictionary) -> void: messages.append(message))
```

**Replace the preloads if you like.** These lines keep working, and are still the way to name the types in a project that must run before Godot has imported it:

```gdscript
# 1.x
const CappyOperation := preload("res://addons/cappy/cappy_operation.gd")

# 2.0: delete the line; CappyOperation is a global class.
func _prepare_boss(op: CappyOperation) -> void:
	op.mark_ready()
```

Godot warns (`shadowed_global_identifier`) about a constant named like a global class. A project that treats that warning as an error must delete the lines. A project with its own class named `CappyAdapter` or `CappyOperation` must rename it.

## Demo

`fixtures/godot-demo` is the acceptance fixture: a deterministic orb-launch scenario with a validation hook, and a runner whose jumps are recorded and replayed exactly. Assemble a runnable copy with the addon included:

```bash
npm run godot:demo
```

That writes `.godot-demo/` (ignored by Git). Point `game.command` at `godot` and `game.args` at `["--headless", "--path", "<absolute path to .godot-demo>"]`, or drop `--headless` to watch it.

The demo also supports presentation (`timeScale`, and the cameras `default` and `close`) and a second-build variant: the user argument `--variant=b`, after `--`.
