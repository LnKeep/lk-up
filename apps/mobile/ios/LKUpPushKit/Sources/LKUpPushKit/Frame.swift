import Foundation

/// One notification frame of `GET /api/notify/stream` (contracts §174.3): the in-app line and nothing more.
/// `link` is a path the client joins to its server, or nil when the frame carried none.
public struct Frame: Equatable {
    public let id: String
    public let kind: String
    public let title: String
    public let text: String
    public let link: String?
    public let createdAt: Int64
    public let siteId: String?

    public init(
        id: String,
        kind: String,
        title: String,
        text: String,
        link: String?,
        createdAt: Int64,
        siteId: String?
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.text = text
        self.link = link
        self.createdAt = createdAt
        self.siteId = siteId
    }
}

public enum Frames {
    /// The frame in an `event: notification` body, or nil when it is not one. As the web's stream client and
    /// the Android service (`Frame.kt`) require: a non-empty string `id`, a string `kind` and `text` and a
    /// number `created_at`; a `title` that is not a string reads as empty, a `site_id` that is not a string
    /// as nil, a `link` that is not a path on the server (`^/[^/]`, never `//host`) as nil.
    public static func parse(_ json: String) -> Frame? {
        guard let object = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else {
            return nil
        }
        guard let id = object["id"] as? String, !id.isEmpty,
              let kind = object["kind"] as? String,
              let text = object["text"] as? String,
              let at = number(object["created_at"])
        else {
            return nil
        }
        return Frame(
            id: id,
            kind: kind,
            title: object["title"] as? String ?? "",
            text: text,
            link: (object["link"] as? String).flatMap { isPath($0) ? $0 : nil },
            createdAt: at,
            siteId: object["site_id"] as? String
        )
    }

    /// A JSON number as a whole `Int64` (a fraction is cut off, as `Number.toLong()` does); a boolean, a
    /// string and anything out of range are not numbers.
    private static func number(_ raw: Any?) -> Int64? {
        guard let value = raw as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
        let double = value.doubleValue
        guard double.isFinite, double > -9.2e18, double < 9.2e18 else { return nil }
        return Int64(double)
    }

    /// A link is kept only as a path on the server, as `notify-live.ts` keeps it.
    private static func isPath(_ link: String) -> Bool {
        let scalars = Array(link.unicodeScalars)
        return scalars.count >= 2 && scalars[0] == "/" && scalars[1] != "/"
    }

    /// The notification id for a frame: `localNotificationId` of the web (contracts §139.5,
    /// `apps/mobile/src/local-notifications.ts`) and the server's `collapseNumber` (`push-relay.ts`), the
    /// FNV-1a hash over the UTF-16 units with the sign bit cleared, so that a §139.5 note, a frame and an
    /// APNs push of one notification replace each other on the phone (contracts §174.4, §180.2).
    public static func localNotificationId(_ id: String) -> Int32 {
        var hash: UInt32 = 0x811c_9dc5
        for unit in id.utf16 {
            hash ^= UInt32(unit)
            hash = hash &* 0x0100_0193
        }
        return Int32(hash & 0x7fff_ffff)
    }

    /// The daily job's batch kinds (contracts §194; `COLLAPSED_NOTIFICATION_KINDS` in `@lkup/schema`):
    /// one notification per kind on the phone, never one per row.
    public static let collapsedKinds: Set<String> = ["wo_overdue", "daily_digest"]

    /// The key a frame is posted under: `kind:<kind>` for a batch kind, the frame's own id otherwise
    /// (`notificationCollapseKey` of the schema), so a §139.5 note, a frame and an APNs push still meet.
    public static func collapseKey(_ frame: Frame) -> String {
        collapsedKinds.contains(frame.kind) ? "kind:\(frame.kind)" : frame.id
    }
}
