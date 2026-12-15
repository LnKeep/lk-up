import Capacitor
import UIKit
import WebKit

/// `Main.storyboard` instantiates this class instead of `CAPBridgeViewController` so the app can
/// put a server-trust hook in front of Capacitor's WKWebView navigation delegate and register the
/// in-app `LkUpTrust` plugin (plan 5.3).
///
/// `CAPBridgeViewController.loadView()` creates the web view, assigns Capacitor's
/// `WebViewDelegationHandler` as `navigationDelegate`, builds the bridge and then calls
/// `capacitorDidLoad()` — the documented customization point, reached before the first load.
final class LkUpBridgeViewController: CAPBridgeViewController {
    /// `WKWebView.navigationDelegate` is weak; the wrapper must be owned here.
    private var trustDelegate: ServerTrustNavigationDelegate?

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        // Capacitor 7 auto-registers only the npm plugins listed in capacitor.config.json
        // (`packageClassList`); a plugin that lives in the app target registers itself here.
        bridge?.registerPluginInstance(LkUpTrustPlugin())
        bridge?.registerPluginInstance(LkUpBackgroundPlugin())
        bridge?.registerPluginInstance(LkUpAuthPlugin())
        bridge?.registerPluginInstance(LkUpNotifyServicePlugin())
        guard let webView = bridgedWebView, let original = webView.navigationDelegate else {
            return
        }
        let wrapper = ServerTrustNavigationDelegate(forwardingTo: original)
        trustDelegate = wrapper
        webView.navigationDelegate = wrapper
    }
}
