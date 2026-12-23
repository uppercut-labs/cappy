class_name CappyOperation
extends RefCounted

## One authored scenario, freeform recording or replay. The operation owns
## its state, clock, timeline and completion. The adapter transports its events.

## Tear down and stay quiet when the controller cancels.
signal cancelled
## Finish early when the controller asks a running replay or scenario to stop.
signal stop_requested
## Adapter transport only. The typed protocol message is ready to send.
signal message_ready(message: Dictionary)
## Adapter lifetime only. The active operation can be released.
signal finished(operation: CappyOperation)

enum OperationState { PREPARING, READY, RUNNING }

const UNDRAWN_MESSAGE: String = (
	"Godot skipped drawing %d of the operation's %d frames, so the movie repeats old pictures. "
	+ "Keep the game's window on the screen and not minimized while it renders"
)
const ReplayPayload = preload("res://addons/cappy/cappy_replay_payload.gd")

## Operation ID assigned by the controller.
var id: String
## "scenario", "freeform", or "replay".
var kind: String
var scenario_id: String = ""
## Validated scenario parameters with defaults applied.
var parameters: Dictionary[String, Variant] = {}
## Capture preset options such as timeScale and camera, applied by the game.
var presentation: Dictionary[String, Variant] = {}
## The game-owned payload recorded earlier, byte for byte.
var replay_payload: PackedByteArray = PackedByteArray()
var replay_format: String = ""
## True once the operation completed, failed, or was canceled.
var done: bool = false

var _state: OperationState = OperationState.PREPARING
var _started_msec: int = 0
var _started_frame: int = 0
var _started_drawn: int = 0
var _frame_rate: int = 0


func _init(operation_id: String, operation_kind: String) -> void:
	id = operation_id
	kind = operation_kind


## Report that a scenario or replay is prepared and ready to start.
func mark_ready() -> void:
	if done or _state != OperationState.PREPARING:
		return
	_state = OperationState.READY
	message_ready.emit({"type": "ready", "op": id})


## Presentation time scale: 1 when the preset did not supply a positive number.
func time_scale() -> float:
	var value: Variant = presentation.get("timeScale", 1.0)
	if value is float:
		var rate: float = value
		if rate > 0.0:
			return rate
	if value is int:
		var rate: int = value
		if rate > 0:
			return float(rate)
	return 1.0


## Emit an event at operation-relative simulation milliseconds. Cappy receives
## presented time; at other speeds the original time rides in payload.simT.
func event(
	name: String,
	t_msec: float,
	payload: Variant = null,
	duration_msec: float = -1.0,
) -> void:
	if done:
		return
	var scale: float = time_scale()
	var message: Dictionary = {"type": "event", "op": id, "t": maxf(t_msec, 0.0) / scale}
	message["event"] = name
	if duration_msec >= 0.0:
		message["durationMs"] = duration_msec / scale
	if scale != 1.0 and (payload == null or payload is Dictionary):
		var with_sim: Dictionary = {}
		if payload is Dictionary:
			var original: Dictionary = payload
			with_sim = original.duplicate()
		with_sim["simT"] = t_msec
		payload = with_sim
	if payload != null:
		message["payload"] = payload
	if is_frame_exact():
		message["frame"] = Engine.get_process_frames()
	message_ready.emit(message)


## True when Movie Maker drives this operation's clock.
func is_frame_exact() -> bool:
	return _frame_rate > 0


## Number of frames drawn since the operation started; 0 on its first frame.
func elapsed_frames() -> int:
	return Engine.get_process_frames() - _started_frame


## Simulation milliseconds since the operation started, adjusted for time scale.
func elapsed_msec() -> float:
	if is_frame_exact():
		return float(elapsed_frames()) * 1000.0 / float(_frame_rate) * time_scale()
	return float(Time.get_ticks_msec() - _started_msec) * time_scale()


## Finish successfully. A freeform recording passes its replay payload here.
## result is any JSON object, so it takes a plain Dictionary: Godot would reject a typed one
## before this runs, and Cappy would wait on an operation that never ends.
func complete(
	result: Dictionary = {},
	replay: PackedByteArray = PackedByteArray(),
	format: String = "",
) -> void:
	if done:
		return
	var message: Dictionary = {"type": "completed", "op": id}
	if is_frame_exact():
		var undrawn: int = _undrawn_frames()
		if undrawn > 0:
			fail("MOVIE_FRAMES_NOT_DRAWN", UNDRAWN_MESSAGE % [undrawn, elapsed_frames()])
			return
		# The first frame after the operation: it covered frames [started, this).
		message["frame"] = Engine.get_process_frames()
	if not result.is_empty():
		message["result"] = result
	if not replay.is_empty():
		var handoff: ReplayPayload.WriteResult = ReplayPayload.write(id, replay, format)
		if not handoff.problem.is_empty():
			fail("OPERATION_FAILED", handoff.problem)
			return
		message["replay"] = handoff.handoff
	_end_with_message(message)


## Report failure with a machine-readable code and a human message.
func fail(code: String, message: String) -> void:
	if done:
		return
	_end_with_message({"type": "failed", "op": id, "code": code, "message": message.left(2000)})


## Adapter commands below. These are not game-facing callbacks.
func configure_scenario(
	scenario: String,
	values: Dictionary[String, Variant],
	view: Dictionary[String, Variant],
) -> void:
	scenario_id = scenario
	parameters = values
	presentation = view


func configure_replay(
	payload: PackedByteArray,
	format: String,
	view: Dictionary[String, Variant],
) -> void:
	replay_payload = payload
	replay_format = format
	presentation = view


func is_ready_to_start() -> bool:
	return not done and _state == OperationState.READY


func begin_running(movie_rate: int) -> void:
	if done or _state == OperationState.RUNNING:
		return
	_state = OperationState.RUNNING
	_started_msec = Time.get_ticks_msec()
	_started_frame = Engine.get_process_frames()
	_started_drawn = Engine.get_frames_drawn()
	_frame_rate = movie_rate
	var message: Dictionary = {"type": "started", "op": id}
	if is_frame_exact():
		message["frame"] = _started_frame
	message_ready.emit(message)


## Frames of this operation that Godot did not draw, for example because macOS hid the window.
## Movie Maker writes the last picture again for each of them. A game in low-processor mode, or
## one that turned the render loop off, skips frames on purpose.
func _undrawn_frames() -> int:
	if OS.low_processor_usage_mode or not RenderingServer.render_loop_enabled:
		return 0
	return maxi(elapsed_frames() - (Engine.get_frames_drawn() - _started_drawn), 0)


func request_stop() -> void:
	if not done:
		stop_requested.emit()


func cancel_operation() -> void:
	if not done:
		done = true
		finished.emit(self)
		cancelled.emit()


func _end_with_message(message: Dictionary) -> void:
	done = true
	message_ready.emit(message)
	finished.emit(self)
