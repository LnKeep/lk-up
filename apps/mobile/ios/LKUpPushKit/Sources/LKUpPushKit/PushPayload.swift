import Foundation

/// What a tap on an APNs notification hands to the web app (contracts §179.1 (e), §180.4).
public struct PushTap: Equatable {
    /// A path on the plant's server; `PushPayload.fallbackLink` when the push carried none usable.
    public let link: String
    /// The server that sent it (`GET /api/health` → `instance_id`), when the push names one.
    public let instanceId: String?

    public init(link: String, instanceId: String?) {
        self.link = link
        self.instanceId = instanceId
    }

    /// The plugin event `notifyOpened`: `{ link, instance_id? }`.
    public var event: [String: Any] {
        var data: [String: Any] = ["link": link]
        if let instanceId { data["instance_id"] = instanceId }
        return data
    }
}

public enum PushPayload {
    /// Where a tap goes when the push carries no usable link: the notification list.
    public static let fallbackLink = "/notifications"

    /// The relay sends `{ aps: { alert, sound }, lkup: { id, kind, link, instance_id } }` (§179.5), the
    /// strings of the notification's frame. `userInfo` is that dictionary as UNNotificationContent has it.
    public static let key = "lkup"

    /// The link only as a path of this server (`^/[^/]`, as the web app and §178.1 (g) keep it), else the
    /// notification list: a tap never leaves the app's server.
    public static func safeLink(_ raw: Any?) -> String {
        guard let text = raw as? String else { return fallbackLink }
        let units = Array(text.unicodeScalars)
        guard units.count >= 2, units[0] == "/", units[1] != "/" else { return fallbackLink }
        return text
    }

    /// An `instance_id` is a short printable string; anything else reads as absent.
    static func instanceId(_ raw: Any?) -> String? {
        guard let text = raw as? String, !text.isEmpty, text.count <= 128 else { return nil }
        if text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) { return nil }
        return text
    }

    /// The tap's link and server from a push's `userInfo`. A push without the `lkup` object (not ours, or
    /// a broken relay) still opens the app, on the notification list.
    public static func tap(userInfo: [AnyHashable: Any]) -> PushTap {
        let data = userInfo[key] as? [AnyHashable: Any]
        return PushTap(link: safeLink(data?["link"]), instanceId: instanceId(data?["instance_id"]))
    }
}
