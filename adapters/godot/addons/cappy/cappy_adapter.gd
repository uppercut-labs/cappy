class_name CappyAdapter
extends Node

## Cappy adapter and Autoload. It owns registration, protocol routing and
## the active operation. Games own their replay format and never record video.
## Release exports need explicit opt-in; all connections stay on loopback.

signal connected
signal disconnected

enum LinkState { INERT, CONNECTING, HANDSHAKING, ACTIVE, CLOSED }

# Preloaded, not named by class_name: the game may run before Godot has listed the addon's classes.
const Operation: GDScript = preload("res://addons/cappy/cappy_operation.gd")
const ReplayPayload = preload("res://addons/cappy/cappy_replay_payload.gd")

const PROTOCOL_VERSION: int = 1
const ADAPTER_NAME: String = "cappy-godot"
const ADAPTER_VERSION: String = "2.0.2"
const PARAMETER_NAME_PATTERN: String = "^[A-Za-z_][A-Za-z0-9_]*$"
const PARAMETER_TYPES: Array[String] = ["string", "number", "integer", "boolean"]
const PARAMETER_KEYS: Array[String] = [
	"type", "description", "required", "default", "enum", "minimum", "maximum",
]
const ALLOW_RELEASE_SETTING: String = "cappy/allow_release_builds"
const LOOPBACK_HOSTS: Array[String] = ["127.0.0.1", "localhost", "::1"]
const FRAME_RATE_ENV: String = "CAPPY_FRAME_RATE"
const MOVIE_FPS_SETTING: String = "editor/movie_writer/fps"

## Quit when a controller that launched this game disconnects.
var quit_on_disconnect: bool = true
## Game identity shown in the handshake. Defaults come from project settings.
var game_id: String = ""
var game_name: String = ""
var build: String = ""

var _extra_capabilities: Array[String] = []
var _socket: WebSocketPeer
var _token: String = ""
var _state: LinkState = LinkState.INERT
var _scenarios: Dictionary[String, ScenarioRegistration] = {}
var _scenario_order: Array[String] = []
var _replay_provider: ReplayProvider = null
var _operation: Operation = null
var _frame_rate: int = 0


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	var endpoint: String = OS.get_environment("CAPPY_ENDPOINT")
	_token = OS.get_environment("CAPPY_SESSION_TOKEN")
	if endpoint.is_empty() or _token.is_empty():
		return
	var release_allowed: bool = ProjectSettings.get_setting(ALLOW_RELEASE_SETTING, false) == true
	if not OS.is_debug_build() and not release_allowed:
		push_warning("Cappy: ignoring the controller in a release build (%s is off)"
			% ALLOW_RELEASE_SETTING)
		return
	if not _is_loopback(endpoint):
		push_error("Cappy: refusing non-loopback endpoint %s" % endpoint)
		return
	_frame_rate = _movie_frame_rate()
	if game_name.is_empty():
		game_name = str(ProjectSettings.get_setting("application/config/name", "Godot Game"))
	if game_id.is_empty():
		game_id = _slug(game_name)
	if build.is_empty():
		build = str(ProjectSettings.get_setting("application/config/version", ""))
	_socket = WebSocketPeer.new()
	_socket.inbound_buffer_size = 8 * 1024 * 1024
	_socket.outbound_buffer_size = 8 * 1024 * 1024
	_socket.max_queued_packets = 4096
	var error: Error = _socket.connect_to_url(endpoint)
	if error != OK:
		push_error("Cappy: could not connect to %s (%s)" % [endpoint, error_string(error)])
		_finish()
		return
	_state = LinkState.CONNECTING


func _process(_delta: float) -> void:
	if _socket == null:
		return
	_socket.poll()
	match _socket.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if _state == LinkState.CONNECTING:
				_state = LinkState.HANDSHAKING
				_send_hello()
			# The controller can send its first request in the same read as welcome.
			while _socket != null and _socket.get_available_packet_count() > 0:
				var packet: PackedByteArray = _socket.get_packet()
				if _socket.was_string_packet():
					_receive(packet.get_string_from_utf8())
		WebSocketPeer.STATE_CLOSED:
			_finish()


