import LKUpKit
import SwiftUI

/// The window's first tab (plan 5.3): the server's state and what is wrong with it, the setup progress
/// while it is not finished, the web app, the server's addresses and fingerprint, and the backups —
/// what the lamp's panel shows, with nothing folded away.
struct OverviewView: View {
    var model: AppModel

    var body: some View {
        Form {
            Section {
                header
                if let notice = model.notice {
                    NoticeView(notice: notice, model: model)
                }
                if model.prefs.onboarded {
                    ServerProblems(model: model)
                    if model.state.isRunning, model.pairing == .needsInvite {
                        InvitePrompt(model: model)
                    }
                }
            }
            if model.prefs.onboarded {
                if !model.setup.isFinished {
                    Section {
                        SetupProgressCard(model: model)
                    }
                }
                webApp
                server
                backups
            } else {
                Section {
                    Text("The server is not set up yet. The assistant installs it and walks you through the first settings.")
                        .fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Spacer()
                        Button("Set up LineKeeper Up…") { model.showSetup() }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .task { await model.refresh() }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Lamp(state: model.state).scaleEffect(1.6).frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                Text("LineKeeper Up").font(.title2).fontWeight(.semibold)
                StateText(state: model.state, port: model.config.port)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Text(verbatim: "v\(model.appVersion)").font(.caption).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 4)
    }

    private var webApp: some View {
        Section {
            if model.state.isRunning, model.trustedInBrowsers == false {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Safari and Chrome do not trust this server yet: the browser will show a warning until you trust the certificate (below).")
                        .foregroundStyle(Color(nsColor: StatusIcon.warn))
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Trust certificate") { Task { await model.trustInBrowsers() } }
                        .disabled(model.fingerprint == nil || model.busy)
                        .help(model.distribution.isAppStore
                            ? Text("Saves a certificate profile that you install in System Settings, so Safari and Chrome open the web app without a warning.")
                            : Text("Adds the server's certificate to this Mac's keychain, so Safari and Chrome open the web app without a warning. macOS asks for your login password once."))
                }
            }
            if let name = model.signedInAs {
                LabeledContent("Signed in as") { Text(verbatim: name) }
            }
            HStack {
                Text("Assets, requests, work orders and people live in the web app.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button {
                    model.openWebApp()
                } label: {
                    Label("Open web app", systemImage: "safari")
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.primaryAddress == nil || !model.state.isRunning)
                .help(Text("Opens the web app in your browser and signs you in as the administrator."))
            }
        } header: {
            Text("Web app")
        }
    }

    private var server: some View {
        Section {
            if let health = model.health {
                LabeledContent("Journal") { JournalText(health: health) }
            }
            if !model.addresses.isEmpty {
                LabeledContent("Addresses") {
                    VStack(alignment: .trailing, spacing: 4) {
                        ForEach(model.addresses, id: \.self) { address in
                            CopyRow(label: nil, value: address, fill: false, onCopy: model.copy)
                        }
                    }
                }
            }
            if let fp = model.fingerprint {
                LabeledContent("CA fingerprint") {
                    CopyRow(label: nil, value: fp, fill: false, onCopy: model.copy)
                }
            }
            HStack {
                Spacer()
                Button("Logs") { model.openLogs() }
                if model.state.isRunning || model.state == .starting {
                    Button("Stop server") { Task { await model.stopServer() } }.disabled(model.busy)
                } else {
                    Button("Start server") { Task { await model.startServer() } }.disabled(model.busy)
                }
            }
        } header: {
            Text("Server")
        }
    }

    private var backups: some View {
        Section {
            if let snaps = model.setup.snapshots {
                LabeledContent("Snapshots") {
                    if let newest = snaps.snapshots.first {
                        Text("\(snaps.snapshots.count) snapshot(s), the newest \(Date(timeIntervalSince1970: Double(newest.createdAt) / 1000), format: .dateTime.day().month().hour().minute())")
                    } else {
                        Text("No backup yet")
                    }
                }
            }
            LabeledContent("Copy to") {
                if model.backupStatus.isConfigured {
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(verbatim: model.backupStatus.folderPath ?? "—").lineLimit(1).truncationMode(.middle)
                        BackupStatusText(status: model.backupStatus)
                    }
                } else {
                    Button("Choose folder…") { model.chooseBackupFolder() }
                }
            }
            HStack {
                Spacer()
                Button("Backup settings…") { model.showSettings() }
                Button("Backup now") { Task { await model.backupNow() } }
                    .disabled(!model.isAdminConnected || model.busy)
            }
        } header: {
            Text("Backups")
        }
    }
}
