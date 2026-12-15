import Foundation
import Testing
@testable import LKUpPushKit

@Suite struct FrameTests {
    private func parse(_ json: String) -> Frame? { Frames.parse(json) }

    @Test func everyFieldOfAFrame() {
        let frame = parse(#"{"id":"01J","kind":"assigned","title":"Press 4","text":"Order 12 assigned","link":"/work-orders/9","created_at":1800000000000,"site_id":"s1"}"#)
        #expect(frame == Frame(
            id: "01J", kind: "assigned", title: "Press 4", text: "Order 12 assigned",
            link: "/work-orders/9", createdAt: 1_800_000_000_000, siteId: "s1"
        ))
    }

    @Test func anOrgWideRecordHasNoSiteAndAMissingTitleReadsEmpty() {
        let frame = parse(#"{"id":"a","kind":"k","text":"t","created_at":5,"site_id":null}"#)
        #expect(frame?.siteId == nil)
        #expect(frame?.title == "")
        #expect(frame?.link == nil)
    }

    @Test func aLinkIsKeptOnlyAsAPathOnTheServer() {
        func link(_ raw: String) -> String? {
            parse(#"{"id":"a","kind":"k","text":"t","created_at":1,"link":"\#(raw)"}"#)?.link
        }
        #expect(link("/work-orders/1") == "/work-orders/1")
        #expect(link("//evil.example/x") == nil)
        #expect(link("https://evil.example") == nil)
        #expect(link("/") == nil)
        #expect(link("") == nil)
        #expect(link("work-orders") == nil)
    }

    @Test func aFrameWithoutAnIdKindTextOrANumericTimeIsNotOne() {
        #expect(parse(#"{"kind":"k","text":"t","created_at":1}"#) == nil)
        #expect(parse(#"{"id":"","kind":"k","text":"t","created_at":1}"#) == nil)
        #expect(parse(#"{"id":"a","text":"t","created_at":1}"#) == nil)
        #expect(parse(#"{"id":"a","kind":"k","created_at":1}"#) == nil)
        #expect(parse(#"{"id":"a","kind":"k","text":"t"}"#) == nil)
        #expect(parse(#"{"id":"a","kind":"k","text":"t","created_at":"1"}"#) == nil)
        #expect(parse(#"{"id":"a","kind":"k","text":"t","created_at":true}"#) == nil)
        #expect(parse(#"{"id":7,"kind":"k","text":"t","created_at":1}"#) == nil)
    }

    @Test func notJsonOrNotAnObjectIsNotAFrame() {
        #expect(parse("") == nil)
        #expect(parse("not json") == nil)
        #expect(parse("[1,2]") == nil)
        #expect(parse("\"text\"") == nil)
    }

    @Test func aTitleOrSiteThatIsNotAStringReadsAsEmptyOrNil() {
        let frame = parse(#"{"id":"a","kind":"k","title":5,"text":"t","created_at":1.9,"site_id":3,"link":7}"#)
        #expect(frame?.title == "")
        #expect(frame?.siteId == nil)
        #expect(frame?.link == nil)
        #expect(frame?.createdAt == 1)
    }

    // The same vectors as `local-notifications.test.ts` and the server's `push-relay.test.ts`: a §139.5
    // note, a frame and an APNs push of one notification must land on one identifier.
    @Test func theNotificationIdIsTheWebsAndTheServers() {
        let vectors: [(String, Int32)] = [
            ("", 18_652_613),
            ("a", 1_678_518_572),
            ("01K8X2ZV9Q5M3N7P1R4T6W8Y0A", 1_262_979_097),
            ("01K8X2ZV9Q5M3N7P1R4T6W8Y0B", 1_212_646_240),
            ("01K9ZZZZZZZZZZZZZZZZZZZZZZ", 1_481_007_978),
            ("é", 1_812_687_940),
        ]
        for (id, expected) in vectors {
            #expect(Frames.localNotificationId(id) == expected, "\(id)")
        }
    }

    @Test func theIdIsHashedOverUtf16UnitsSoACharacterOutsideTheBmpIsTwoUnits() {
        // U+1F4A1 is the surrogate pair D83D DCA1; hashing UTF-8 bytes would give another number.
        var hash: UInt32 = 0x811c_9dc5
        for unit: UInt32 in [0xD83D, 0xDCA1] {
            hash ^= unit
            hash = hash &* 0x0100_0193
        }
        #expect(Frames.localNotificationId("\u{1F4A1}") == Int32(hash & 0x7fff_ffff))
        #expect(Frames.localNotificationId("\u{1F4A1}") >= 0)
    }
}
