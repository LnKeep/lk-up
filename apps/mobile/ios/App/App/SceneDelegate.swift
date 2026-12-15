import Capacitor
import UIKit

/// UIScene life cycle, mandatory for apps built with the iOS 27 SDK (Apple TN3187). `Info.plist`
/// points the scene configuration at `Main.storyboard`, so UIKit instantiates the window and the
/// storyboard's initial view controller (`LkUpBridgeViewController`) itself; this class only
/// forwards the events Capacitor plugins used to receive through `AppDelegate`.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        // Deep links and universal links that launched the app arrive here instead of in
        // `application(_:open:options:)` (plan 5.8: `qr.linekeeper.net/a/<ulid>` later).
        if let context = connectionOptions.urlContexts.first {
            forward(url: context.url, options: context.options)
        }
        if let activity = connectionOptions.userActivities.first {
            forward(activity: activity)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            forward(url: context.url, options: context.options)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        forward(activity: userActivity)
    }

    // With the scene life cycle UIKit no longer calls the AppDelegate's active/inactive methods,
    // so the resign-active hold of plan 5.10 (contracts §13) lives here: with pending ops the
    // process stays alive up to ~25 s so a push already in flight in the WebView can finish.
    func sceneWillResignActive(_ scene: UIScene) {
        LkUpBackgroundPlugin.holdIfPending()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        LkUpBackgroundPlugin.releaseHold(why: "active again")
    }

    // The foreground lease (contracts §180.1 (e)): the page raises it while it is in front, and the app lowers
    // it itself when the scene leaves the screen, so a `visibilitychange` that never arrives cannot keep the
    // notification extension quiet.
    func sceneDidEnterBackground(_ scene: UIScene) {
        LkUpNotifyServicePlugin.clearForeground()
    }

    private func forward(url: URL, options: UIScene.OpenURLOptions) {
        var appOptions: [UIApplication.OpenURLOptionsKey: Any] = [
            .openInPlace: options.openInPlace,
        ]
        if let sourceApplication = options.sourceApplication {
            appOptions[.sourceApplication] = sourceApplication
        }
        if let annotation = options.annotation {
            appOptions[.annotation] = annotation
        }
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: appOptions)
    }

    private func forward(activity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(
            UIApplication.shared,
            continue: activity,
            restorationHandler: { _ in }
        )
    }
}
