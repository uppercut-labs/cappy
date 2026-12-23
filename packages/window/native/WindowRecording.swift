import AVFoundation
import CoreGraphics
import Foundation
import ScreenCaptureKit

struct RecordingFailure: Error {
    let message: String
}

/// How far the file may lag behind the clock before the latest picture is repeated into it.
private let fillDelaySeconds: Double = 0.5
/// How long to wait for the application's sound before recording without its beginning.
private let soundTimeoutSeconds: Double = 3
/// How often to look where the window is. This is also how long a moved window is out of place in the picture.
private let watchInterval: Double = 0.05
/// How long macOS may take to start or to stop the capture.
private let captureTimeout: Duration = .seconds(10)
/// How long the writer may take to accept the last frames.
private let drainTimeout: Duration = .seconds(10)

/// One window's picture and its application's sound, written to an H.264 file.
///
/// The stream shows a display with nothing on it but this window. A stream of the window alone would follow
/// it by itself, but macOS stops drawing a window that others cover, and such a stream then gets one frame
/// a second. This one keeps the window drawn, and in return has to be told when the window moves.
///
/// ScreenCaptureKit delivers a frame only when the window changes. The file has a constant frame rate, so
/// each frame goes into the slot nearest to its time, and an empty slot repeats the frame before it.
/// Everything here runs on the main queue, where the stream is told to deliver its samples.
@MainActor
final class WindowRecording {
    private let window: SCWindow
    private let displays: [SCDisplay]
    private let options: RecordOptions
    private let size: PixelSize
    private let writer: AVAssetWriter
    private let videoInput: AVAssetWriterInput
    private let pictures: AVAssetWriterInputPixelBufferAdaptor
    private let audioInput: AVAssetWriterInput?
    private let stream: SCStream
    private let relay: StreamRelay
    private let onStarted: @MainActor (StartedEvent) -> Void
    private let onStopped: @MainActor (StoppedEvent) -> Void

    private var clock: CMClock = CMClockGetHostTimeClock()
    private var watch: (any DispatchSourceTimer)?
    /// Where the stream looks for the window, in global coordinates.
    private var windowFrame: CGRect
    private var display: SCDisplay
    private var firstFrameAt: CMTime?
    private var stoppedAt: CMTime?
    private var latestPicture: CVPixelBuffer?
    private var firstPictureAt: CMTime?
    private var latestPictureAt: CMTime = .zero
    private var hasSound: Bool = false
    /// Sound the writer has not taken yet. A picture can be repeated later; a lost sample leaves a hole.
    private var pendingSound: [CMSampleBuffer] = []
    /// Frames in the file, which is also the next empty slot.
    private var frames: Int = 0