## True once the handshake with the controller has completed.
func is_active() -> bool:
	return _state == LinkState.ACTIVE


## True when Movie Maker drives the clock and messages carry frame numbers.
func is_frame_exact() -> bool:
	return _frame_rate > 0


## Fixed Movie Maker rate, or 0 for real time.
func frame_rate() -> int:
	return _frame_rate


## Movie Maker writes the frame from main-loop iteration N as file N.
func current_frame() -> int:
	return Engine.get_process_frames()


## Register an authored scenario. Invalid specs report CAPPY_PARAMETER_SPEC_INVALID
## and are not added to the list; an existing valid registration remains intact.
## prepare(operation) sets up and marks ready; start(operation) runs the scenario.
## options may include validate, required_capabilities and metadata.
func register_scenario(
	id: String,
	display_name: String,
	parameters: Dictionary[String, Variant],
	prepare: Callable,
	start: Callable,
	options: Dictionary[String, Variant] = {},
) -> void:
	var problem: String = _parameter_specs_problem(parameters)
	if not problem.is_empty():
		push_error("CAPPY_PARAMETER_SPEC_INVALID: scenario %s: %s" % [id, problem])
		return

	var scenario: ScenarioRegistration = ScenarioRegistration.new()
	scenario.parameters = parameters.duplicate(true)
	scenario.definition = {
		"id": id,
		"name": display_name,
		"parameters": scenario.parameters,
		"requiredCapabilities": options.get("required_capabilities", []),
	}
	if options.has("metadata"):
		scenario.definition["metadata"] = options["metadata"]
	scenario.prepare = prepare
	scenario.start = start
	var validate: Variant = options.get("validate")
	if validate is Callable:
		scenario.validate = validate

	if not _scenarios.has(id):
		_scenario_order.append(id)
	_scenarios[id] = scenario
	if is_active():
		_send_scenarios()


## Declare freeform recording and replay support.
## record_start and record_stop own how game data is stored. replay_prepare reads
## operation.replay_payload and marks ready or fails; replay_start plays it.
func set_replay_provider(
	record_start: Callable,
	record_stop: Callable,
	replay_prepare: Callable,
	replay_start: Callable,
	deterministic: bool = false,
) -> void:
	var provider: ReplayProvider = ReplayProvider.new()
	provider.record_start = record_start
	provider.record_stop = record_stop
	provider.prepare = replay_prepare
	provider.start = replay_start
	provider.deterministic = deterministic
	_replay_provider = provider


## Declare extra capabilities, such as time_scale or alternate_cameras.
func declare_capabilities(names: Array[String]) -> void:
	for capability: String in names:
		if not _extra_capabilities.has(capability):
			_extra_capabilities.append(capability)


func _movie_frame_rate() -> int:
	if Engine.get_write_movie_path().is_empty():
		return 0
	var configured: String = OS.get_environment(FRAME_RATE_ENV)
	if configured.is_valid_int() and int(configured) > 0:
		return int(configured)
	return _integer(ProjectSettings.get_setting(MOVIE_FPS_SETTING, 60))


func _capabilities() -> Array[String]:
	var capabilities: Array[String] = _extra_capabilities.duplicate()
	if not _scenarios.is_empty():
		capabilities.append("scenarios")
	if is_frame_exact() and not capabilities.has("frame_exact"):
		capabilities.append("frame_exact")
	if _replay_provider != null:
		capabilities.append("freeform_recording")
		capabilities.append("replay")
		if _replay_provider.deterministic:
			capabilities.append("deterministic_replay")
	return capabilities


