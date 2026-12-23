import Foundation

/// Everything that ends a recording from outside: standard input closing, SIGTERM, SIGINT, and the parent
/// process going away. A `clock` line on standard input asks for the time instead.
@MainActor
final class StopSources {
    private let parent: pid_t = getppid()
    private var sources: [any DispatchSourceProtocol] = []
    private var input: Data = Data()

    func listen(onStop: @escaping @MainActor () -> Void, onClock: @escaping @MainActor () -> Void) -> Void {
        // A reader that has gone away must not end the process before the file is complete.
        signal(SIGPIPE, SIG_IGN)
        for number: Int32 in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source: any DispatchSourceSignal = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { onStop() } }
            keep(source)
        }

        let reader: any DispatchSourceRead = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
        reader.setEventHandler { [weak self, weak reader] in
            MainActor.assumeIsolated {
                if self?.readLines(onClock) == false {
                    reader?.cancel()
                    onStop()
                }
            }
        }
        keep(reader)

        // Standard input closes when Cappy dies. This also covers a pipe that another process holds open.
        let watch: any DispatchSourceTimer = DispatchSource.makeTimerSource(queue: .main)
        watch.schedule(deadline: .now() + 1, repeating: 1)
        watch.setEventHandler { [parent] in
            if getppid() != parent { MainActor.assumeIsolated { onStop() } }
        }
        keep(watch)
    }

    private func keep(_ source: any DispatchSourceProtocol) -> Void {
        sources.append(source)
        source.activate()
    }

    /// Read what is there. Returns false once standard input is closed.
    private func readLines(_ onClock: @MainActor () -> Void) -> Bool {
        var buffer: [UInt8] = [UInt8](repeating: 0, count: 1024)
        let count: Int = read(STDIN_FILENO, &buffer, buffer.count)
        if count < 0 { return errno == EINTR || errno == EAGAIN }
        if count == 0 { return false }
        input.append(contentsOf: buffer[0..<count])
        while let end: Data.Index = input.firstIndex(of: 0x0A) {
            let line: String = String(decoding: input[input.startIndex..<end], as: UTF8.self)
            input = Data(input[input.index(after: end)...])
            if line == "clock" { onClock() }
        }
        // No line is this long; do not collect bytes without end.
        if input.count > 1024 { input = Data() }
        return true
    }
}
