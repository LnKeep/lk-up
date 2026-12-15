import Foundation

/// One dispatched Server-Sent Event. `id` is the stream's last-event-id as it stood at the blank line.
public struct SseEvent: Equatable {
    public let id: String?
    public let event: String
    public let data: String

    public init(id: String?, event: String, data: String) {
        self.id = id
        self.event = event
        self.data = data
    }
}

/// A Server-Sent Events parser (the WHATWG rules the notification stream of contracts §174.2 is written
/// for): `id:`, `event:`, `data:` (several lines join with `\n`), `retry:` and `:` comments are understood,
/// an unknown field is ignored, and a blank line dispatches an event that has data. It is the same parser
/// as the Android service's (`SseParser.kt`), over bytes: `URLSessionDataDelegate` hands over `Data` that
/// may end anywhere, between the bytes of one character or between `\r` and `\n`, and
/// `URLSession.AsyncBytes.lines` would skip the empty lines that end an event (contracts §180.2).
///
/// Two ways in: `feed` takes the raw chunks of the response body, `line` takes a finished line. One
/// instance reads one connection; it is not thread-safe.
public final class SseParser {
    /// A line (or the data of one event) longer than this is dropped: the extension has a small memory
    /// limit and a broken server must not fill it. A frame is a few hundred bytes.
    public static let limit = 256 * 1024

    private let onEvent: (SseEvent) -> Void
    private var lastId: String?
    private var type = ""
    private var data = ""
    private var hasData = false
    /// The bytes of a line that a chunk ended in the middle of.
    private var partial: [UInt8] = []
    /// The line in progress is over the limit: its bytes are skipped up to the terminator.
    private var skipping = false
    /// The event in progress had a line over the limit: it is dropped at the blank line.
    private var spoiled = false
    /// A chunk ended on `\r`: a `\n` that opens the next chunk belongs to it.
    private var afterCR = false
    private var first = true

    /// A server-sent `retry:` in milliseconds, or nil; informational (the client's back-off is its own).
    public private(set) var retryMs: Int?

    public init(onEvent: @escaping (SseEvent) -> Void) {
        self.onEvent = onEvent
    }

    /// Raw bytes of the body, in any chunking.
    public func feed(_ chunk: Data) {
        for byte in chunk {
            switch byte {
            case 0x0A where afterCR:
                afterCR = false
            case 0x0A:
                finishLine()
            case 0x0D:
                finishLine()
                afterCR = true
            default:
                afterCR = false
                if skipping { continue }
                if partial.count >= SseParser.limit {
                    skipping = true
                    spoiled = true
                    partial.removeAll(keepingCapacity: false)
                    continue
                }
                partial.append(byte)
            }
        }
    }

    /// Text in any chunking (the tests' convenience; the connector feeds `Data`).
    public func feed(_ text: String) {
        feed(Data(text.utf8))
    }

    private func finishLine() {
        let text = String(decoding: partial, as: UTF8.self)
        partial.removeAll(keepingCapacity: true)
        if skipping {
            skipping = false
            return
        }
        line(text)
    }

    /// One complete line, without its terminator.
    public func line(_ raw: String) {
        var text = Substring(raw)
        if first {
            first = false
            if text.unicodeScalars.first == "\u{FEFF}" { text = Substring(text.unicodeScalars.dropFirst()) }
        }
        if text.isEmpty {
            dispatch()
            return
        }
        if text.hasPrefix(":") { return }
        let field: Substring
        var value: Substring
        if let colon = text.firstIndex(of: ":") {
            field = text[text.startIndex..<colon]
            value = text[text.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = text
            value = ""
        }
        switch field {
        case "event":
            type = String(value)
        case "data":
            if data.utf8.count + value.utf8.count >= SseParser.limit {
                spoiled = true
                return
            }
            data += value
            data += "\n"
            hasData = true
        case "id":
            if !value.unicodeScalars.contains("\u{0}") { lastId = String(value) }
        case "retry":
            if !value.isEmpty, value.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) { retryMs = Int(value) }
        default:
            break
        }
    }

    private func dispatch() {
        let had = hasData
        let drop = spoiled
        let name = type.isEmpty ? "message" : type
        let body = had ? String(data.dropLast()) : ""
        type = ""
        data = ""
        hasData = false
        spoiled = false
        if !had || drop { return }
        onEvent(SseEvent(id: lastId, event: name, data: body))
    }
}
