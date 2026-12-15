import CryptoKit
import Foundation

public enum PEM {
    /// Every `-----BEGIN <label>-----` block of a PEM file, base64-decoded (leaf first in a chain file).
    public static func derBlocks(_ pem: String, label: String = "CERTIFICATE") -> [Data] {
        let begin = "-----BEGIN \(label)-----"
        let end = "-----END \(label)-----"
        var out: [Data] = []
        var rest = Substring(pem)
        while let b = rest.range(of: begin), let e = rest[b.upperBound...].range(of: end) {
            let body = rest[b.upperBound..<e.lowerBound].filter { !$0.isWhitespace }
            if let der = Data(base64Encoded: String(body)) { out.append(der) }
            rest = rest[e.upperBound...]
        }
        return out
    }
}

/// A minimal DER reader: enough to find the SubjectPublicKeyInfo and the SAN extension of an X.509 certificate.
struct DERElement {
    var tag: UInt8
    var content: Data
    /// Bytes of the whole element (tag + length + content).
    var raw: Data

    var isConstructed: Bool { tag & 0x20 != 0 }
    var children: [DERElement] { DERElement.sequence(content) }

    static func read(_ data: Data, at offset: Int) -> (DERElement, Int)? {
        var i = offset
        guard i < data.count else { return nil }
        let tag = data[data.startIndex + i]
        i += 1
        guard i < data.count else { return nil }
        var length = Int(data[data.startIndex + i])
        i += 1
        if length & 0x80 != 0 {
            let count = length & 0x7F
            guard count >= 1, count <= 4, i + count <= data.count else { return nil }
            length = 0
            for _ in 0..<count {
                length = (length << 8) | Int(data[data.startIndex + i])
                i += 1
            }
        }
        guard i + length <= data.count else { return nil }
        let content = data.subdata(in: (data.startIndex + i)..<(data.startIndex + i + length))
        let raw = data.subdata(in: (data.startIndex + offset)..<(data.startIndex + i + length))
        return (DERElement(tag: tag, content: content, raw: raw), i + length)
    }

    static func sequence(_ data: Data) -> [DERElement] {
        var out: [DERElement] = []
        var offset = 0
        while offset < data.count, let (el, next) = read(data, at: offset) {
            out.append(el)
            offset = next
        }
        return out
    }
}

public enum SANEntry: Equatable, Sendable, Hashable {
    case dns(String)
    case ip(String)

    /// The host as it goes into a URL.
    public var host: String {
        switch self {
        case .dns(let name): return name
        case .ip(let address): return address.contains(":") ? "[\(address)]" : address
        }
    }
}

/// The parts of a certificate the app needs, without Security.framework: the SPKI fingerprint the
/// phones pin (CA) and the SAN list the server was issued for (leaf).
public struct X509Certificate: Sendable, Equatable {
    public let der: Data
    public let subjectPublicKeyInfo: Data
    public let subjectAlternativeNames: [SANEntry]

    private static let sanOID = Data([0x06, 0x03, 0x55, 0x1D, 0x11])

    public init?(der: Data) {
        guard let (cert, _) = DERElement.read(der, at: 0), cert.tag == 0x30,
            let tbs = cert.children.first, tbs.tag == 0x30
        else { return nil }
        var fields = tbs.children
        if let first = fields.first, first.tag == 0xA0 { fields.removeFirst() }  // version
        // serial, signature, issuer, validity, subject, subjectPublicKeyInfo, ...
        guard fields.count >= 6, fields[5].tag == 0x30 else { return nil }
        self.der = der
        self.subjectPublicKeyInfo = fields[5].raw
        var san: [SANEntry] = []
        if let extensions = fields.first(where: { $0.tag == 0xA3 })?.children.first {
            for ext in extensions.children where ext.children.first?.raw == Self.sanOID {
                guard let octets = ext.children.last, octets.tag == 0x04,
                    let names = DERElement.sequence(octets.content).first
                else { continue }
                for name in names.children {
                    switch name.tag {
                    case 0x82:
                        san.append(.dns(String(decoding: name.content, as: UTF8.self)))
                    case 0x87:
                        if name.content.count == 4 {
                            san.append(.ip(name.content.map(String.init).joined(separator: ".")))
                        } else if name.content.count == 16 {
                            let groups = stride(from: 0, to: 16, by: 2).map { i -> String in
                                let hi = name.content[name.content.startIndex + i]
                                let lo = name.content[name.content.startIndex + i + 1]
                                return String(UInt16(hi) << 8 | UInt16(lo), radix: 16)
                            }
                            san.append(.ip(groups.joined(separator: ":")))
                        }
                    default:
                        break
                    }
                }
            }
        }
        self.subjectAlternativeNames = san
    }

    public init?(pem: String) {
        guard let der = PEM.derBlocks(pem).first else { return nil }
        self.init(der: der)
    }

    /// `sha256:<base64>` over the SubjectPublicKeyInfo DER — the server's `fingerprint`.
    public var spkiFingerprint: String {
        "sha256:" + Data(SHA256.hash(data: subjectPublicKeyInfo)).base64EncodedString()
    }
}
