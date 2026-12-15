import LKUpKit
import SwiftUI

/// The tabs of the app's window, in toolbar order.
enum MainTab: String, CaseIterable, Identifiable {
    case overview
    case setup
    case people
    case plantQR
    case settings
    case updates

    var id: Self { self }

    /// The tabs this build shows: the store build has no Updates tab (the App Store updates the app).
    static var visible: [MainTab] {
        Distribution.current().isAppStore ? allCases.filter { $0 != .updates } : allCases
    }

    var title: LocalizedStringKey {
        switch self {
        case .overview: return "Overview"
        case .setup: return "Setup"
        case .people: return "People"
        case .plantQR: return "Plant QR"
        case .settings: return "Settings"
        case .updates: return "Updates"
        }
    }

    /// ⌘1…⌘6 in the View menu.
    var shortcut: KeyEquivalent {
        KeyEquivalent(Character(String((Self.visible.firstIndex(of: self) ?? 0) + 1)))
    }
}

/// The app's one window (plan 5.3): everything the app shows, one tab at a time, the tabs as a
/// segmented control in the toolbar. The lamp's panel, the main menu and the Dock icon open it at a tab.
struct MainWindowView: View {
    var model: AppModel

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .frame(minWidth: 840, minHeight: 640)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Picker("Section", selection: Binding(get: { model.tab }, set: { model.select($0) })) {
                        ForEach(MainTab.visible) { tab in
                            Text(tab.title).tag(tab)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch model.tab {
        case .overview:
            OverviewView(model: model)
        case .setup:
            SetupAssistantView(model: model)
        case .people:
            if model.isAdminConnected {
                PeopleView(model: model)
            } else {
                NotConnectedView(model: model, title: "No people to show yet", systemImage: "person.2")
            }
        case .plantQR:
            PlantQRView(model: model)
        case .settings:
            SettingsView(model: model)
        case .updates:
            UpdatesView(model: model)
        }
    }
}

/// A tab that needs the running server and this app signed in as an administrator, before it has them.
struct NotConnectedView: View {
    var model: AppModel
    var title: LocalizedStringKey
    var systemImage: String

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: systemImage)
        } description: {
            if !model.prefs.onboarded {
                Text("The server is not set up yet. The assistant installs it and walks you through the first settings.")
            } else if !model.state.isRunning {
                Text("The server is not running.")
            } else {
                Text("This app is not connected as an admin. Enter an admin invite code once.")
            }
        } actions: {
            if !model.prefs.onboarded {
                Button("Set up LineKeeper Up…") { model.showSetup() }
                    .buttonStyle(.borderedProminent)
            } else {
                Button("Overview") { model.select(.overview) }
            }
        }
    }
}