func _send_hello() -> void:
	var hello: Dictionary = {
		"type": "hello",
		"protocol": {"min": PROTOCOL_VERSION, "max": PROTOCOL_VERSION},
		"token": _token,
		"adapter": {"name": ADAPTER_NAME, "version": ADAPTER_VERSION},
		"game": {"id": game_id, "name": game_name},
		"capabilities": _capabilities(),
	}
	if not build.is_empty():
		hello["build"] = build
	_send(hello)


func _send_scenarios() -> void:
	var definitions: Array[Dictionary] = []
	for id: String in _scenario_order:
		definitions.append(_scenarios[id].definition)
	_send({"type": "scenarios", "scenarios": definitions})


func _send(message: Dictionary) -> void:
	if _socket != null and _socket.get_ready_state() == WebSocketPeer.STATE_OPEN:
		_socket.send_text(JSON.stringify(message))


func _receive(text: String) -> void:
	var parsed: Variant = JSON.parse_string(text)
	if not parsed is Dictionary:
		return
	var message: Dictionary = parsed
	var wire_type: Variant = message.get("type")
	if not wire_type is String:
		return
	var type: String = wire_type
	if _state == LinkState.HANDSHAKING:
		if type == "welcome":
			_state = LinkState.ACTIVE
			_send_scenarios()
			connected.emit()
		elif type == "reject":
			push_error("Cappy rejected the connection: %s" % message.get("message", ""))
			_socket.close()
		return
	match type:
		"ping":
			_send({"type": "pong", "nonce": message.get("nonce", "")})
		"list_scenarios":
			_send_scenarios()
		"prepare_scenario":
			_prepare_scenario(message)
		"record_start":
			_record_start(message)
		"prepare_replay":
			_prepare_replay(message)
		"start":
			_start(str(message.get("op", "")))
		"stop":
			_stop(str(message.get("op", "")))
		"cancel":
			_cancel(str(message.get("op", "")))
		"error":
			push_warning("Cappy reported a protocol error: %s" % message.get("message", ""))


func _refuse(op: String, code: String, reason: String) -> void:
	_send({"type": "failed", "op": op, "code": code, "message": reason.left(2000)})


func _begin(op: String, kind: String) -> Operation:
	if _operation != null and not _operation.done:
		_refuse(op, "OPERATION_BUSY", "another operation is active")
		return null
	var operation: Operation = Operation.new(op, kind)
	operation.message_ready.connect(_send)
	operation.finished.connect(_release, CONNECT_ONE_SHOT)
	_operation = operation
	return operation


func _prepare_scenario(message: Dictionary) -> void:
	var op: String = str(message.get("op", ""))
	var id: String = str(message.get("scenario", ""))
	if not _scenarios.has(id):
		_refuse(op, "SCENARIO_NOT_FOUND", "unknown scenario \"%s\"" % id)
		return
	var scenario: ScenarioRegistration = _scenarios[id]
	var resolved: Dictionary = _resolve_parameters(
		scenario.parameters,
		message.get("parameters", {}),
	)
	if resolved.has("error"):
		_refuse(op, "INVALID_PARAMETERS", str(resolved["error"]))
		return
	var values: Dictionary[String, Variant] = resolved["values"]
	if scenario.validate.is_valid():
		var problem: String = str(scenario.validate.call(values))
		if not problem.is_empty():
			_refuse(op, "INVALID_PARAMETERS", problem)
			return
	var operation: Operation = _begin(op, "scenario")
	if operation == null:
		return
	operation.configure_scenario(id, values, _object(message.get("presentation")))
	scenario.prepare.call(operation)


func _record_start(message: Dictionary) -> void:
	var op: String = str(message.get("op", ""))
	if _replay_provider == null:
		_refuse(op, "UNSUPPORTED_OPERATION", "this game does not support freeform recording")
		return
	var operation: Operation = _begin(op, "freeform")
	if operation == null:
		return
	operation.begin_running(_frame_rate)
	_replay_provider.record_start.call(operation)


