import Foundation
import Testing
import UserNotifications
@testable import LKUpPushKit

private final class RecordingCenter: NoticeCenter {
    private(set) var added: [UNNotificationRequest] = []
    func add(_ request: UNNotificationRequest) { added.append(request) }
}

@Suite struct NoticePosterTests {
    private let frame = Sample.frame("01K8X2ZV9Q5M3N7P1R4T6W8Y0A", title: "Press 4", text: "Order 12 assigned", link: "/work-orders/9")

    @Test func theIdentifierIsTheLocalNotificationIdSoANoteAndAFrameReplaceEachOther() {
        let request = NoticeBuilder.request(for: frame, alert: true)
        #expect(request.identifier == "1262979097")
        // The LocalNotifications plugin reads it back as `Int(request.identifier)`.
        #expect(Int(request.identifier) == 1_262_979_097)
        #expect(request.trigger == nil)
    }

    @Test func everyOverdueFrameSharesTheKindsOneIdentifierSoTheNextReplacesIt() {
        func overdue(_ id: String, _ text: String) -> Frame {
            Frame(id: id, kind: "wo_overdue", title: "", text: text, link: "/work-orders/\(id)", createdAt: 1, siteId: nil)
        }
        let first = NoticeBuilder.request(for: overdue("01A", "WO-1 is overdue"), alert: true)
        let second = NoticeBuilder.request(for: overdue("01B", "WO-2 is overdue"), alert: true)
        #expect(first.identifier == second.identifier)
        #expect(first.identifier == String(Frames.localNotificationId("kind:wo_overdue")))
        #expect(second.content.body == "WO-2 is overdue")
        let digest = Frame(id: "01D", kind: "daily_digest", title: "", text: "d", link: nil, createdAt: 1, siteId: nil)
        #expect(NoticeBuilder.request(for: digest, alert: true).identifier == String(Frames.localNotificationId("kind:daily_digest")))
    }

    @Test func theCollapseKeyMatchesTheSchemaAndLeavesOtherKindsAlone() {
        #expect(Frames.collapsedKinds == ["wo_overdue", "daily_digest"])
        #expect(Frames.collapseKey(frame) == frame.id)
        #expect(NoticeBuilder.request(for: frame, alert: true).identifier == String(Frames.localNotificationId(frame.id)))
    }

    @Test func theTitleAndTheBodyAreTheFramesWords() {
        let content = NoticeBuilder.request(for: frame, alert: true).content
        #expect(content.title == "Press 4")
        #expect(content.body == "Order 12 assigned")
    }

    @Test func aFrameWithoutATitleSaysLineKeeperUp() {
        let content = NoticeBuilder.request(for: Sample.frame("a", title: ""), alert: true).content
        #expect(content.title == "LineKeeper Up")
    }

    @Test func theTapCarriesTheLinkAsHrefTheShapeThePluginReportsAsExtra() {
        let content = NoticeBuilder.request(for: frame, alert: true).content
        #expect(content.userInfo as? [String: String] == ["href": "/work-orders/9"])
    }

    @Test func aFrameWithoutALinkOpensTheNotificationList() {
        let none = NoticeBuilder.request(for: Sample.frame("a", link: nil), alert: true).content
        #expect(none.userInfo["href"] as? String == "/notifications")
        // Whatever reaches the builder is made a path again, never a foreign address.
        let foreign = NoticeBuilder.request(for: Sample.frame("a", link: "//evil.example/x"), alert: true).content
        #expect(foreign.userInfo["href"] as? String == "/notifications")
    }

    @Test func aLiveFrameAndTheNewestOfABacklogAreActiveWithTheDefaultSound() {
        let content = NoticeBuilder.request(for: frame, alert: true).content
        #expect(content.interruptionLevel == .active)
        #expect(content.sound == .default)
    }

    @Test func theRestOfABacklogIsPassiveAndSilent() {
        let content = NoticeBuilder.request(for: frame, alert: false).content
        #expect(content.interruptionLevel == .passive)
        #expect(content.sound == nil)
    }

    @Test func thePosterHandsTheRequestToTheCentre() {
        let center = RecordingCenter()
        let poster = NoticePoster(center: center)
        poster.post(frame, alert: true)
        poster.post(Sample.frame("b"), alert: false)
        #expect(center.added.map(\.identifier) == [
            String(Frames.localNotificationId(frame.id)),
            String(Frames.localNotificationId("b")),
        ])
        #expect(center.added.map(\.content.interruptionLevel) == [.active, .passive])
    }
}