    init(
        window: SCWindow, displays: [SCDisplay], options: RecordOptions,
        onStarted: @escaping @MainActor (StartedEvent) -> Void, onStopped: @escaping @MainActor (StoppedEvent) -> Void
    ) throws {
        guard let display: SCDisplay = displayShowing(window.frame, among: displays) else {
            throw RecordingFailure(message: "the window is on no display")
        }
        self.window = window
        self.displays = displays
        self.display = display
        self.options = options
        windowFrame = window.frame
        self.onStarted = onStarted
        self.onStopped = onStopped

        let filter: SCContentFilter = SCContentFilter(display: display, including: [window])
        let scale: Double = Double(filter.pointPixelScale)
        size = masterSize(width: window.frame.width * scale, height: window.frame.height * scale)

        writer = try AVAssetWriter(outputURL: options.output, fileType: .mp4)
        videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings(size, fps: options.fps))
        videoInput.expectsMediaDataInRealTime = true
        videoInput.mediaTimeScale = CMTimeScale(options.fps * 1000)
        pictures = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: videoInput, sourcePixelBufferAttributes: nil)
        writer.add(videoInput)
        if options.recordsAudio {
            let input: AVAssetWriterInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
            input.expectsMediaDataInRealTime = true
            writer.add(input)
            audioInput = input
        } else {
            audioInput = nil
        }

        relay = StreamRelay()
        stream = SCStream(
            filter: filter, configuration: streamConfiguration(size, options, showing: windowFrame, on: display), delegate: relay)
        relay.recording = self
        try stream.addStreamOutput(relay, type: .screen, sampleHandlerQueue: .main)
        if options.recordsAudio {
            try stream.addStreamOutput(relay, type: .audio, sampleHandlerQueue: .main)
        }
    }

    func start() async throws -> Void {
        guard writer.startWriting() else {
            throw RecordingFailure(message: "cannot write the video: \(describe(writer.error))")
        }
        guard try await answer(within: captureTimeout, { [stream] in try await stream.startCapture() }) != nil else {
            throw RecordingFailure(message: "macOS did not start the capture")
        }
        clock = stream.synchronizationClock ?? clock
        let timer: any DispatchSourceTimer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + watchInterval, repeating: watchInterval)
        timer.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.tick() } }
        timer.activate()
        watch = timer
    }

    var hasFirstFrame: Bool { firstFrameAt != nil }

    var sinceFirstFrameMs: Double? {
        firstFrameAt.map { (first: CMTime) -> Double in CMTimeGetSeconds(CMClockGetTime(clock) - first) * 1000 }
    }

    // MARK: Samples

    fileprivate func receivePicture(_ sample: CMSampleBuffer) -> Void {
        let time: CMTime = sample.presentationTimeStamp
        guard frameStatus(sample) == .complete, let picture: CVPixelBuffer = sample.imageBuffer, time.isValid else { return }
        if let end: CMTime = stoppedAt, time > end { return }
        guard let first: CMTime = firstFrameAt else {
            firstPictureAt = firstPictureAt ?? time
            latestPicture = picture
            latestPictureAt = time
            if hasSound || !options.recordsAudio { begin(at: time) }
            return
        }
        let slot: Int = slot(at: time, first: first)
        fill(through: slot - 1)
        latestPicture = picture
        fill(through: slot)
    }

    /// Start the file at this moment. The sound of a stream can begin most of a second after its picture, so
    /// the file starts once both are there, and nothing of the game's sound is missing from it.
    private func begin(at time: CMTime) -> Void {
        guard firstFrameAt == nil, stoppedAt == nil else { return }
        firstFrameAt = time
        writer.startSession(atSourceTime: time)
        fill(through: 0)
        onStarted(StartedEvent(window: recordedWindow(window), width: size.width, height: size.height))
    }

    fileprivate func receiveSound(_ sample: CMSampleBuffer) -> Void {
        guard sample.isValid else { return }
        hasSound = true
        if latestPicture != nil { begin(at: CMTimeMaximum(sample.presentationTimeStamp, latestPictureAt)) }
        guard let first: CMTime = firstFrameAt, sample.presentationTimeStamp + sample.duration > first else { return }
        if let end: CMTime = stoppedAt, sample.presentationTimeStamp > end { return }
        pendingSound.append(sample)
        writePendingSound()
    }

    private func writePendingSound() -> Void {
        guard let input: AVAssetWriterInput = audioInput else { return }
        while let next: CMSampleBuffer = pendingSound.first, writer.status == .writing, input.isReadyForMoreMediaData {
            guard input.append(next) else { return }
            pendingSound.removeFirst()
        }
    }

    private func slot(at time: CMTime, first: CMTime) -> Int {
        Int((CMTimeGetSeconds(time - first) * Double(options.fps)).rounded())
    }

    private func frameTime(_ frame: Int) -> CMTime {
        CMTime(value: CMTimeValue(frame), timescale: CMTimeScale(options.fps))
    }

    /// Repeat the latest picture into every empty slot up to `slot`, for as long as the writer takes frames.
    private func fill(through slot: Int) -> Void {
        guard let first: CMTime = firstFrameAt, let picture: CVPixelBuffer = latestPicture else { return }
        while frames <= slot, writer.status == .writing, videoInput.isReadyForMoreMediaData {
            guard pictures.append(picture, withPresentationTime: first + frameTime(frames)) else { return }
            frames += 1
        }
    }

    // MARK: Ending

    private func tick() -> Void {
        if writer.status == .failed {
            stop(.failed, message: "cannot write the video: \(describe(writer.error))")
        } else if let frame: CGRect = currentFrame(window.windowID) {
            follow(frame)
            writePendingSound()
            let now: CMTime = CMClockGetTime(clock)
            if let first: CMTime = firstFrameAt {
                fill(through: slot(at: now, first: first) - Int(fillDelaySeconds * Double(options.fps)))
            } else if let waiting: CMTime = firstPictureAt, CMTimeGetSeconds(now - waiting) > soundTimeoutSeconds {
                begin(at: now)
            }
        } else {
            stop(.windowClosed)
        }
    }

    /// Point the stream at the window's new place. A window that changed size is scaled into the master's.
    private func follow(_ frame: CGRect) -> Void {
        guard frame != windowFrame, let target: SCDisplay = displayShowing(frame, among: displays) else { return }
        windowFrame = frame
        let hasNewDisplay: Bool = target.displayID != display.displayID
        display = target
        Task { @MainActor in
            // On failure the stream keeps showing the old place, and the next move tries again.
            if hasNewDisplay { try? await stream.updateContentFilter(SCContentFilter(display: target, including: [window])) }
            try? await stream.updateConfiguration(streamConfiguration(size, options, showing: frame, on: target))
        }
    }

    fileprivate func streamStopped(_ message: String) -> Void {
        if currentFrame(window.windowID) == nil {
            stop(.windowClosed)
        } else {
            stop(.failed, message: message)
        }
    }

    /// End the recording at this moment and complete the file. Later calls do nothing.
    func stop(_ reason: StopReason, message: String? = nil) -> Void {
        guard stoppedAt == nil else { return }
        stoppedAt = CMClockGetTime(clock)
        watch?.cancel()
        Task { @MainActor in
            // Throws when the stream has already ended by itself, which leaves nothing to stop.
            _ = try? await answer(within: captureTimeout) { [stream] in try await stream.stopCapture() }
            onStopped(await finish(reason, message))
        }
    }

    private func finish(_ reason: StopReason, _ message: String?) async -> StoppedEvent {
        guard let first: CMTime = firstFrameAt, let end: CMTime = stoppedAt else {
            writer.cancelWriting()
            return StoppedEvent(reason: reason, message: message, frames: 0)
        }
        let lastSlot: Int = max(0, slot(at: end, first: first) - 1)
        let deadline: ContinuousClock.Instant = .now + drainTimeout
        fill(through: lastSlot)
        writePendingSound()
        while frames <= lastSlot || !pendingSound.isEmpty, writer.status == .writing, .now < deadline {
            try? await Task.sleep(for: .milliseconds(2))
            fill(through: lastSlot)
            writePendingSound()
        }
        if writer.status == .writing {
            videoInput.markAsFinished()
            audioInput?.markAsFinished()
            writer.endSession(atSourceTime: first + frameTime(frames))
            await writer.finishWriting()
        }
        guard writer.status == .completed else {
            return StoppedEvent(reason: .failed, message: "cannot complete the video: \(describe(writer.error))", frames: 0)
        }
        return StoppedEvent(reason: reason, message: message, frames: frames)
    }
}

