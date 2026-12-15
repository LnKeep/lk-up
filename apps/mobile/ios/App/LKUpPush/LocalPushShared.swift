import Foundation
import Security

/// The hand-off between the app and its notification extension (contracts §180.1 (d)): one app group, one
/// keychain item. Foundation and Security only, so that both targets compile it: the app's plugin
/// (`LkUpNotifyServicePlugin.swift`, part 5b) writes what the extension reads; the extension's reading side,
/// `GroupStore`, lives in `PushProvider.swift`.
///
/// What the group's `UserDefaults` hold: the server's https base url, the pin (copied from
/// `CapacitorStorage.lkup.pinned_spki` at each `start`), the person, the cursor, a `generation` the app bumps
/// when the token, the server or the person changes, the extension's state and the foreground lease. The
/// phone token is a keychain item whose access group is the app group, readable after the first unlock of a
/// boot and never leaving this phone (§174.1 (c)). `NEAppPushManager` holds the rest (`matchSSIDs`,
/// `providerConfiguration = { generation }`).
enum LocalPushShared {
    static let appGroup = "group.net.linekeeper.up"
    static let extensionBundleId = "net.linekeeper.up.push"
    /// Posted by the app after each change, so that a running provider re-reads at once whether or not iOS
    /// restarts it.
    static let changedNotification = "net.linekeeper.up.push.changed"

    static let keychainService = "net.linekeeper.up.notify"
    static let keychainAccount = "phone_token"

    enum Key {
        static let url = "notify.url"
        static let pin = "notify.pin"
        static let person = "notify.person"
        static let cursor = "notify.cursor"
        static let generation = "notify.generation"
        /// The extension's `off | connecting | connected | reconnecting | stopped`.
        static let state = "notify.state"
        static let stopReason = "notify.stop_reason"
        /// Seconds since 1970: the end of the lease the app writes while its page is in front.
        static let foregroundUntil = "notify.fg_until"
    }

    static func defaults() -> UserDefaults? {
        UserDefaults(suiteName: appGroup)
    }

    /// The build holds the App Groups entitlement for `appGroup` (§180.3): `containerURL` is `nil` without it,
    /// and `UserDefaults(suiteName:)` would then quietly be the app's own, unshared defaults. Checked once.
    static let isGroupAvailable: Bool =
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) != nil

    /// Every key the app wrote into the group (`stop()`, sign-out).
    static func clearGroup() {
        guard isGroupAvailable, let defaults = defaults() else { return }
        for key in [
            Key.url, Key.pin, Key.person, Key.cursor, Key.generation, Key.state, Key.stopReason, Key.foregroundUntil,
        ] {
            defaults.removeObject(forKey: key)
        }
    }

    // MARK: - The phone token

    enum TokenRead: Equatable {
        case found(String)
        case notFound
        /// The keychain cannot be read now: before the first unlock after a reboot (`errSecInteractionNotAllowed`)
        /// or in a build without the entitlement. Tried again later.
        case unavailable
    }

    private static func tokenQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrAccessGroup as String: appGroup,
        ]
    }

    static func readToken() -> TokenRead {
        var query = tokenQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &result) {
        case errSecSuccess:
            guard let data = result as? Data, let token = String(data: data, encoding: .utf8), !token.isEmpty else {
                return .notFound
            }
            return .found(token)
        case errSecItemNotFound:
            return .notFound
        default:
            return .unavailable
        }
    }

    /// Replaces the item. `AfterFirstUnlockThisDeviceOnly`: a provider started at boot reads it once the phone
    /// has been unlocked, and a backup restored on another phone carries none.
    @discardableResult
    static func saveToken(_ token: String) -> Bool {
        SecItemDelete(tokenQuery() as CFDictionary)
        var item = tokenQuery()
        item[kSecValueData as String] = Data(token.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    static func deleteToken() {
        SecItemDelete(tokenQuery() as CFDictionary)
    }

    // MARK: - The Darwin notification

    /// Tells a running provider that something changed.
    static func postChanged() {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(changedNotification as CFString),
            nil,
            nil,
            true
        )
    }
}
