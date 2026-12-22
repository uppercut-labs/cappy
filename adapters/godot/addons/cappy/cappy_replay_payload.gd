extends RefCounted

## The protocol v1 replay handoff. The recorder and game never share file ownership.

const MAX_INLINE_REPLAY_BYTES: int = 1024 * 1024
const DIRECTORY: String = "user://cappy-replays"
const OPERATION_PATTERN: String = "^[A-Za-z0-9_-]{1,64}$"


static func read(handoff: Dictionary) -> ReadResult:
	var result: ReadResult = ReadResult.new()
	match str(handoff.get("kind", "")):
		"inline":
			result.bytes = Marshalls.base64_to_raw(str(handoff.get("data", "")))
		"file":
			var path: String = str(handoff.get("path", ""))
			var file: FileAccess = FileAccess.open(path, FileAccess.READ)
			if file == null:
				return _read_failure("REPLAY_CORRUPT", "cannot open replay payload: %s"
					% error_string(FileAccess.get_open_error()))
			var length: int = file.get_length()
			if length != handoff.get("bytes", -1):
				file.close()
				return _read_failure("REPLAY_CORRUPT", "replay payload size changed")
			result.bytes = file.get_buffer(length)
			file.close()
			if result.bytes.size() != length:
				return _read_failure("REPLAY_CORRUPT", "could not read the full replay payload")
		_:
			return _read_failure("REPLAY_UNSUPPORTED", "unsupported replay handoff kind")
	if _sha256(result.bytes) != str(handoff.get("sha256", "")):
		return _read_failure("REPLAY_CORRUPT", "replay payload does not match its SHA-256")
	return result


static func write(op: String, payload: PackedByteArray, format: String) -> WriteResult:
	var result: WriteResult = WriteResult.new()
	var handoff: Dictionary = {"sha256": _sha256(payload)}
	if payload.size() <= MAX_INLINE_REPLAY_BYTES:
		handoff["kind"] = "inline"
		handoff["encoding"] = "base64"
		handoff["data"] = Marshalls.raw_to_base64(payload)
	else:
		var op_pattern: RegEx = RegEx.create_from_string(OPERATION_PATTERN)
		if op_pattern.search(op) == null:
			result.problem = "invalid operation ID for a replay payload"
			return result
		var create_error: Error = DirAccess.make_dir_recursive_absolute(DIRECTORY)
		if create_error != OK:
			result.problem = "cannot create replay folder: %s" % error_string(create_error)
			return result

		var file_path: String = DIRECTORY.path_join("%s.bin" % op)
		var file: FileAccess = FileAccess.open(file_path, FileAccess.WRITE)
		if file == null:
			result.problem = "cannot open replay payload for writing: %s" \
				% error_string(FileAccess.get_open_error())
			return result
		var stored: bool = file.store_buffer(payload)
		file.flush()
		var error: Error = file.get_error()
		file.close()
		if not stored or error != OK:
			result.problem = "could not write replay payload: %s" % error_string(error)
			return result
		handoff["kind"] = "file"
		handoff["path"] = ProjectSettings.globalize_path(file_path)
		handoff["bytes"] = payload.size()
	if not format.is_empty():
		handoff["format"] = format
	result.handoff = handoff
	return result


static func _read_failure(code: String, problem: String) -> ReadResult:
	var result: ReadResult = ReadResult.new()
	result.error_code = code
	result.problem = problem
	return result


static func _sha256(bytes: PackedByteArray) -> String:
	var context: HashingContext = HashingContext.new()
	context.start(HashingContext.HASH_SHA256)
	context.update(bytes)
	return context.finish().hex_encode()


class ReadResult:
	var bytes: PackedByteArray = PackedByteArray()
	var error_code: String = ""
	var problem: String = ""


class WriteResult:
	var handoff: Dictionary = {}
	var problem: String = ""
