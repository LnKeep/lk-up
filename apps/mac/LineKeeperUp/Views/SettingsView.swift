import AppKit
import LKUpKit
import SwiftUI

struct SettingsView: View {
    var model: AppModel
    @State private var port: String
    @State private var dataDirPath: String
    @State private var applying = false

    init(model: AppModel) {
        self.model = model
        _port = State(initialValue: String(model.prefs.port))
        _dataDirPath = State(initialValue: model.prefs.dataDirPath)
    }

    private var dirty: Bool {
        Int(port) != model.prefs.port || dataDirPath != model.prefs.dataDirPath
    }

    var body: some View {
        Form {
            Section {
                LabeledContent("Port") {
                    TextField("Port", text: $port, prompt: Text(verbatim: "8420"))
                        .labelsHidden()
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 90)
                        .multilineTextAlignment(.trailing)
                }
                LabeledContent("Data folder") {
                    HStack {
                        Text(verbatim: dataDirPath).lineLimit(1).truncationMode(.middle)
                        if !model.distribution.isAppStore { Button("Choose…") { chooseFolder() } }
                        Button("Show") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: dataDirPath)]) }
                    }
                }
                if model.distribution.isAppStore {
                    Text("The data folder is inside this app's container, the only place the sandbox lets the server write. Automatic copies below go to a folder you choose, for example on another disk.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Spacer()
                        Button("Import an older install…") { Task { await model.importOlderInstall() } }
                            .disabled(model.busy)
                    }
                } else {
                    Text("Changing the folder points the server at another data set: a new one is created there if it is empty, and phones must connect again to the new server. Move the old folder first if you want to keep the data.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                HStack {
                    Spacer()
                    Button("Apply and restart server") { apply() }
                        .disabled(!dirty || applying || Int(port).map { !(1...65535).contains($0) } ?? true)
                }
            } header: {
                Text("Server")
            }
            Section {
                LabeledContent("Copy to") {
                    HStack {
                        Text(verbatim: model.backupStatus.folderPath ?? "—").lineLimit(1).truncationMode(.middle)
                        Button(model.backupStatus.isConfigured ? "Change…" : "Choose folder…") { model.chooseBackupFolder() }
                        if model.backupStatus.isConfigured {
                            Button("Stop copying") { Task { await model.stopBackupCopies() } }
                        }
                    }
                }
                if model.backupStatus.isConfigured {
                    LabeledContent("Last copy") { BackupStatusText(status: model.backupStatus) }
                    HStack {
                        Spacer()
                        if let destination = model.backupDestination {
                            Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([destination]) }
                        }
                        Button(model.backupCopying ? "Copying…" : "Copy now") { Task { await model.copyBackupsNow(force: true) } }
                            .disabled(model.backupCopying)
                    }
                }
                Text("Every day LineKeeper Up takes a snapshot of the database and copies it, the journal and the attachments into this folder, keeping the last 14 snapshots. Choose a folder on another disk, a NAS or a synced folder such as iCloud Drive or Dropbox. The server's keys are not copied.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } header: {
                Text("Backups")
            }
            Section {
                Picker("Language", selection: Binding(get: { model.prefs.language }, set: { model.setLanguage($0) })) {
                    Text("Same as macOS").tag(AppLanguage.system)
                    Text(verbatim: "English").tag(AppLanguage.en)
                    Text(verbatim: "Español").tag(AppLanguage.es)
                }
                if model.languageChangePending {
                    HStack {
                        Text("The new language appears after the app is reopened.")
                            .font(.caption).foregroundStyle(.secondary)
                        Spacer()
                        Button("Reopen now") { model.relaunch() }.controlSize(.small)
                    }
                }
                Text("The web app and the phones have their own language setting.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Toggle("Show in the Dock", isOn: Binding(get: { model.prefs.showInDock }, set: { model.setShowInDock($0) }))
                Text("Off: the app lives in the menu bar and appears in the Dock, with its menu, only while its window is open.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } header: {
                Text("This app")
            }
            Section {
                LabeledContent("Background item") {
                    HStack {
                        Text(agentStatusText).font(.caption)
                        Button("Login Items…") { model.openLoginItems() }.controlSize(.small)
                    }
                }
                LabeledContent("Server binary") {
                    Text(verbatim: (model.manager.bundledBinary?.path ?? "—") + (model.bundledServerVersion.map { " (v\($0))" } ?? ""))
                        .font(.caption).textSelection(.enabled)
                }
                LabeledContent("Logs") {
                    HStack {
                        Text(verbatim: model.paths.logsDir.path).font(.caption)
                        Button("Open") { model.openLogs() }.controlSize(.small)
                    }
                }
                if let identity = model.identity {
                    LabeledContent("This app's node") { Text(verbatim: identity.nodeId).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
                }
            } header: {
                Text("Where things are")
            }
        }
        .formStyle(.grouped)
        .frame(minWidth: 480, minHeight: 380)
    }

    private var agentStatusText: LocalizedStringKey {
        switch model.agentStatus {
        case .enabled: return "LineKeeper Up in Login Items, on"
        case .requiresApproval: return "Switched off in Login Items"
        case .notRegistered, .notFound: return "Not registered (the server is stopped)"
        }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.prompt = String(localized: "Use this folder")
        if panel.runModal() == .OK, let url = panel.url { dataDirPath = url.path }
    }

    private func apply() {
        guard let portNumber = Int(port) else { return }
        applying = true
        Task {
            await model.applySettings(port: portNumber, dataDirPath: dataDirPath)
            applying = false
        }
    }
}

/// Placeholder (plan 5.3): shows the versions and where releases live. Signed automatic updates are a separate task.
struct UpdatesView: View {
    var model: AppModel

    var body: some View {
        Form {
            Section {
                LabeledContent("App version") { Text(verbatim: model.appVersion) }
                LabeledContent("Bundled server") { Text(verbatim: model.bundledServerVersion ?? "—") }
                LabeledContent("Running server") { Text(verbatim: model.health?.version ?? "—") }
            }
            Section {
                Text("Automatic signed updates are not available yet. New versions are published as a disk image; download it, drag the app to Applications and open it: the server restarts with the new version by itself.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack {
                    Spacer()
                    Button("Open the download page") {
                        NSWorkspace.shared.open(Links.downloads)
                    }
                }
            }
        }
        .formStyle(.grouped)
    }
}
