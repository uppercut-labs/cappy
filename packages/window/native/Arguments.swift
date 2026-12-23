import Foundation

struct RecordOptions: Equatable {
    /// The application's name or bundle identifier.
    let application: String
    /// Text the window's title contains, when one application has several windows.
    let title: String?
    /// The launched game's process group. Among matching windows, one of this group comes first.
    let gameGroup: Int?
    let waitMs: Int
    let fps: Int
    let recordsAudio: Bool
    let output: URL
}

enum Command: Equatable {
    case version
    case check
    case record(RecordOptions)
}

struct UsageError: Error {
    let message: String
}

let usage: String = """
    Usage: cappy-window-recorder version
           cappy-window-recorder check
           cappy-window-recorder record --application <name or bundle ID> --output </absolute/file.mp4>
                                        [--title <text>] [--game-group <pgid>] [--wait-ms 10000] [--fps 60] [--audio true]

    A recording runs until standard input closes, or until SIGTERM or SIGINT.
    """

func parseCommand(_ arguments: [String]) throws -> Command {
    guard let name: String = arguments.first else { throw UsageError(message: "no command") }
    let rest: [String] = Array(arguments.dropFirst())
    switch name {
    case "version", "check":
        guard rest.isEmpty else { throw UsageError(message: "\(name) takes no options") }
        return name == "version" ? .version : .check
    case "record":
        return .record(try parseRecordOptions(rest))
    default:
        throw UsageError(message: "unknown command \(name)")
    }
}

private func parseRecordOptions(_ arguments: [String]) throws -> RecordOptions {
    let known: Set<String> = ["--application", "--title", "--game-group", "--wait-ms", "--fps", "--audio", "--output"]
    var values: [String: String] = [:]
    for index: Int in stride(from: 0, to: arguments.count, by: 2) {
        let option: String = arguments[index]
        guard known.contains(option) else { throw UsageError(message: "unknown option \(option)") }
        guard index + 1 < arguments.count else { throw UsageError(message: "\(option) needs a value") }
        values[option] = arguments[index + 1]
    }
    guard let application: String = values["--application"], !application.isEmpty else {
        throw UsageError(message: "--application is required")
    }
    guard let output: String = values["--output"], output.hasPrefix("/") else {
        throw UsageError(message: "--output needs an absolute path")
    }
    let audio: String = values["--audio"] ?? "true"
    guard audio == "true" || audio == "false" else { throw UsageError(message: "--audio is true or false") }
    return RecordOptions(
        application: application,
        title: values["--title"],
        gameGroup: try integer(values["--game-group"], "--game-group", in: 1...Int(Int32.max)),
        waitMs: try integer(values["--wait-ms"], "--wait-ms", in: 0...3_600_000) ?? 10_000,
        fps: try integer(values["--fps"], "--fps", in: 1...240) ?? 60,
        recordsAudio: audio == "true",
        output: URL(fileURLWithPath: output))
}

private func integer(_ text: String?, _ option: String, in range: ClosedRange<Int>) throws -> Int? {
    guard let text: String = text else { return nil }
    guard let value: Int = Int(text), range.contains(value) else {
        throw UsageError(message: "\(option) is a whole number from \(range.lowerBound) to \(range.upperBound)")
    }
    return value
}
