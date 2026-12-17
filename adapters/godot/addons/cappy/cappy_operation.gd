extends RefCounted

## One Cappy operation: an authored scenario, a freeform recording, or a
## replay. The game reports progress through this object; the adapter turns
## those calls into protocol messages.

## Emitted when the controller cancels the operation. Tear down and stay quiet.
signal cancelled
## Emitted when the controller asks a running replay or scenario to finish early.
signal stop_requested

## Operation ID assigned by the controller.
var id: String
## "scenario", "freeform", or "replay".
var kind: String
var scenario_id := ""
## Validated scenario parameters with defaults applied.
var parameters: Dictionary = {}
## Presentation options from the capture preset, when any: `timeScale`
## (0.5 is half speed) and `camera`, plus any the game defines. The game
## applies them; `event()` reports times as presented (see `time_scale()`).
var presentation: Dictionary = {}
## For replays: the adapter-owned payload recorded earlier, byte for byte.
var replay_payload := PackedByteArray()
var replay_format := ""
## True once the operation completed, failed, or was cancelled.
var done := false

var _adapter: Object
var _state := "preparing"
var _started_msec := 0
var _started_frame := 0
## The Movie Maker frame rate when the adapter is frame-exact, else 0.
var _frame_rate := 0


func _init(adapter: Object, operation_id: String, operation_kind: String) -> void:
	_adapter = adapter
	id = operation_id
	kind = operation_kind


## Report that a scenario or replay is prepared and ready to start.
func mark_ready() -> void:
	if done or _state != "preparing":
		return
	_state = "ready"
	_adapter.call("_send", {"type": "ready", "op": id})


## The presentation's time scale: `presentation.timeScale` when it is a
## positive number, otherwise 1 (real time).
func time_scale() -> float:
	var value: Variant = presentation.get("timeScale", 1.0)
	if (typeof(value) == TYPE_FLOAT or typeof(value) == TYPE_INT) and float(value) > 0.0:
		return float(value)
	return 1.0


## Emit a semantic timeline event. `t_msec` is operation-relative simulation
## time; deterministic games should derive it from their simulation clock.
## Cappy expects presented time (what is on screen), so at a time scale
## other than 1 the event is sent at `t_msec / time_scale()`, and its
## simulation time rides along in the payload as `simT`.
func event(name: String, t_msec: float, payload: Variant = null, duration_msec: float = -1.0) -> void:
	if done:
		return
	var scale := time_scale()
	var message := {"type": "event", "op": id, "t": maxf(t_msec, 0.0) / scale, "event": name}
	if duration_msec >= 0.0:
		message["durationMs"] = duration_msec / scale
	if scale != 1.0 and (payload == null or typeof(payload) == TYPE_DICTIONARY):
		var with_sim: Dictionary = {} if payload == null else (payload as Dictionary).duplicate()
		with_sim["simT"] = t_msec
		payload = with_sim
	if payload != null:
		message["payload"] = payload
	if is_frame_exact():
		message["frame"] = Engine.get_process_frames()
	_adapter.call("_send", message)


## True when the game renders offline with Movie Maker: the operation's clock
## counts rendered frames, and messages carry frame numbers.
func is_frame_exact() -> bool:
	return _frame_rate > 0


## Frames rendered since the operation started; 0 on the frame that shows its start.
func elapsed_frames() -> int:
	return Engine.get_process_frames() - _started_frame


## Simulation milliseconds since the operation started, times the time scale,
## for games without a simulation clock of their own. Frame-exact operations
## count rendered frames (frames x 1000 / frame rate); others use wall-clock time.
func elapsed_msec() -> float:
	if is_frame_exact():
		return float(elapsed_frames()) * 1000.0 / float(_frame_rate) * time_scale()
	return float(Time.get_ticks_msec() - _started_msec) * time_scale()


## Finish successfully. A freeform recording passes its replay payload here.
func complete(result: Dictionary = {}, replay: PackedByteArray = PackedByteArray(), format := "") -> void:
	if done:
		return
	done = true
	var message := {"type": "completed", "op": id}
	if is_frame_exact():
		# The first frame after the operation: it covered frames [started, this).
		message["frame"] = Engine.get_process_frames()
	if not result.is_empty():
		message["result"] = result
	if not replay.is_empty():
		message["replay"] = _adapter.call("_replay_handoff", id, replay, format)
	_adapter.call("_send", message)
	_adapter.call("_release", self)


## Report failure with a machine-readable code and a human message.
func fail(code: String, message: String) -> void:
	if done:
		return
	done = true
	_adapter.call("_send", {"type": "failed", "op": id, "code": code, "message": message})
	_adapter.call("_release", self)
