import Foundation
import Security

/// The node identity as one generic-password item in the login keychain. An ad-hoc signed build gets a
/// new code identity on every rebuild, so macOS asks once per build whether the app may read the item;
/// a Developer ID build does not (apps/mac/README.md).
public struct KeychainIdentityStore: IdentityStore {
    public var service: String
    public var account: String
    /// False in background runs (`--copy-backups`): a keychain dialog nobody answers must not hold the
    /// job; the read fails with `errSecInteractionNotAllowed` instead.
    public var allowsInteraction: Bool
    /// The Mac App Store build keeps the item in the data protection keychain (scoped to the app's own
    /// keychain access group, no prompts, nothing shared with a disk-image copy of the app).
    public var dataProtection: Bool

    /// The service is the app's bundle identifier, so a test build with its own identifier never reads
    /// or overwrites the item of an installed app.
    public init(
        service: String = Distribution.current().bundleIdentifier,
        account: String = "station-node",
        allowsInteraction: Bool = true,
        dataProtection: Bool = Distribution.current().isAppStore
    ) {
        self.service = service
        self.account = account
        self.allowsInteraction = allowsInteraction
        self.dataProtection = dataProtection
    }

    public struct KeychainError: Error, Equatable, Sendable {
        public var status: OSStatus
        public var message: String {
            (SecCopyErrorMessageString(status, nil) as String?) ?? "OSStatus \(status)"
        }
    }

    private func query(dataProtection: Bool) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if dataProtection { q[kSecUseDataProtectionKeychain as String] = true }
        return q
    }

    /// `errSecMissingEntitlement`: no keychain access group (a store build signed without its profile,
    /// which only a test run does); the legacy keychain serves then.
    private static let missingEntitlement: OSStatus = -34018

    public func load() throws -> NodeIdentity? {
        func read(_ dataProtection: Bool) -> (OSStatus, Data?) {
            var q = query(dataProtection: dataProtection)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            if !allowsInteraction {
                q[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
            }
            var item: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &item)
            return (status, item as? Data)
        }
        var (status, data) = read(dataProtection)
        if dataProtection, status == Self.missingEntitlement { (status, data) = read(false) }
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data else { throw KeychainError(status: status) }
        return try JSONDecoder().decode(NodeIdentity.self, from: data)
    }

    public func save(_ identity: NodeIdentity) throws {
        let data = try JSONEncoder().encode(identity)
        func write(_ dataProtection: Bool) -> OSStatus {
            let query = query(dataProtection: dataProtection)
            let update: [String: Any] = [kSecValueData as String: data]
            var status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
            if status == errSecItemNotFound {
                var add = query
                add[kSecValueData as String] = data
                add[kSecAttrLabel as String] = "LineKeeper Up station node"
                status = SecItemAdd(add as CFDictionary, nil)
            }
            return status
        }
        var status = write(dataProtection)
        if dataProtection, status == Self.missingEntitlement { status = write(false) }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func clear() throws {
        var status = SecItemDelete(query(dataProtection: dataProtection) as CFDictionary)
        if dataProtection, status == Self.missingEntitlement { status = SecItemDelete(query(dataProtection: false) as CFDictionary) }
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}
