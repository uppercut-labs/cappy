import Foundation

/// One on-screen window, as the matching rules see it.
struct WindowCandidate: Equatable {
    let id: UInt32
    let application: String
    let bundleIdentifier: String
    let title: String
    /// 0 is an ordinary application window; menus, panels and the Dock are on other layers.
    let layer: Int
    let width: Double
    let height: Double
    /// Whether the window belongs to the process group of the game Cappy launched.
    let isLaunchedGame: Bool

    func hasSameSize(as other: WindowCandidate) -> Bool {
        id == other.id && width == other.width && height == other.height
    }
}

struct PixelSize: Equatable {
    let width: Int
    let height: Int
}

/// Smaller windows are tooltips and helper windows, not a game.
private let minimumSide: Double = 64
/// The largest picture the H.264 encoder takes.
private let largestPicture: PixelSize = PixelSize(width: 4096, height: 2304)

func isRecordable(_ window: WindowCandidate) -> Bool {
    window.layer == 0 && window.width >= minimumSide && window.height >= minimumSide
}

/// The application's whole name or bundle identifier, in any case.
func belongs(_ window: WindowCandidate, to application: String) -> Bool {
    [window.application, window.bundleIdentifier].contains { (name: String) -> Bool in
        name.compare(application, options: .caseInsensitive) == .orderedSame
    }
}

/// The window to record: one of the launched game before any other copy of the application, then the
/// largest, then the oldest, so the answer does not depend on the order of the list.
func chooseWindow(_ windows: [WindowCandidate], application: String, title: String?) -> WindowCandidate? {
    windows
        .filter { (window: WindowCandidate) -> Bool in
            isRecordable(window) && belongs(window, to: application)
                && (title.map { (text: String) -> Bool in window.title.localizedCaseInsensitiveContains(text) } ?? true)
        }
        .min { (a: WindowCandidate, b: WindowCandidate) -> Bool in
            if a.isLaunchedGame != b.isLaunchedGame { return a.isLaunchedGame }
            let areaA: Double = a.width * a.height
            let areaB: Double = b.width * b.height
            return areaA != areaB ? areaA > areaB : a.id < b.id
        }
}

/// The master's size for a window: its own pixels, scaled down only when the encoder cannot take them,
/// with the even sides that 4:2:0 video needs.
func masterSize(width: Double, height: Double) -> PixelSize {
    let scale: Double = min(1, Double(largestPicture.width) / width, Double(largestPicture.height) / height)
    func even(_ side: Double) -> Int { max(2, Int((side * scale).rounded()) / 2 * 2) }
    return PixelSize(width: even(width), height: even(height))
}
