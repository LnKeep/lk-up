import Foundation

/// The end of a server log: the app shows the last lines when the job keeps exiting.
public enum LogTail {
    /// Up to `count` last non-empty lines, read from the last 64 KiB of the file.
    public static func lastLines(of url: URL, count: Int = 20) -> [String] {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return [] }
        defer { try? handle.close() }
        guard let end = try? handle.seekToEnd() else { return [] }
        let window: UInt64 = 64 * 1024
        let start = end > window ? end - window : 0
        guard (try? handle.seek(toOffset: start)) != nil, let data = try? handle.readToEnd() else { return [] }
        let text = String(decoding: data, as: UTF8.self)
        let lines = text.split(whereSeparator: \.isNewline).map(String.init).filter { !$0.isEmpty }
        return Array(lines.suffix(count))
    }

    /// Bun reports a taken port as `EADDRINUSE`; the message wording differs between versions.
    public static func mentionsPortInUse(_ lines: [String]) -> Bool {
        lines.contains { line in
            let l = line.lowercased()
            return l.contains("eaddrinuse") || l.contains("address already in use") || l.contains("port already in use")
                || (l.contains("failed to start server") && l.contains("in use"))
        }
    }
}
