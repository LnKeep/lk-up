import Foundation
import LKUpKit
import Observation

/// Settings → Language. `system` follows macOS; `en` and `es` are the languages the bundle ships (the
/// `.lproj` folders). The choice is the app's own `AppleLanguages` preference, the key System Settings →
/// General → Language & Region → Applications writes, so the two stay in step; macOS reads it once, when
/// the app opens, so a change shows after the app is reopened.
enum AppLanguage: String, CaseIterable, Identifiable {
    case system, en, es
    var id: String { rawValue }
    /// The languages the bundle offers, in the order macOS falls back through them.
    static let offered = ["en", "es"]

    /// `es-MX` → `.es`; `nil` or an unknown language → `.system`.
    init(appleLanguages: [String]?) {
        let base = appleLanguages?.first.map { String($0.split(separator: "-")[0]).lowercased() }
        self = base.flatMap(AppLanguage.init(rawValue:)) ?? .system
    }
}

/// What the app remembers between launches (UserDefaults). The node identity lives in the Keychain.
@MainActor
@Observable
final class Preferences {
    private let defaults: UserDefaults
    private let paths: ServerPaths

    private enum Key {
        // The background item reads these two as well (ServeLauncher).
        static let dataDir = PreferenceKey.dataDir
        static let port = PreferenceKey.port
        static let onboarded = "onboarded"
        static let setupTaskId = "setupTaskId"
        static let showInDock = "showInDock"
        static let registeredBuild = "registeredBuild"
        static let demoPlant = "demoPlant"
        // macOS reads this one at launch to pick the bundle's language (see AppLanguage).
        static let appleLanguages = "AppleLanguages"
    }

    /// True when the data folder, port or onboarded flag came from the command line (`-dataDir … -port …`,
    /// the argument domain): a test instance. Such a process must never touch the LaunchAgent by itself.
    let overriddenForThisRun: Bool

    var dataDirPath: String {
        didSet { defaults.set(dataDirPath, forKey: Key.dataDir) }
    }
    var port: Int {
        didSet { defaults.set(port, forKey: Key.port) }
    }
    var onboarded: Bool {
        didSet { defaults.set(onboarded, forKey: Key.onboarded) }
    }
    /// The work order the assistant created as the technician's first task, so the step tracks that one.
    var setupTaskId: String? {
        didSet { defaults.set(setupTaskId, forKey: Key.setupTaskId) }
    }
    /// Settings → "Show in the Dock" (on by default). Off: a menu-bar app whose Dock icon and main menu
    /// appear only while one of its windows is open.
    var showInDock: Bool {
        didSet { defaults.set(showInDock, forKey: Key.showInDock) }
    }

    /// The build (version and number) that registered the background item last: a different build takes
    /// the item out of launchd and registers it again, so launchd reads that build's plist.
    var registeredBuild: String? {
        didSet { defaults.set(registeredBuild, forKey: Key.registeredBuild) }
    }
    /// Store build, first run: fill the new plant with the demo plant (the server does it at its first start).
    var demoPlant: Bool {
        didSet { defaults.set(demoPlant, forKey: Key.demoPlant) }
    }
    /// Settings → Language; applied by macOS when the app is next opened (`languageAfterReopen`).
    var language: AppLanguage {
        didSet {
            if language == .system {
                defaults.removeObject(forKey: Key.appleLanguages)
            } else {
                defaults.set([language.rawValue], forKey: Key.appleLanguages)
            }
        }
    }

    init(defaults: UserDefaults = .standard, paths: ServerPaths) {
        self.defaults = defaults
        self.paths = paths
        let arguments = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        overriddenForThisRun = [Key.dataDir, Key.port, Key.onboarded].contains { arguments[$0] != nil }
        let storedDir = defaults.string(forKey: Key.dataDir)
        // The store build has one data folder, inside the group container.
        dataDirPath = paths.group == nil && storedDir?.isEmpty == false ? storedDir! : paths.defaultDataDir.path
        let storedPort = defaults.integer(forKey: Key.port)
        port = (1...65535).contains(storedPort) ? storedPort : ServerConfig.defaultPort
        onboarded = defaults.bool(forKey: Key.onboarded)
        setupTaskId = defaults.string(forKey: Key.setupTaskId)
        showInDock = defaults.object(forKey: Key.showInDock) == nil ? true : defaults.bool(forKey: Key.showInDock)
        registeredBuild = defaults.string(forKey: Key.registeredBuild)
        demoPlant = defaults.bool(forKey: Key.demoPlant)
        // Only the app's own domain: `defaults.array(forKey:)` would fall through to the system list.
        let own = Bundle.main.bundleIdentifier.flatMap { defaults.persistentDomain(forName: $0) }
        language = AppLanguage(appleLanguages: own?[Key.appleLanguages] as? [String])
    }

    /// The language the app shows once it is reopened: the chosen one, or for `system` what macOS picks for
    /// this bundle from the system's list (read from the global domain: the process's own list already
    /// carries the override).
    var languageAfterReopen: String {
        if language != .system { return language.rawValue }
        let system = defaults.persistentDomain(forName: UserDefaults.globalDomain)?[Key.appleLanguages] as? [String]
        return Bundle.preferredLocalizations(from: AppLanguage.offered, forPreferences: system ?? Locale.preferredLanguages).first ?? "en"
    }

    var dataDir: URL { URL(fileURLWithPath: dataDirPath, isDirectory: true) }
    var config: ServerConfig { ServerConfig(dataDir: dataDir, port: port) }
}
