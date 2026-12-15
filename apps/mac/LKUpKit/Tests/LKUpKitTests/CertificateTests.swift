import Foundation
import Testing
@testable import LKUpKit

@Suite struct CertificateTests {
    @Test func caFingerprintMatchesTheServersHealth() throws {
        let ca = try #require(X509Certificate(pem: Fixtures.caPEM))
        #expect(ca.spkiFingerprint == Fixtures.fingerprint)
        #expect(ca.subjectAlternativeNames.isEmpty)
    }

    @Test func leafCarriesTheSanList() throws {
        let leaf = try #require(X509Certificate(pem: Fixtures.leafPEM))
        #expect(leaf.subjectAlternativeNames == [.dns("MacBookAir.lan"), .dns("01M3DE1HTM7WXSHCX7NPDZ6V3T.local"), .ip("127.0.0.1"), .ip("192.168.1.68")])
        #expect(leaf.spkiFingerprint != Fixtures.fingerprint)
        #expect(ServerAddresses.urls(san: leaf.subjectAlternativeNames, port: 8420) == [
            "https://192.168.1.68:8420", "https://MacBookAir.lan:8420", "https://01M3DE1HTM7WXSHCX7NPDZ6V3T.local:8420", "https://127.0.0.1:8420",
        ])
        #expect(ServerAddresses.primary(san: leaf.subjectAlternativeNames, port: 8420) == "https://192.168.1.68:8420")
    }

    @Test func pemSplitsChainsAndRejectsGarbage() {
        #expect(PEM.derBlocks(Fixtures.leafPEM + "\n" + Fixtures.caPEM).count == 2)
        #expect(PEM.derBlocks("hello").isEmpty)
        #expect(X509Certificate(der: Data([0x30, 0x03, 0x02, 0x01, 0x01])) == nil)
        #expect(X509Certificate(pem: "") == nil)
    }

    @Test func dataDirectoryReadsWhatTheServerWrote() throws {
        let dir = try Fixtures.tempDir()
        let data = DataDirectory(dir)
        #expect(data.instanceId() == nil)
        #expect(data.ca() == nil)
        try Fixtures.configJSON.write(to: data.configJSON, atomically: true, encoding: .utf8)
        try Fixtures.caPEM.write(to: data.caCertificate, atomically: true, encoding: .utf8)
        try Fixtures.leafPEM.write(to: data.leafCertificate, atomically: true, encoding: .utf8)
        #expect(data.instanceId() == Fixtures.instanceId)
        #expect(data.ca()?.spkiFingerprint == Fixtures.fingerprint)
        #expect(data.leaf()?.subjectAlternativeNames.count == 4)
    }
}
