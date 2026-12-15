import AuthenticationServices
import Capacitor
import Foundation
import UIKit
import os

/// `LkUpAuth` — single sign-on through the system sheet (contracts §120.14). The TypeScript side
/// is `apps/web/src/lib/sso-native.ts`.
///
/// Methods: `isAvailable() -> { available }` (iOS 17.4+, where the `.https` callback exists) and
/// `start({ url, host, path }) -> { url }`. The sheet intercepts the redirect to
/// `https://<host><path>` without loading it, so the address needs no certificate trust on the
/// phone; the returned `url` carries the authorization code and goes straight to the server.
/// Reject codes: `cancelled` (the person closed the sheet) and `failed` (anything else).
///
/// The URL is never logged; only the outcome category is.
@objc(LkUpAuthPlugin)
public final class LkUpAuthPlugin: CAPInstancePlugin, CAPBridgedPlugin {
    public let identifier = "LkUpAuthPlugin"
    public let jsName = "LkUpAuth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
    ]

    private static let logger = Logger(subsystem: "net.linekeeper.up", category: "auth")

    /// Strong reference until the completion handler runs; the system does not retain the session.
    private var session: ASWebAuthenticationSession?
    private var anchorProvider: AnchorProvider?

    @objc func isAvailable(_ call: CAPPluginCall) {
        if #available(iOS 17.4, *) {
            call.resolve(["available": true])
        } else {
            call.resolve(["available": false])
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        guard #available(iOS 17.4, *) else {
            LkUpAuthPlugin.logger.notice("start: unavailable")
            call.reject("failed", "failed")
            return
        }
        guard let urlString = call.getString("url"),
              let url = URL(string: urlString),
              url.scheme?.lowercased() == "https",
              let host = call.getString("host"), !host.isEmpty,
              let path = call.getString("path"), !path.isEmpty
        else {
            LkUpAuthPlugin.logger.notice("start: bad arguments")
            call.reject("failed", "failed")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("failed", "failed")
                return
            }
            self.session?.cancel()
            let session = ASWebAuthenticationSession(
                url: url,
                callback: .https(host: host, path: path)
            ) { [weak self] callbackURL, error in
                // The handler runs on the main thread.
                self?.session = nil
                self?.anchorProvider = nil
                if let error = error {
                    if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                        LkUpAuthPlugin.logger.notice("sheet cancelled")
                        call.reject("cancelled", "cancelled")
                    } else {
                        LkUpAuthPlugin.logger.notice("sheet failed")
                        call.reject("failed", "failed")
                    }
                    return
                }
                guard let callbackURL = callbackURL else {
                    LkUpAuthPlugin.logger.notice("sheet failed: no url")
                    call.reject("failed", "failed")
                    return
                }
                LkUpAuthPlugin.logger.notice("sheet returned")
                call.resolve(["url": callbackURL.absoluteString])
            }
            let provider = AnchorProvider(window: self.bridge?.viewController?.view.window)
            session.presentationContextProvider = provider
            session.prefersEphemeralWebBrowserSession = false
            self.session = session
            self.anchorProvider = provider
            if !session.start() {
                self.session = nil
                self.anchorProvider = nil
                LkUpAuthPlugin.logger.notice("sheet failed to start")
                call.reject("failed", "failed")
            }
        }
    }
}

/// The bridge's window is the anchor; `ASPresentationAnchor()` is the fallback if it is gone.
private final class AnchorProvider: NSObject, ASWebAuthenticationPresentationContextProviding {
    private weak var window: UIWindow?

    init(window: UIWindow?) {
        self.window = window
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window ?? ASPresentationAnchor()
    }
}
