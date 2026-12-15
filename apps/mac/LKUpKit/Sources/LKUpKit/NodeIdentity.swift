import CryptoKit
import Foundation

/// The app's node: an Ed25519 key (CryptoKit `Curve25519.Signing`), its ULID and, once paired, the
/// bearer token and person. Stored whole by an `IdentityStore` (Keychain in the app).
public struct NodeIdentity: Codable, Equatable, Sendable {
    public var nodeId: String
    /// 32-byte raw private key.
    public var privateKeyRaw: Data
    public var token: String?
    public var personId: String?
    public var pairedAt: Date?

    public init(nodeId: String, privateKeyRaw: Data, token: String? = nil, personId: String? = nil, pairedAt: Date? = nil) {
        self.nodeId = nodeId
        self.privateKeyRaw = privateKeyRaw
        self.token = token
        self.personId = personId
        self.pairedAt = pairedAt
    }

    public static func generate() -> NodeIdentity {
        let key = Curve25519.Signing.PrivateKey()
        return NodeIdentity(nodeId: ULID.generate(), privateKeyRaw: key.rawRepresentation)
    }

    public var privateKey: Curve25519.Signing.PrivateKey? {
        try? Curve25519.Signing.PrivateKey(rawRepresentation: privateKeyRaw)
    }

    /// Raw 32-byte public key, standard base64 — what `/api/pair` expects.
    public var publicKeyBase64: String {
        privateKey?.publicKey.rawRepresentation.base64EncodedString() ?? ""
    }

    public var isPaired: Bool { token != nil }

    public func pairNode(label: String) -> PairNode {
        PairNode(nodeId: nodeId, publicKey: publicKeyBase64, kind: .station, label: label)
    }

    /// The bytes a node signs to prove it holds its key (contracts §128.3, format 2) — the same
    /// string as `nodeProofMessage` of `packages/sync/src/crypto.ts`: the server's instance id, the
    /// node id and the moment in epoch ms. Naming the server binds the proof to it.
    public static func nodeProofMessage(instanceId: String, nodeId: String, at: Int64) -> String {
        "lkup-node-proof/2\n\(instanceId)\n\(nodeId)\n\(at)"
    }

    /// The proof every pairing carries: when an invite of another administrator re-binds this node
    /// (the app keeps its key after a sign-out), the server accepts it only with this signature,
    /// made for that server (`instanceId` from its data folder or `/api/health`); nil without one.
    public func nodeProof(instanceId: String?, now: Date = Date()) -> NodeProof? {
        guard let key = privateKey, let instanceId else { return nil }
        let at = Int64((now.timeIntervalSince1970 * 1000).rounded())
        let message = Data(Self.nodeProofMessage(instanceId: instanceId, nodeId: nodeId, at: at).utf8)
        guard let sig = try? key.signature(for: message) else { return nil }
        return NodeProof(at: at, sig: sig.base64EncodedString())
    }

    /// The same key and node, no session (after a revoke or a sign-out).
    public var unpaired: NodeIdentity {
        NodeIdentity(nodeId: nodeId, privateKeyRaw: privateKeyRaw)
    }
}

public protocol IdentityStore: Sendable {
    func load() throws -> NodeIdentity?
    func save(_ identity: NodeIdentity) throws
    func clear() throws
}

/// JSON in a 0600 file. Used by the smoke test, CI and `LKUP_MAC_IDENTITY_STORE=file`.
public struct FileIdentityStore: IdentityStore {
    public var url: URL

    public init(url: URL) {
        self.url = url
    }

    public func load() throws -> NodeIdentity? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(NodeIdentity.self, from: Data(contentsOf: url))
    }

    public func save(_ identity: NodeIdentity) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(identity)
        try data.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    public func clear() throws {
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }
}

public final class MemoryIdentityStore: IdentityStore, @unchecked Sendable {
    private let lock = NSLock()
    private var value: NodeIdentity?

    public init(_ value: NodeIdentity? = nil) {
        self.value = value
    }

    public func load() throws -> NodeIdentity? {
        lock.withLock { value }
    }

    public func save(_ identity: NodeIdentity) throws {
        lock.withLock { value = identity }
    }

    public func clear() throws {
        lock.withLock { value = nil }
    }
}
