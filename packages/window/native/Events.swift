import Foundation

/// The version of the lines below. Cappy refuses a helper that speaks another one.
let protocolVersion: Int = 1

struct VersionEvent: Encodable {
    let kind: String = "version"
    let protocolVersion: Int
    let sourceSha256: String
}

struct CheckEvent: Encodable {
    let kind: String = "check"
    let protocolVersion: Int
    /// Whether macOS lets this process record the screen.
    let screenRecording: Bool
}

struct RecordedWindow: Encodable {
    let application: String
    let bundleIdentifier: String
    let title: String
}

/// The first picture is in the file.
struct StartedEvent: Encodable {
    let kind: String = "started"
    let window: RecordedWindow
    let width: Int
    let height: Int
}

/// The answer to a `clock` line: how long ago the first picture was, at this moment.
struct ClockEvent: Encodable {
    let kind: String = "clock"
    let sinceFirstFrameMs: Double
}

enum StopReason: String, Encodable {
    case requested
    case windowClosed = "window-closed"
    case failed
}

/// The recording is over and its file complete. With no frames there is no file.
struct StoppedEvent: Encodable {
    let kind: String = "stopped"
    let reason: StopReason
    let message: String?
    let frames: Int
}

enum FailureCode: String, Encodable {
    case windowNotFound = "window-not-found"
    case screenRecordingDenied = "screen-recording-denied"
    case failed
}

/// The recording could not start. There is no file.
struct ErrorEvent: Encodable, Error {
    let kind: String = "error"
    let code: FailureCode
    let message: String
    /// window-not-found: the applications that have a window on screen.
    var applications: [String]?
    /// window-not-found: the titles of the application's windows, when none of them matched.
    var titles: [String]?
}

/// Write one event as one line on standard output. A reader that has gone away is not an error:
/// the recording ends by itself when standard input closes.
func emit<Event: Encodable>(_ event: Event) -> Void {
    let encoder: JSONEncoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    guard var line: Data = try? encoder.encode(event) else { return }
    line.append(0x0A)
    line.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> Void in
        var offset: Int = 0
        while offset < bytes.count {
            let count: Int = write(STDOUT_FILENO, bytes.baseAddress?.advanced(by: offset), bytes.count - offset)
            if count < 0 && errno == EINTR { continue }
            if count <= 0 { return }
            offset += count
        }
    }
}
