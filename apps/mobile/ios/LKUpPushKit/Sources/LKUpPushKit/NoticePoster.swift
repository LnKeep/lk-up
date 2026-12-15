import Foundation
import UserNotifications

/// Where a frame becomes a notification. `alert` false: post it silently (the backlog but its newest).
public protocol FrameSink: AnyObject {
    func post(_ frame: Frame, alert: Bool)
}

/// A frame as the system's notification (contracts §180.2).
public enum NoticeBuilder {
    /// The words above a frame that names no site (the server fills `title` with the site's name).
    public static let fallbackTitle = "LineKeeper Up"

    /// - a batch kind (§194: overdue, digest) is posted under its kind's one identifier, so the next row
    ///   replaces it with its words (the extension has no language of its own to count them);
    /// - the identifier is `String(localNotificationId(id))`, so a §139.5 / §176 note, a frame and an APNs
    ///   push of one notification replace each other (§174.4), and the LocalNotifications plugin reads it
    ///   back as `id` (`Int(request.identifier)`);
    /// - `title` and `body` = `text` are the person's words as the server wrote them (no language of its
    ///   own: the extension has none);
    /// - `userInfo` is `{ href }` — the link only as a path (`^/[^/]`), else `/notifications`. The plugin
    ///   reports `userInfo` as the notification's `extra` (it prefers a `cap_extra` key and falls back to the
    ///   whole dictionary), so a tap routes through §139.5's `onLocalNotificationOpened`;
    /// - a live frame and the newest of a backlog are `.active` with the default sound, the rest of a
    ///   backlog `.passive` and silent.
    public static func request(for frame: Frame, alert: Bool) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = frame.title.isEmpty ? fallbackTitle : frame.title
        content.body = frame.text
        content.userInfo = ["href": PushPayload.safeLink(frame.link)]
        content.sound = alert ? .default : nil
        content.interruptionLevel = alert ? .active : .passive
        return UNNotificationRequest(
            identifier: String(Frames.localNotificationId(Frames.collapseKey(frame))),
            content: content,
            trigger: nil
        )
    }
}

/// `UNUserNotificationCenter`, as far as the poster needs it.
public protocol NoticeCenter: AnyObject {
    func add(_ request: UNNotificationRequest)
}

/// The system's centre. Created only inside the extension: `UNUserNotificationCenter.current()` needs a
/// bundle, which the Mac test process has not.
public final class SystemNoticeCenter: NoticeCenter {
    public init() {}

    public func add(_ request: UNNotificationRequest) {
        // A refusal (notifications switched off in the system) is the person's choice; the frame is acked.
        UNUserNotificationCenter.current().add(request) { _ in }
    }
}

public final class NoticePoster: FrameSink {
    private let center: NoticeCenter

    public init(center: NoticeCenter) {
        self.center = center
    }

    public func post(_ frame: Frame, alert: Bool) {
        center.add(NoticeBuilder.request(for: frame, alert: alert))
    }
}
