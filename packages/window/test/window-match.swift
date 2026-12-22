import Foundation

// Checks the matching rules in native/WindowMatch.swift, which need no window and no permission.
// recorder-program.test.ts compiles the two together and runs them.

private func window(
    _ id: UInt32, _ application: String = "PPSSPP", bundle: String = "org.ppsspp.ppsspp", title: String = "Cube",
    layer: Int = 0, width: Double = 480, height: Double = 302, launched: Bool = false
) -> WindowCandidate {
    WindowCandidate(
        id: id, application: application, bundleIdentifier: bundle, title: title, layer: layer, width: width, height: height,
        isLaunchedGame: launched)
}

private var failures: Int = 0

private func check<Value: Equatable>(_ name: String, _ actual: Value, _ expected: Value) -> Void {
    if actual == expected { return }
    failures += 1
    print("\(name): got \(actual), expected \(expected)")
}

private func chosen(_ windows: [WindowCandidate], _ application: String = "PPSSPP", title: String? = nil) -> UInt32? {
    chooseWindow(windows, application: application, title: title)?.id
}

check("matches the name in any case", chosen([window(1)], "ppsspp"), 1)
check("matches the bundle identifier", chosen([window(1)], "org.ppsspp.PPSSPP"), 1)
check("does not match a part of the name", chosen([window(1, "PPSSPP Helper", bundle: "")]), nil)
check("narrows by title", chosen([window(1, title: "Log", width: 900), window(2, title: "Cube Sample")], title: "cube"), 2)
check("finds nothing when no title matches", chosen([window(1)], title: "Sphere"), nil)
check("takes the largest window", chosen([window(1), window(2, width: 960, height: 604)]), 2)
check("takes the oldest of equals", chosen([window(9), window(3)]), 3)
check("puts the launched game before a larger copy", chosen([window(1, width: 1920, height: 1080), window(2, launched: true)]), 2)
check("leaves out panels and tiny windows", chosen([window(1, layer: 3), window(2, width: 40)]), nil)
check("knows a window that keeps its size", window(1).hasSameSize(as: window(1, title: "60 fps")), true)
check("knows a window that grows", window(1).hasSameSize(as: window(1, width: 482)), false)
check("keeps the window's pixels", masterSize(width: 960, height: 604), PixelSize(width: 960, height: 604))
check("makes odd sides even", masterSize(width: 961, height: 605), PixelSize(width: 960, height: 604))
check("scales down what the encoder cannot take", masterSize(width: 5120, height: 2880), PixelSize(width: 4096, height: 2304))
exit(failures == 0 ? 0 : 1)
