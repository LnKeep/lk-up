import Capacitor
import Foundation
import os

/// `LkUpTrust` — the bridge between the server-trust hook and the web app (plan 5.3, phase 1
/// contracts §4). Mirrors `android/.../LkUpTrustPlugin.java`; the TypeScript side is
/// `src/trust-plugin.ts`.
///
/// Methods: `getPinned`, `setPinned({ fingerprint })`, `clearPinned`, `getPending`.
/// Events: `trustPrompt` `{ host, port, fingerprints }` (no pin yet, leaf first, CA last) and
/// `certificateChanged` `{ host, port, fingerprints, pinned }` (pin exists, nothing matched).
///
/// The pin lives in `UserDefaults.standard` under the key `@capacitor/preferences` uses for
/// `lkup.pinned_spki` (see `ServerTrustEvaluator.pinnedFingerprintKey`), so the JavaScript
/// `getPinnedFingerprint()` and this plugin always agree.
///
/// Registered from `LkUpBridgeViewController.capacitorDidLoad()` with `registerPluginInstance`
/// (Capacitor 7 auto-registers only the classes listed in `capacitor.config.json`, which come from
/// npm packages; in-app plugins register themselves).
@objc(LkUpTrustPlugin)
public final class LkUpTrustPlugin: CAPInstancePlugin, CAPBridgedPlugin {
    public let identifier = "LkUpTrustPlugin"
    public let jsName = "LkUpTrust"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getPinned", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPinned", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearPinned", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPending", returnType: CAPPluginReturnPromise),
    ]

    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "trust")

    /// `sha256:` + base64 of a 32-byte digest, exactly what `src/trust.ts` accepts.
    private static let fingerprintPattern = try? NSRegularExpression(pattern: "^sha256:[A-Za-z0-9+/]{43}=$")

    /// The instance loaded on the bridge; the trust hook posts through it. Main thread only
    /// (`didReceive challenge` and plugin calls both arrive there).
    private(set) static weak var shared: LkUpTrustPlugin?

    /// The last prompt nobody answered; cleared by `setPinned`, replaced by the next prompt.
    private static var pending: [String: Any]?

    public override func load() {
        super.load()
        LkUpTrustPlugin.shared = self
    }

    // MARK: - Methods

    @objc func getPinned(_ call: CAPPluginCall) {
        call.resolve(["fingerprint": ServerTrustEvaluator.pinnedFingerprint() ?? NSNull()])
    }

    @objc func setPinned(_ call: CAPPluginCall) {
        guard let fingerprint = call.getString("fingerprint"), LkUpTrustPlugin.isValidFingerprint(fingerprint) else {
            call.reject("fingerprint must be \"sha256:<base64>\"")
            return
        }
        UserDefaults.standard.set(fingerprint, forKey: ServerTrustEvaluator.pinnedFingerprintKey)
        LkUpTrustPlugin.pending = nil
        LkUpTrustPlugin.logger.notice("pinned \(fingerprint, privacy: .public)")
        call.resolve()
    }

    @objc func clearPinned(_ call: CAPPluginCall) {
        UserDefaults.standard.removeObject(forKey: ServerTrustEvaluator.pinnedFingerprintKey)
        LkUpTrustPlugin.logger.notice("pin cleared")
        call.resolve()
    }

    @objc func getPending(_ call: CAPPluginCall) {
        call.resolve(["prompt": LkUpTrustPlugin.pending ?? NSNull()])
    }

    // MARK: - Events (called by ServerTrustEvaluator)

    static func postTrustPrompt(host: String, port: Int, fingerprints: [String]) {
        let data: [String: Any] = ["host": host, "port": port, "fingerprints": fingerprints]
        pending = data
        guard let plugin = shared else {
            logger.error("trustPrompt for \(host, privacy: .public):\(port, privacy: .public) with no plugin loaded")
            return
        }
        // Retained until the web listener exists: the first fetch usually beats the React effect.
        plugin.notifyListeners("trustPrompt", data: data, retainUntilConsumed: true)
    }

    static func postCertificateChanged(host: String, port: Int, fingerprints: [String], pinned: String) {
        let data: [String: Any] = ["host": host, "port": port, "fingerprints": fingerprints, "pinned": pinned]
        guard let plugin = shared else {
            logger.error("certificateChanged for \(host, privacy: .public):\(port, privacy: .public) with no plugin loaded")
            return
        }
        plugin.notifyListeners("certificateChanged", data: data, retainUntilConsumed: true)
    }

    static func isValidFingerprint(_ value: String) -> Bool {
        guard let pattern = fingerprintPattern else { return false }
        let range = NSRange(value.startIndex..., in: value)
        return pattern.firstMatch(in: value, range: range) != nil
    }
}
