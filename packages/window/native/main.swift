import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

// Records one application window with ScreenCaptureKit. Cappy starts this program and reads one JSON object
// per line from its standard output. README.md in this folder describes the lines.

/// How often to look for the window while waiting for it.
private let searchInterval: Duration = .milliseconds(100)
/// How long the window must keep its size. A window that has just opened still grows into place, and the
/// master's size is fixed when the recording starts.
private let settleTime: Duration = .milliseconds(400)
/// How long past the wait a window that never keeps its size may take, before it is recorded as it is.
private let settleLimit: Duration = .seconds(2)
/// How long macOS may take to list the windows before it is asked again.
private let listTimeout: Duration = .seconds(3)
/// How long the first picture may take once the capture has started.
private let firstFrameTimeout: Duration = .seconds(5)

private struct FoundWindow {
    let window: SCWindow
    let displays: [SCDisplay]
}

@MainActor
private final class RecordCommand {
    private let options: RecordOptions
    private let stops: StopSources = StopSources()
    /// Keeps timers exact and the display on for as long as the recording runs.
    private let activity: any NSObjectProtocol = ProcessInfo.processInfo.beginActivity(
        options: [.userInitiated, .latencyCritical, .idleDisplaySleepDisabled], reason: "Recording a window")
    private var recording: WindowRecording?
    private var isStopRequested: Bool = false

    init(_ options: RecordOptions) {
        self.options = options
    }

    /// Start the recording. The process ends itself once the recording has stopped; until then the stop
    /// sources hold on to this object.
    func run() async -> Void {
        stops.listen(
            onStop: { [self] in
                isStopRequested = true
                recording?.stop(.requested)
            },
            onClock: { [self] in
                if let elapsed: Double = recording?.sinceFirstFrameMs { emit(ClockEvent(sinceFirstFrameMs: elapsed)) }
            })
        do {
            // Asking for windows without permission would open the macOS prompt. This call never does.
            guard CGPreflightScreenCaptureAccess() else {
                throw ErrorEvent(code: .screenRecordingDenied, message: "macOS does not let this program record the screen")
            }
            let found: FoundWindow = try await findWindow()
            try await record(found)
        } catch let error as ErrorEvent {
            emit(error)
            exit(1)
        } catch let error as RecordingFailure {
            emit(ErrorEvent(code: .failed, message: error.message))
            exit(1)
        } catch {
            let isDenied: Bool = (error as? SCStreamError)?.code == .userDeclined
            emit(ErrorEvent(code: isDenied ? .screenRecordingDenied : .failed, message: describe(error)))
            exit(1)
        }
    }

    private func record(_ found: FoundWindow) async throws -> Void {
        let recording: WindowRecording = try WindowRecording(
            window: found.window, displays: found.displays, options: options,
            onStarted: { (event: StartedEvent) -> Void in emit(event) },
            onStopped: { (event: StoppedEvent) -> Void in
                emit(event)
                exit(event.reason == .failed ? 1 : 0)
            })
        self.recording = recording
        try await recording.start()
        if isStopRequested { recording.stop(.requested) }
        try await Task.sleep(for: firstFrameTimeout)
        if !recording.hasFirstFrame { recording.stop(.failed, message: "the window gave no picture; the screen may be locked") }
    }

    private func findWindow() async throws -> FoundWindow {
        let deadline: ContinuousClock.Instant = .now + .milliseconds(options.waitMs)
        var settling: (window: WindowCandidate, since: ContinuousClock.Instant)?
        while true {
            let listed: SCShareableContent? = try await answer(within: listTimeout) {
                try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            }
            if isStopRequested {
                emit(StoppedEvent(reason: .requested, message: nil, frames: 0))
                exit(0)
            }
            guard let content: SCShareableContent = listed else {
                guard .now < deadline else { throw RecordingFailure(message: "macOS did not list the windows on screen") }
                continue
            }
            let candidates: [WindowCandidate] = content.windows.map { (window: SCWindow) -> WindowCandidate in
                candidate(window, gameGroup: options.gameGroup)
            }
            if let chosen: WindowCandidate = chooseWindow(candidates, application: options.application, title: options.title),
                let window: SCWindow = content.windows.first(where: { (window: SCWindow) -> Bool in window.windowID == chosen.id })
            {
                if let previous: (window: WindowCandidate, since: ContinuousClock.Instant) = settling,
                    previous.window.hasSameSize(as: chosen)
                {
                    if .now - previous.since >= settleTime { return FoundWindow(window: window, displays: content.displays) }
                } else if .now > deadline + settleLimit {
                    return FoundWindow(window: window, displays: content.displays)
                } else {
                    settling = (chosen, .now)
                }
                try await Task.sleep(for: searchInterval)
                continue
            }
            settling = nil
            guard .now < deadline else { throw notFound(candidates.filter(isRecordable)) }
            try await Task.sleep(for: searchInterval)
        }
    }

    private func notFound(_ windows: [WindowCandidate]) -> ErrorEvent {
        let titles: [String] = windows
            .filter { (window: WindowCandidate) -> Bool in belongs(window, to: options.application) }
            .map(\.title)
        if let title: String = options.title, !titles.isEmpty {
            return ErrorEvent(
                code: .windowNotFound, message: "no window of \(options.application) has \"\(title)\" in its title", titles: titles)
        }
        return ErrorEvent(
            code: .windowNotFound, message: "no application named \(options.application) has a window on screen",
            applications: Set(windows.map(\.application)).subtracting([""]).sorted())
    }
}

private func candidate(_ window: SCWindow, gameGroup: Int?) -> WindowCandidate {
    let pid: pid_t = window.owningApplication?.processID ?? 0
    return WindowCandidate(
        id: window.windowID,
        application: window.owningApplication?.applicationName ?? "",
        bundleIdentifier: window.owningApplication?.bundleIdentifier ?? "",
        title: window.title ?? "",
        layer: window.windowLayer,
        width: window.frame.width,
        height: window.frame.height,
        isLaunchedGame: pid > 0 && Int(getpgid(pid)) == gameGroup)
}

private let command: Command
do {
    command = try parseCommand(Array(CommandLine.arguments.dropFirst()))
} catch {
    let message: String = (error as? UsageError)?.message ?? describe(error)
    FileHandle.standardError.write(Data("\(message)\n\(usage)\n".utf8))
    exit(2)
}

switch command {
case .version:
    emit(VersionEvent(protocolVersion: protocolVersion, sourceSha256: sourceSha256))
case .check:
    emit(CheckEvent(protocolVersion: protocolVersion, screenRecording: CGPreflightScreenCaptureAccess()))
case .record(let options):
    // Connects a command-line program to the window server, which ScreenCaptureKit needs.
    _ = NSApplication.shared
    Task { @MainActor in await RecordCommand(options).run() }
    dispatchMain()
}
