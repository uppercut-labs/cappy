import AVFoundation
import AppKit

// A window to record: a square that moves without end on a dark background. A line on standard input
// changes it: `flash` turns the background white and starts a tone, `quit` ends the application.
// With `--sound-for <seconds>` it sounds the tone from the start and quits by itself, without standard input.

private let sampleRate: Double = 48_000
private let toneFrequency: Double = 440
private let toneLevel: Float = 0.1

@MainActor
private final class Scene: NSView {
    private var step: Double = 0
    var isFlashing: Bool = false

    func advance() -> Void {
        step += 4
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) -> Void {
        (isFlashing ? NSColor.white : NSColor(red: 0.1, green: 0.2, blue: 0.4, alpha: 1)).setFill()
        bounds.fill()
        NSColor.orange.setFill()
        let travel: Double = max(1, bounds.width - 40)
        NSRect(x: step.truncatingRemainder(dividingBy: travel), y: 40, width: 40, height: 40).fill()
    }
}

/// Read and written across the audio thread and the main thread; a late change only moves the tone's start.
private final class Tone: @unchecked Sendable {
    nonisolated(unsafe) var isOn: Bool = false
    private var phase: Double = 0

    func fill(_ buffers: UnsafeMutableAudioBufferListPointer, frames: Int) -> Void {
        for frame: Int in 0..<frames {
            let value: Float = isOn ? Float(sin(phase)) * toneLevel : 0
            phase += 2 * Double.pi * toneFrequency / sampleRate
            for buffer: AudioBuffer in buffers {
                buffer.mData?.assumingMemoryBound(to: Float.self)[frame] = value
            }
        }
    }
}

private let app: NSApplication = NSApplication.shared
app.setActivationPolicy(.accessory)
private let window: NSWindow = NSWindow(
    contentRect: NSRect(x: 80, y: 80, width: 480, height: 270), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Cappy Window Fixture"
private let scene: Scene = MainActor.assumeIsolated { Scene(frame: NSRect(x: 0, y: 0, width: 480, height: 270)) }
window.contentView = scene
// In front, without taking the keyboard from the person at the machine.
window.orderFrontRegardless()

private let tone: Tone = Tone()
private let engine: AVAudioEngine = AVAudioEngine()
private let format: AVAudioFormat? = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 2)
private let source: AVAudioSourceNode = AVAudioSourceNode { _, _, frames, buffers in
    tone.fill(UnsafeMutableAudioBufferListPointer(buffers), frames: Int(frames))
    return noErr
}
engine.attach(source)
engine.connect(source, to: engine.mainMixerNode, format: format)
try engine.start()

private let timer: Timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { _ in
    MainActor.assumeIsolated { scene.advance() }
}
RunLoop.main.add(timer, forMode: .common)

private let arguments: [String] = CommandLine.arguments
if let option: Int = arguments.firstIndex(of: "--sound-for"), option + 1 < arguments.count, let seconds: Double = Double(arguments[option + 1]) {
    tone.isOn = true
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { exit(0) }
    app.run()
}

Thread.detachNewThread {
    while let line: String = readLine() {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                if line == "flash" {
                    scene.isFlashing = true
                    tone.isOn = true
                    scene.display()
                } else if line == "quit" {
                    exit(0)
                }
            }
        }
    }
    exit(0)
}
app.run()
