import AppKit
import LKUpKit
import SwiftUI

/// The app: a regular macOS application (Dock icon, main menu, ⌘-Tab) that also lives under a lamp in
/// the menu bar. It has one window with tabs (`MainWindowView`, AppKit-hosted by `Windows`), opened at
/// a tab from the lamp's panel, the main menu or the Dock. Settings → "Show in the Dock" off makes it a
/// menu-bar-only accessory that shows its Dock icon and menu only while the window is open.
struct LineKeeperUpApp: App {
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        MenuBarExtra {
            MenuView(model: delegate.model)
        } label: {
            Image(nsImage: StatusIcon.image(for: delegate.model.state))
                .accessibilityLabel(Text("LineKeeper Up"))
        }
        .menuBarExtraStyle(.window)
        .commands {
            AppCommands(model: delegate.model)
        }
    }
}

/// The main menu: the application menu with About, Check for updates and Settings…, a View menu with
/// the window's tabs (⌘1…⌘6), a Server menu with the server's actions, Help. Edit and Window are the
/// system ones.
struct AppCommands: Commands {
    var model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .appInfo) {
            Button("About LineKeeper Up") { model.showAbout() }
            if !model.distribution.isAppStore {
                Button("Check for updates") { model.showUpdates() }
            }
        }
        CommandGroup(replacing: .appSettings) {
            Button("Settings…") { model.showSettings() }.keyboardShortcut(",")
        }
        CommandGroup(replacing: .newItem) {}
        // No documents: without this the File menu would be empty. The View menu lists the tabs where
        // the toolbar and sidebar items would be (the toolbar holds only the tabs).
        CommandGroup(replacing: .toolbar) {
            ForEach(MainTab.visible) { tab in
                Button(tab.title) { model.show(tab) }.keyboardShortcut(tab.shortcut)
            }
        }
        CommandGroup(replacing: .sidebar) {}
        // No Services submenu: macOS fills it with whatever other apps on that Mac offer, nothing of ours.
        CommandGroup(replacing: .systemServices) {}
        CommandMenu("Server") {
            ServerMenuItems(model: model)
        }
        CommandGroup(replacing: .help) {
            Button("LineKeeper Up Help") { model.openHelp() }
        }
    }
}

/// The Server menu's items; a view, so the labels and the enabled state follow the server.
private struct ServerMenuItems: View {
    var model: AppModel

    var body: some View {
        Button("Open web app") { model.openWebApp() }
            .keyboardShortcut("o")
            .disabled(model.primaryAddress == nil || !model.state.isRunning)
        Button("Backup now") { Task { await model.backupNow() } }
            .disabled(!model.isAdminConnected || model.busy)
        Divider()
        if model.state.isRunning || model.state == .starting {
            Button("Stop server") { Task { await model.stopServer() } }.disabled(model.busy)
        } else {
            Button("Start server") { Task { await model.startServer() } }.disabled(model.busy)
        }
        Button("Logs") { model.openLogs() }
        Divider()
        Button("Stop server and quit") { model.quit(stoppingServer: true) }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = AppModel()

    func applicationDidFinishLaunching(_ notification: Notification) {
        model.launch()
        Autopilot.runIfRequested(model: model)
        // SwiftUI builds the menu bar around this call; the View menu it keeps has nothing in it here.
        DispatchQueue.main.async { Self.pruneEmptyMenus() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { Self.pruneEmptyMenus() }
    }

    /// Drops top-level menus that hold only separators (SwiftUI's View menu when no command group
    /// fills it) and the doubled separators an emptied group leaves behind (Services in the app menu).
    static func pruneEmptyMenus() {
        guard let main = NSApp.mainMenu else { return }
        for item in main.items where item.submenu?.items.allSatisfy({ $0.isSeparatorItem || $0.isHidden }) == true {
            main.removeItem(item)
        }
        for menu in main.items.compactMap(\.submenu) {
            var previousWasSeparator = true
            for item in menu.items.filter({ !$0.isHidden }) {
                if item.isSeparatorItem, previousWasSeparator { menu.removeItem(item); continue }
                previousWasSeparator = item.isSeparatorItem
            }
            if let last = menu.items.last(where: { !$0.isHidden }), last.isSeparatorItem { menu.removeItem(last) }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    /// A click on the Dock icon (or a second launch) with no window on screen opens the window.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { model.showMain() }
        return true
    }
}