/// Passes the stream's callbacks on. Samples arrive on the main queue; the end of a stream on any queue.
private final class StreamRelay: NSObject, SCStreamOutput, SCStreamDelegate {
    @MainActor weak var recording: WindowRecording?

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) -> Void {
        MainActor.assumeIsolated {
            switch type {
            case .screen: recording?.receivePicture(sample)
            case .audio: recording?.receiveSound(sample)
            default: break
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) -> Void {
        let message: String = "macOS stopped the capture: \(describe(error))"
        Task { @MainActor in recording?.streamStopped(message) }
    }
}

/// The display that shows the most of a window.
private func displayShowing(_ frame: CGRect, among displays: [SCDisplay]) -> SCDisplay? {
    func visibleArea(_ display: SCDisplay) -> Double {
        let part: CGRect = display.frame.intersection(frame)
        return part.isNull ? 0 : part.width * part.height
    }
    return displays.max { (a: SCDisplay, b: SCDisplay) -> Bool in visibleArea(a) < visibleArea(b) }
        .flatMap { (best: SCDisplay) -> SCDisplay? in visibleArea(best) > 0 ? best : nil }
}

private func streamConfiguration(
    _ size: PixelSize, _ options: RecordOptions, showing frame: CGRect, on display: SCDisplay
) -> SCStreamConfiguration {
    let configuration: SCStreamConfiguration = SCStreamConfiguration()
    configuration.sourceRect = frame.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
    configuration.width = size.width
    configuration.height = size.height
    // Asked for exactly the frame rate, ScreenCaptureKit skips about one frame in twenty.
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(options.fps * 2))
    configuration.queueDepth = 8
    configuration.showsCursor = false
    configuration.ignoreShadowsDisplay = true
    // sRGB values with the bt709 matrix and tags, the way OBS records.
    configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    configuration.colorSpaceName = CGColorSpace.sRGB
    configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
    // The filter includes one window, so this is the sound of its application. macOS counts every program
    // started from the same terminal session as one application here.
    configuration.capturesAudio = options.recordsAudio
    configuration.sampleRate = 48_000
    configuration.channelCount = 2
    return configuration
}

