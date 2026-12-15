import Foundation
import Testing
@testable import LKUpKit

@Suite struct HealthTests {
    @Test func parsesTheServerHealth() throws {
        let h = try HealthResponse.parse(Fixtures.healthJSON)
        #expect(h.version == "0.1.0")
        #expect(h.schemaVersion == 1)
        #expect(h.instanceId == Fixtures.instanceId)
        #expect(h.fingerprint == Fixtures.fingerprint)
        #expect(h.mode == "authority")
        #expect(h.seqHigh == 4)
        #expect(h.journalExportedSeq == 0)
        #expect(h.journalExportedAt == nil)
        #expect(h.journalLag == 4)
        #expect(h.journalExportAge(now: Date()) == nil)
    }

    @Test func journalAgeComesFromUnixMilliseconds() throws {
        var h = try HealthResponse.parse(Fixtures.healthJSON)
        h.journalExportedSeq = 4
        h.journalExportedAt = 1_790_000_000_000
        let now = Date(timeIntervalSince1970: 1_790_000_012.5)
        #expect(h.journalLag == 0)
        #expect(h.journalExportAge(now: now) == 12.5)
    }

    @Test func rejectsAForeignBody() {
        #expect(throws: (any Error).self) { try HealthResponse.parse(Data("<html>".utf8)) }
        #expect(throws: (any Error).self) { try HealthResponse.parse(Data("{\"status\":\"ok\"}".utf8)) }
    }
}
