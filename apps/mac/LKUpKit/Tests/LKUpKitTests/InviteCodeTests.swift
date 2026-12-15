import Foundation
import Testing
@testable import LKUpKit

@Suite struct InviteCodeTests {
    @Test func normalizesLikeTheServer() {
        #expect(InviteCode.normalize("aaaa-bbbb ") == "AAAABBBB")
        #expect(InviteCode.normalize("AAAA BBBB") == "AAAABBBB")
        #expect(InviteCode.normalize("aaaabbbb") == "AAAABBBB")
        #expect(InviteCode.normalize("E2E0-ADMN") == nil)  // 0 is not base32
        #expect(InviteCode.normalize("AAAA-BBB") == nil)
        #expect(InviteCode.normalize("") == nil)
        #expect(InviteCode.format("AAAABBBB") == "AAAA-BBBB")
        #expect(InviteCode.display("demo-admn") == "DEMO-ADMN")
    }

    @Test func readsTheFirstInviteFile() throws {
        let dir = try Fixtures.tempDir()
        #expect(FirstInvite.read(dataDir: dir) == nil)
        try "AAAA-BBBB\n".write(to: FirstInvite.url(dataDir: dir), atomically: true, encoding: .utf8)
        #expect(FirstInvite.read(dataDir: dir) == "AAAA-BBBB")
        try "garbage".write(to: FirstInvite.url(dataDir: dir), atomically: true, encoding: .utf8)
        #expect(FirstInvite.read(dataDir: dir) == nil)
    }
}
