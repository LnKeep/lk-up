import CryptoKit
import Foundation
import Testing
@testable import LKUpKit

@Suite struct IdentityTests {
    @Test func ulidsAreValidAndTimeOrdered() {
        let a = ULID.generate(now: Date(timeIntervalSince1970: 1_000))
        let b = ULID.generate(now: Date(timeIntervalSince1970: 2_000))
        #expect(ULID.isValid(a))
        #expect(a.count == 26)
        #expect(a < b)
        #expect(ULID.generate(timestampMs: 0, random: [UInt8](repeating: 0, count: 10)) == "00000000000000000000000000")
        #expect(ULID.generate(timestampMs: 1, random: [UInt8](repeating: 0xFF, count: 10)) == "0000000001ZZZZZZZZZZZZZZZZ")
        #expect(!ULID.isValid("01ARZ3NDEKTSV4RRFFQ69G5FAU"))  // U is not in the alphabet
    }

    @Test func nodeIdentityExportsARawEd25519PublicKey() throws {
        let id = NodeIdentity.generate()
        let raw = try #require(Data(base64Encoded: id.publicKeyBase64))
        #expect(raw.count == 32)
        let key = try #require(id.privateKey)
        let message = Data("hello".utf8)
        let sig = try key.signature(for: message)
        #expect(try Curve25519.Signing.PublicKey(rawRepresentation: raw).isValidSignature(sig, for: message))
        #expect(id.isPaired == false)
        let node = id.pairNode(label: "Mac")
        #expect(node.kind == .station)
        #expect(node.nodeId == id.nodeId)
        var paired = id
        paired.token = "t"
        paired.personId = "01P"
        #expect(paired.isPaired)
        #expect(paired.unpaired == id)
    }

    @Test func nodeProofSignsTheSharedMessageWithTheNodeKey() throws {
        // The exact bytes of `nodeProofMessage` in packages/sync/src/crypto.ts (contracts §128.3, format 2).
        let server = "01J0SERVER0000000000000000"
        #expect(NodeIdentity.nodeProofMessage(instanceId: server, nodeId: "01BX5ZZKBKACTAV9WEVGEMMVRZ", at: 1_791_216_000_000)
            == "lkup-node-proof/2\n01J0SERVER0000000000000000\n01BX5ZZKBKACTAV9WEVGEMMVRZ\n1791216000000")
        let id = NodeIdentity.generate()
        #expect(id.nodeProof(instanceId: nil) == nil)
        let proof = try #require(id.nodeProof(instanceId: server, now: Date(timeIntervalSince1970: 1_791_216_000.4)))
        #expect(proof.at == 1_791_216_000_400)
        let sig = try #require(Data(base64Encoded: proof.sig))
        #expect(sig.count == 64)
        let pub = try Curve25519.Signing.PublicKey(rawRepresentation: #require(Data(base64Encoded: id.publicKeyBase64)))
        let message = Data(NodeIdentity.nodeProofMessage(instanceId: server, nodeId: id.nodeId, at: proof.at).utf8)
        #expect(pub.isValidSignature(sig, for: message))
        // Another node's id, or another server's, under the same signature does not verify.
        let other = Data(NodeIdentity.nodeProofMessage(instanceId: server, nodeId: ULID.generate(), at: proof.at).utf8)
        #expect(!pub.isValidSignature(sig, for: other))
        let elsewhere = Data(NodeIdentity.nodeProofMessage(instanceId: ULID.generate(), nodeId: id.nodeId, at: proof.at).utf8)
        #expect(!pub.isValidSignature(sig, for: elsewhere))
    }

    @Test func fileStoreRoundTripsWithPrivatePermissions() throws {
        let dir = try Fixtures.tempDir()
        let store = FileIdentityStore(url: dir.appendingPathComponent("sub/station-node.json"))
        #expect(try store.load() == nil)
        var id = NodeIdentity.generate()
        id.token = "token"
        try store.save(id)
        #expect(try store.load() == id)
        let perms = try FileManager.default.attributesOfItem(atPath: store.url.path)[.posixPermissions] as? Int
        #expect(perms == 0o600)
        try store.clear()
        #expect(try store.load() == nil)
        let memory = MemoryIdentityStore()
        try memory.save(id)
        #expect(try memory.load() == id)
    }
}
