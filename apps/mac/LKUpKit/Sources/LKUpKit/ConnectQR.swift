import Foundation

/// The plant QR the phones scan (apps/mobile/src/connect.ts `formatConnectQr`):
/// `lkup://connect?url=<https url>&fp=<sha256:...>&id=<instance_id>`. The invite QR adds
/// `invite=<XXXX-XXXX>`; today's phone parser ignores unknown parameters, so the code is also shown as text.
public struct PlantQR: Equatable, Sendable {
    public static let scheme = "lkup"
    public static let host = "connect"

    /// `https://host:port`, no path.
    public var url: String
    public var fingerprint: String?
    public var instanceId: String?
    public var invite: String?

    public init(url: String, fingerprint: String? = nil, instanceId: String? = nil, invite: String? = nil) {
        self.url = url
        self.fingerprint = fingerprint
        self.instanceId = instanceId
        self.invite = invite
    }

    /// The text to encode, byte-for-byte what JavaScript's `URLSearchParams` would produce.
    public var text: String {
        var pairs = [("url", url)]
        if let fp = fingerprint, !fp.isEmpty { pairs.append(("fp", fp)) }
        if let id = instanceId, !id.isEmpty { pairs.append(("id", id)) }
        if let inv = invite, !inv.isEmpty { pairs.append(("invite", inv)) }
        let query = pairs.map { "\($0.0)=\(Self.formEncode($0.1))" }.joined(separator: "&")
        return "\(Self.scheme)://\(Self.host)?\(query)"
    }

    /// application/x-www-form-urlencoded: `*-._` and alphanumerics kept, space → `+`, the rest `%XX`.
    public static func formEncode(_ value: String) -> String {
        var out = ""
        for byte in value.utf8 {
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "*"), UInt8(ascii: "-"),
                UInt8(ascii: "."), UInt8(ascii: "_"):
                out.unicodeScalars.append(Unicode.Scalar(byte))
            case UInt8(ascii: " "):
                out.append("+")
            default:
                out.append(String(format: "%%%02X", byte))
            }
        }
        return out
    }

    /// Reads a code back (the phone's `parseConnectQr`, minus its https fallback). Nil when not ours.
    /// Decodes like `URLSearchParams`: a raw `+` is a space, `%2B` is a plus (base64 fingerprints have them).
    public static func parse(_ text: String) -> PlantQR? {
        guard let components = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
            components.scheme == scheme, components.host == host,
            let query = components.percentEncodedQuery
        else { return nil }
        var values: [String: String] = [:]
        for pair in query.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = parts.first.flatMap({ formDecode(String($0)) }), values[name] == nil else { continue }
            values[name] = parts.count > 1 ? formDecode(String(parts[1])) : ""
        }
        guard let url = values["url"], !url.isEmpty else { return nil }
        return PlantQR(url: url, fingerprint: values["fp"], instanceId: values["id"], invite: values["invite"])
    }

    static func formDecode(_ value: String) -> String? {
        value.replacingOccurrences(of: "+", with: "%20").removingPercentEncoding
    }
}
