import Foundation
import Testing
@testable import LKUpPushKit

@Suite struct PushPayloadTests {
    /// What the relay puts on the wire (`apps/cloud/src/apns.ts`): `aps` for the system, `lkup` for us.
    private func userInfo(link: Any? = "/work-orders/01JABC", instance: Any? = "01JINSTANCE") -> [AnyHashable: Any] {
        var data: [String: Any] = ["id": "01JNOTE", "kind": "wo_assigned"]
        if let link { data["link"] = link }
        if let instance { data["instance_id"] = instance }
        return [
            "aps": ["alert": ["title": "North plant", "body": "WO-7 assigned to you"], "sound": "default"],
            "lkup": data,
        ]
    }

    @Test func aTapCarriesTheLinkAndTheServer() {
        let tap = PushPayload.tap(userInfo: userInfo())
        #expect(tap == PushTap(link: "/work-orders/01JABC", instanceId: "01JINSTANCE"))
        #expect(tap.event["link"] as? String == "/work-orders/01JABC")
        #expect(tap.event["instance_id"] as? String == "01JINSTANCE")
    }

    @Test func aPushWithoutAServerNamesNone() {
        let tap = PushPayload.tap(userInfo: userInfo(instance: nil))
        #expect(tap.instanceId == nil)
        #expect(tap.event.keys.sorted() == ["link"])
    }

    @Test func anEmptyOrOddInstanceIdReadsAsAbsent() {
        #expect(PushPayload.tap(userInfo: userInfo(instance: "")).instanceId == nil)
        #expect(PushPayload.tap(userInfo: userInfo(instance: 42)).instanceId == nil)
        #expect(PushPayload.tap(userInfo: userInfo(instance: "a\nb")).instanceId == nil)
        #expect(PushPayload.tap(userInfo: userInfo(instance: String(repeating: "x", count: 129))).instanceId == nil)
    }

    @Test func aLinkIsKeptOnlyAsAPathOfThisServer() {
        for bad: Any? in ["https://evil.example/x", "//evil.example/x", "work-orders/1", "/", "", 7, nil] {
            #expect(PushPayload.tap(userInfo: userInfo(link: bad)).link == "/notifications", "\(String(describing: bad))")
        }
        #expect(PushPayload.safeLink("/a") == "/a")
        #expect(PushPayload.safeLink("/work-orders/1?tab=parts#x") == "/work-orders/1?tab=parts#x")
    }

    @Test func aPushThatIsNotOursStillOpensTheNotificationList() {
        #expect(PushPayload.tap(userInfo: [:]) == PushTap(link: "/notifications", instanceId: nil))
        #expect(PushPayload.tap(userInfo: ["aps": ["alert": "hi"]]).link == "/notifications")
        #expect(PushPayload.tap(userInfo: ["lkup": "not an object"]).link == "/notifications")
    }
}