private func videoSettings(_ size: PixelSize, fps: Int) -> [String: Any] {
    let bitsPerPixel: Double = 0.2
    let bitRate: Double = Double(size.width * size.height * fps) * bitsPerPixel
    let compression: [String: Any] = [
        AVVideoAverageBitRateKey: Int(min(max(bitRate, 8_000_000), 120_000_000)),
        AVVideoExpectedSourceFrameRateKey: fps,
        AVVideoMaxKeyFrameIntervalKey: fps * 2,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        AVVideoAllowFrameReorderingKey: false,
    ]
    return [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: size.width,
        AVVideoHeightKey: size.height,
        AVVideoColorPropertiesKey: [
            AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
            AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
            AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
        ],
        AVVideoCompressionPropertiesKey: compression,
    ]
}

private let audioSettings: [String: Any] = [
    AVFormatIDKey: kAudioFormatMPEG4AAC,
    AVSampleRateKey: 48_000,
    AVNumberOfChannelsKey: 2,
    AVEncoderBitRateKey: 256_000,
]

private func frameStatus(_ sample: CMSampleBuffer) -> SCFrameStatus? {
    let attachments: [[SCStreamFrameInfo: Any]]? =
        CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
    return (attachments?.first?[.status] as? Int).flatMap { (value: Int) -> SCFrameStatus? in SCFrameStatus(rawValue: value) }
}

/// The application a window belongs to. ScreenCaptureKit leaves both names empty for some applications, seen
/// with one that has no Dock icon. The window list and the program's bundle still know them.
struct WindowOwner {
    let name: String
    let bundleIdentifier: String

    init(_ window: SCWindow) {
        let listed: String = window.owningApplication?.applicationName ?? ""
        guard listed.isEmpty, let pid: pid_t = window.owningApplication?.processID else {
            name = listed
            bundleIdentifier = window.owningApplication?.bundleIdentifier ?? ""
            return
        }
        name = windowInfo(window.windowID)?[kCGWindowOwnerName] as? String ?? ""
        bundleIdentifier = appBundle(of: pid)?.bundleIdentifier ?? ""
    }
}

/// The application bundle a process runs from: `Name.app` for `Name.app/Contents/MacOS/program`.
private func appBundle(of pid: pid_t) -> Bundle? {
    var buffer: [CChar] = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
    let program: URL = URL(fileURLWithPath: String(cString: buffer))
    let bundle: URL = program.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return bundle.pathExtension == "app" ? Bundle(url: bundle) : nil
}

private func recordedWindow(_ window: SCWindow) -> RecordedWindow {
    let owner: WindowOwner = WindowOwner(window)
    return RecordedWindow(application: owner.name, bundleIdentifier: owner.bundleIdentifier, title: window.title ?? "")
}

/// What the window server knows about a window, or nil once it is gone.
private func windowInfo(_ id: CGWindowID) -> [CFString: Any]? {
    (CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[CFString: Any]])?.first
}

/// Where a window is now, in global coordinates, or nil once it is gone.
private func currentFrame(_ id: CGWindowID) -> CGRect? {
    guard let bounds: NSDictionary = windowInfo(id)?[kCGWindowBounds] as? NSDictionary else { return nil }
    return CGRect(dictionaryRepresentation: bounds)
}

/// What an operation returns, or nil when it has not answered in time. ScreenCaptureKit asks other processes,
/// and on a stalled system some of its calls never return, which would leave Cappy waiting without a reason.
@MainActor
func answer<Value>(within limit: Duration, _ operation: @escaping @MainActor () async throws -> Value) async throws -> Value? {
    let (answers, answered) = AsyncThrowingStream<Value, any Error>.makeStream()
    Task { @MainActor in
        do {
            answered.yield(try await operation())
            answered.finish()
        } catch {
            answered.finish(throwing: error)
        }
    }
    let timer: Task<Void, any Error> = Task { @MainActor in
        try await Task.sleep(for: limit)
        answered.finish()
    }
    defer { timer.cancel() }
    for try await value: Value in answers { return value }
    return nil
}

func describe(_ error: (any Error)?) -> String {
    guard let error: NSError = error as NSError? else { return "unknown error" }
    return "\(error.localizedDescription) (\(error.domain) \(error.code))"
}