func _prepare_replay(message: Dictionary) -> void:
	var op: String = str(message.get("op", ""))
	if _replay_provider == null:
		_refuse(op, "REPLAY_UNSUPPORTED", "this game does not support replay")
		return
	var handoff: Dictionary = _dictionary(message.get("replay"))
	var replay: ReplayPayload.ReadResult = ReplayPayload.read(handoff)
	if not replay.error_code.is_empty():
		_refuse(op, replay.error_code, replay.problem)
		return
	var operation: Operation = _begin(op, "replay")
	if operation == null:
		return
	operation.configure_replay(
		replay.bytes,
		str(handoff.get("format", "")),
		_object(message.get("presentation")),
	)
	_replay_provider.prepare.call(operation)


func _start(op: String) -> void:
	var operation: Operation = _operation
	if operation == null or operation.id != op or not operation.is_ready_to_start():
		return
	# Announce started before invoking game code, so its events come after it.
	operation.begin_running(_frame_rate)
	if operation.kind == "scenario":
		_scenarios[operation.scenario_id].start.call(operation)
	elif _replay_provider != null:
		_replay_provider.start.call(operation)


func _stop(op: String) -> void:
	var operation: Operation = _operation
	if operation == null or operation.id != op or operation.done:
		return
	if operation.kind == "freeform" and _replay_provider != null:
		_replay_provider.record_stop.call(operation)
	else:
		operation.request_stop()


func _cancel(op: String) -> void:
	if _operation != null and _operation.id == op:
		_operation.cancel_operation()


func _release(operation: Operation) -> void:
	if _operation == operation:
		_operation = null


func _parameter_specs_problem(parameters: Dictionary) -> String:
	var name_pattern: RegEx = RegEx.create_from_string(PARAMETER_NAME_PATTERN)
	for key: Variant in parameters:
		if (not key is String and not key is StringName) or name_pattern.search(str(key)) == null:
			return "invalid parameter name %s" % str(key)
		var candidate: Variant = parameters[key]
		if not candidate is Dictionary:
			return "parameter %s must be an object" % str(key)
		var problem: String = _parameter_spec_problem(_dictionary(candidate))
		if not problem.is_empty():
			return "parameter %s %s" % [key, problem]
	return ""


func _parameter_spec_problem(spec: Dictionary) -> String:
	var type: String = str(spec.get("type", ""))
	if not type in PARAMETER_TYPES:
		return "needs a valid type"
	for key: Variant in spec:
		if not key in PARAMETER_KEYS:
			return "has unknown key %s" % str(key)
	var description: Variant = spec.get("description", "")
	if not (description is String or description is StringName):
		return "needs a string description"
	if spec.has("required") and not spec["required"] is bool:
		return "needs a boolean required flag"
	for bound: String in ["minimum", "maximum"]:
		if spec.has(bound) and (type not in ["integer", "number"] or not _is_number(spec[bound])):
			return "needs a numeric %s on a numeric type" % bound
	if spec.has("minimum") and spec.has("maximum"):
		if _number(spec["minimum"]) > _number(spec["maximum"]):
			return "has a minimum above its maximum"
	if spec.has("enum"):
		var choices: Variant = spec["enum"]
		if not choices is Array:
			return "needs an array of enum values"
		var allowed: Array = choices
		if allowed.is_empty():
			return "needs at least one enum value"
		for choice: Variant in allowed:
			if not (choice is String or _is_number(choice)) or not _matches_type(choice, type):
				return "has an enum value that does not fit its type"
	if spec.has("default"):
		var problem: String = _parameter_value_problem(spec["default"], spec)
		if not problem.is_empty():
			return "has an invalid default: " + problem
	return ""


