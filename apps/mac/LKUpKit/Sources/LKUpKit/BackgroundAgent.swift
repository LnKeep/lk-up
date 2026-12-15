import Foundation
import ServiceManagement

/// Where the server's background item stands; `SMAppService.Status` without the framework, so tests
/// can use a fake.
public enum BackgroundAgentStatus: String, Sendable, Equatable {
    case notRegistered
    case enabled
    /// Registered, but switched off in System Settings → General → Login Items.
    case requiresApproval
    /// What `SMAppService` answers for an item that was never registered from this app (seen on macOS
    /// 27 before the first `register()`), and for a plist the bundle lacks; `register()` tells them apart.
    case notFound
}

/// The server as the app's own background item (plan 5.3): the job's plist lives inside the app bundle
/// (`Contents/Library/LaunchAgents`) and macOS lists it under Login Items as LineKeeper Up, with the
/// app's icon, instead of an anonymous `lkup-server` in `~/Library/LaunchAgents`.
public protocol BackgroundAgent: Sendable {
    var status: BackgroundAgentStatus { get }
    /// Registers and loads the job (`RunAtLoad` starts the server). Registering an enabled job is a no-op.
    func register() throws
    /// Unloads the job and removes it from Login Items: the server stops and stays down until `register`.
    func unregister() async throws
}

/// `SMAppService.agent(plistName:)` for the plist the build copies into the bundle
/// (`apps/mac/LaunchAgents/`, scripts/embed-server.sh).
public struct AppServiceAgent: BackgroundAgent {
    /// Not the old LaunchAgent's `net.linekeeper.up.server`: macOS keeps that label attributed to the old
    /// item, and registering it again failed with "Operation not permitted" (2026-09-26).
    /// Derived from the bundle identifier (`Distribution`), so a test build with its own identifier never
    /// registers the label of an installed app.
    public static var label: String { Distribution.current().serverLabel }
    public static var plistName: String { Distribution.current().serverPlistName }
    /// Where the build puts the plist inside the app bundle.
    public static let bundleSubdirectory = "Contents/Library/LaunchAgents"

    public var plistName: String

    public init(plistName: String = AppServiceAgent.plistName) {
        self.plistName = plistName
    }

    private var service: SMAppService { SMAppService.agent(plistName: plistName) }

    public var status: BackgroundAgentStatus {
        switch service.status {
        case .notRegistered: return .notRegistered
        case .enabled: return .enabled
        case .requiresApproval: return .requiresApproval
        case .notFound: return .notFound
        @unknown default: return .notFound
        }
    }

    public func register() throws {
        let service = self.service
        if service.status == .enabled { return }
        do {
            try service.register()
        } catch let error as NSError where error.code == kSMErrorAlreadyRegistered {
            return
        }
    }

    public func unregister() async throws {
        let service = self.service
        guard service.status != .notRegistered else { return }
        try await service.unregister()
    }

    /// System Settings → General → Login Items, where the person switches the item back on.
    public static func openLoginItemsSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }
}
