import Foundation

/// ULID (26 characters, Crockford base32): the node id the app registers with `POST /api/pair`.
public enum ULID {
    static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    public static func generate(now: Date = Date()) -> String {
        var random = [UInt8](repeating: 0, count: 10)
        for i in random.indices { random[i] = UInt8.random(in: 0...255) }
        return generate(timestampMs: UInt64(now.timeIntervalSince1970 * 1000), random: random)
    }

    static func generate(timestampMs: UInt64, random: [UInt8]) -> String {
        precondition(random.count == 10)
        var chars: [Character] = []
        chars.reserveCapacity(26)
        var t = timestampMs
        var time: [Character] = []
        for _ in 0..<10 {
            time.append(alphabet[Int(t & 0x1F)])
            t >>= 5
        }
        chars.append(contentsOf: time.reversed())
        // 80 random bits → 16 characters of 5 bits.
        var acc: UInt32 = 0
        var bits = 0
        for byte in random {
            acc = (acc << 8) | UInt32(byte)
            bits += 8
            while bits >= 5 {
                bits -= 5
                chars.append(alphabet[Int((acc >> UInt32(bits)) & 0x1F)])
            }
        }
        return String(chars)
    }

    public static func isValid(_ s: String) -> Bool {
        s.count == 26 && s.allSatisfy { alphabet.contains($0) }
    }
}
