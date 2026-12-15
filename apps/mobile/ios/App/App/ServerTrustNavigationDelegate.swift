import Foundation
import WebKit
import os

/// How the app answers a TLS server-trust challenge (plan 5.3, phase 1 contracts §4).
enum TrustDecision {
    /// Accept the presented chain because a certificate in it carries the pinned SPKI.
    case accept
    /// Refuse the connection: no pin yet (a `trustPrompt` was posted) or nothing matched the pin
    /// (a `certificateChanged` was posted).
    case reject
}

enum ServerTrustEvaluator {
    /// `@capacitor/preferences` stores `Preferences.set({ key })` in `UserDefaults.standard` under
    /// `"<group>.<key>"`; the default group is `CapacitorStorage` (see `capacitor.config.ts`).
    static let pinnedFingerprintKey = "CapacitorStorage.lkup.pinned_spki"

    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "trust")

    static func pinnedFingerprint() -> String? {
        return UserDefaults.standard.string(forKey: pinnedFingerprintKey)
    }

    /// The decision, made here and nowhere else:
    ///  - a pin exists and any certificate in the chain carries it → `.accept`
    ///    (WebKit then trusts the plant CA without a hostname check, so IP changes and Tailscale
    ///    addresses keep working);
    ///  - a pin exists and nothing matches → `.reject` + `certificateChanged` event;
    ///  - no pin → `trustPrompt` event with the chain (leaf first, CA last) + `.reject` until the
    ///    person confirms in the web app (`LkUpTrust.setPinned`) and the request is retried.
    /// There is no "system default" branch on purpose: inside the app every TLS peer is the plant
    /// server, and the pin, not the platform store, is the anchor.
    static func evaluate(_ trust: SecTrust, host: String, port: Int) -> TrustDecision {
        let pinned = pinnedFingerprint()
        let observed = SpkiPinning.fingerprints(of: trust)
        guard let pinned else {
            logger.notice(
                "no pin yet for \(host, privacy: .public):\(port, privacy: .public): prompting with \(observed.joined(separator: ","), privacy: .public)"
            )
            LkUpTrustPlugin.postTrustPrompt(host: host, port: port, fingerprints: observed)
            return .reject
        }
        if observed.contains(pinned) {
            logger.debug("pin matched for \(host, privacy: .public):\(port, privacy: .public)")
            return .accept
        }
        logger.error(
            "certificate changed for \(host, privacy: .public):\(port, privacy: .public): pinned=\(pinned, privacy: .public) observed=\(observed.joined(separator: ","), privacy: .public)"
        )
        LkUpTrustPlugin.postCertificateChanged(host: host, port: port, fingerprints: observed, pinned: pinned)
        return .reject
    }
}

/// Forwarding `WKNavigationDelegate` that answers `webView(_:didReceive:completionHandler:)` and
/// passes every other delegate message to Capacitor's own `WebViewDelegationHandler`, which does
/// not implement the challenge callback. `LkUpBridgeViewController.capacitorDidLoad()` installs it.
final class ServerTrustNavigationDelegate: NSObject, WKNavigationDelegate {
    private weak var forwardee: (any WKNavigationDelegate)?

    init(forwardingTo forwardee: any WKNavigationDelegate) {
        self.forwardee = forwardee
        super.init()
    }

    // WebKit checks `responds(to:)` for each optional delegate method when the delegate is assigned,
    // so the wrapper must claim everything the original handler implements.
    override func responds(to aSelector: Selector!) -> Bool {
        if super.responds(to: aSelector) {
            return true
        }
        return forwardee?.responds(to: aSelector) ?? false
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        if let forwardee, forwardee.responds(to: aSelector) {
            return forwardee
        }
        return super.forwardingTarget(for: aSelector)
    }

    /// Every challenge is counted and logged (`log stream --predicate 'subsystem == "net.linekeeper.up"'`
    /// or Console.app on a connected phone). Whether WebKit routes a WebSocket handshake through
    /// this callback is unknown until the phone probe (`/probe`, row "WebSocket") runs: if the
    /// socket row fails while fetch passes and no challenge is logged at that moment, sockets bypass
    /// the delegate and the live channel must use SSE (plan 5.3).
    private static var challengeCount = 0
    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "trust")

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let space = challenge.protectionSpace
        Self.challengeCount += 1
        Self.logger.notice(
            "challenge #\(Self.challengeCount, privacy: .public) \(space.authenticationMethod, privacy: .public) \(space.protocol ?? "-", privacy: .public)://\(space.host, privacy: .public):\(space.port, privacy: .public) previousFailures=\(challenge.previousFailureCount, privacy: .public)"
        )
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = space.serverTrust else {
            // Client certificates and HTTP auth are not used by the LineKeeper Up server.
            completionHandler(.performDefaultHandling, nil)
            return
        }
        // `.useCredential` is honoured by WebKit's networking process only where App Transport
        // Security does not apply: private addresses, unqualified names, `.local`. For a DNS name or
        // a public address ATS re-checks the chain against the system trust store and fails the
        // handshake with `bad_certificate` whatever the app answered (iOS 27, 2026-10-08; exceptions
        // set on the trust object do not reach that process either). Hence
        // `NSAllowsArbitraryLoadsInWebContent` in Info.plist: every request of this app is web
        // content, the server is HTTPS-only, and the pin above is the anchor ATS would otherwise be.
        switch ServerTrustEvaluator.evaluate(trust, host: space.host, port: space.port) {
        case .accept:
            completionHandler(.useCredential, URLCredential(trust: trust))
        case .reject:
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}
