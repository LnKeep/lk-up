import AppKit
import SwiftUI

/// The app's window — an AppKit `NSWindow` hosting a SwiftUI view whose `.toolbar` becomes the
/// window's toolbar — and the app's presence in the Dock: a regular application (Dock icon, main
/// menu, ⌘-Tab) while `keepsDockIcon` is on or the window is open, a menu-bar-only accessory otherwise.
@MainActor
final class Windows {
    private var windows: [String: NSWindow] = [:]

    /// Settings → "Show in the Dock". Off: the Dock icon and the main menu appear only with a window.
    var keepsDockIcon = true {
        didSet { applyActivationPolicy() }
    }

    var openIds: [String] { Array(windows.keys).sorted() }

    func isOpen(_ id: String) -> Bool { windows[id] != nil }

    /// Opens (or brings to the front) the window `id`. It opens at `size` the first time and then where
    /// and as large as the person left it (the frame is saved under `id`); the content's minimum size
    /// is the window's minimum.
    func show<Content: View>(id: String, title: String, size: CGSize, @ViewBuilder content: () -> Content) {
        if let existing = windows[id] {
            bringToFront(existing)
            return
        }
        let host = NSHostingController(rootView: content())
        // Only the minimum: bridging the ideal size too would resize the window with every tab.
        // (NSHostingSizingOptions.preferredContentSize loops in Auto Layout here and crashes.)
        host.sizingOptions = [.minSize]
        host.sceneBridgingOptions = [.toolbars]
        let window = NSWindow(contentViewController: host)
        window.title = title
        window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        window.toolbarStyle = .unified
        // The toolbar's principal item (the tabs) is centred and must fit beside the title on both sides:
        // in Spanish the six tab titles did not, and NSToolbar dropped the control (2026-10-07). The
        // title stays on the window (Window menu, Mission Control), only its text in the bar is hidden.
        window.titleVisibility = .hidden
        window.isReleasedWhenClosed = false
        window.identifier = NSUserInterfaceItemIdentifier(id)
        window.setContentSize(size)
        window.center()
        window.setFrameAutosaveName(id)
        windows[id] = window
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
            Task { @MainActor in
                self?.windows[id] = nil
                self?.applyActivationPolicy()
            }
        }
        bringToFront(window)
    }

    func close(id: String) {
        windows[id]?.close()
        windows[id] = nil
        applyActivationPolicy()
    }

    private func bringToFront(_ window: NSWindow) {
        applyActivationPolicy()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Regular (Dock icon, main menu) whenever the icon is wanted or a window is open; accessory otherwise.
    func applyActivationPolicy() {
        let wanted: NSApplication.ActivationPolicy = keepsDockIcon || !windows.isEmpty ? .regular : .accessory
        if NSApp.activationPolicy() != wanted {
            NSApp.setActivationPolicy(wanted)
        }
    }
}
