import Foundation

/// Invite codes: 8 characters of RFC 4648 base32 (`A-Z2-7`), shown as `XXXX-XXXX`, compared without
/// the dash and case-insensitively (server `normalizeInviteCode`).
public enum InviteCode {
    public static let alphabet: Set<Character> = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
    public static let length = 8

    /// `"aaaa-bbbb "` → `"AAAABBBB"`; nil when it is not an 8-character base32 code.
    public static func normalize(_ raw: String) -> String? {
        let code = raw.uppercased().filter { !$0.isWhitespace && $0 != "-" }
        guard code.count == length, code.allSatisfy({ alphabet.contains($0) }) else { return nil }
        return code
    }

    /// `"AAAABBBB"` → `"AAAA-BBBB"`.
    public static func format(_ normalized: String) -> String {
        guard normalized.count == length else { return normalized }
        let mid = normalized.index(normalized.startIndex, offsetBy: 4)
        return "\(normalized[..<mid])-\(normalized[mid...])"
    }

    /// The display form of any acceptable spelling, or nil.
    public static func display(_ raw: String) -> String? {
        normalize(raw).map(format)
    }
}

/// `<data dir>/first-invite.txt`: written by the server's first run, removed once the invite is used.
public enum FirstInvite {
    public static let fileName = "first-invite.txt"

    public static func url(dataDir: URL) -> URL {
        dataDir.appendingPathComponent(fileName)
    }

    /// The formatted code, or nil when the file is missing or does not hold a code.
    public static func read(dataDir: URL) -> String? {
        guard let text = try? String(contentsOf: url(dataDir: dataDir), encoding: .utf8) else { return nil }
        return InviteCode.display(text)
    }
}