func _resolve_parameters(specs: Dictionary, raw: Variant) -> Dictionary:
	if not raw is Dictionary:
		return {"error": "parameters must be an object"}
	var provided: Dictionary = raw
	var values: Dictionary[String, Variant] = {}
	for name: Variant in provided:
		if not specs.has(name):
			return {"error": "unknown parameter \"%s\"" % name}
	for name: Variant in specs:
		var spec: Dictionary = _dictionary(specs[name])
		if not provided.has(name):
			if spec.has("default"):
				values[name] = spec["default"]
			elif spec.get("required", false) == true:
				return {"error": "missing parameter \"%s\"" % name}
			continue
		var value: Variant = provided[name]
		var problem: String = _parameter_value_problem(value, spec)
		if not problem.is_empty():
			return {"error": "parameter \"%s\" %s" % [name, problem]}
		match str(spec["type"]):
			"integer":
				value = _integer(value)
			"number":
				value = _number(value)
		values[name] = value
	return {"values": values}


func _parameter_value_problem(value: Variant, spec: Dictionary) -> String:
	var type: String = str(spec["type"])
	if not _matches_type(value, type):
		return "must be of type %s" % type
	if spec.has("enum") and not value in spec["enum"]:
		return "is not an allowed value"
	if spec.has("minimum") and _number(value) < _number(spec["minimum"]):
		return "is below its minimum"
	if spec.has("maximum") and _number(value) > _number(spec["maximum"]):
		return "is above its maximum"
	return ""


func _matches_type(value: Variant, type: String) -> bool:
	match type:
		"integer":
			if value is int:
				return true
			var number: float = _number(value)
			return (
				is_finite(number) and number == floorf(number)
				and number >= -9223372036854775808.0 and number < 9223372036854775808.0
			)
		"number":
			return _is_number(value)
		"boolean":
			return value is bool
		"string":
			return value is String or value is StringName
	return false


func _is_number(value: Variant) -> bool:
	return is_finite(_number(value))


func _number(value: Variant) -> float:
	if value is float:
		return value
	if value is int:
		var integer: int = value
		return float(integer)
	return NAN


func _integer(value: Variant) -> int:
	if value is int:
		return value
	if value is float:
		var number: float = value
		return int(number)
	return 0


func _dictionary(value: Variant) -> Dictionary:
	if value is Dictionary:
		return value
	return {}


## A JSON object from the controller, with the String keys the operation declares.
func _object(value: Variant) -> Dictionary[String, Variant]:
	var object: Dictionary[String, Variant] = {}
	object.assign(_dictionary(value))
	return object


## The endpoint's host must be exactly a loopback host, with no userinfo.
func _is_loopback(endpoint: String) -> bool:
	if not endpoint.begins_with("ws://"):
		return false
	var authority: String = endpoint.substr(5).get_slice("/", 0)
	if authority.contains("@"):
		return false
	var host: String = ""
	if authority.begins_with("["):
		var close: int = authority.find("]")
		if close < 0:
			return false
		host = authority.substr(1, close - 1)
		authority = authority.substr(close + 1)
	else:
		host = authority.get_slice(":", 0)
		authority = authority.substr(host.length())
	if not authority.begins_with(":") or not authority.substr(1).is_valid_int():
		return false
	return host in LOOPBACK_HOSTS


func _slug(text: String) -> String:
	var slug: String = ""
	for character: String in text.to_lower():
		slug += character if character in "abcdefghijklmnopqrstuvwxyz0123456789" else "-"
	while slug.contains("--"):
		slug = slug.replace("--", "-")
	return slug.trim_prefix("-").trim_suffix("-")


func _finish() -> void:
	if _state == LinkState.CLOSED:
		return
	var was_launched: bool = _state != LinkState.INERT
	_state = LinkState.CLOSED
	_socket = null
	if _operation != null:
		_operation.cancel_operation()
	_operation = null
	disconnected.emit()
	if was_launched and quit_on_disconnect:
		get_tree().quit()


class ScenarioRegistration:
	var definition: Dictionary = {}
	var parameters: Dictionary = {}
	var prepare: Callable
	var start: Callable
	var validate: Callable


class ReplayProvider:
	var record_start: Callable
	var record_stop: Callable
	var prepare: Callable
	var start: Callable
	var deterministic: bool = false
