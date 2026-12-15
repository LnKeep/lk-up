import LKUpKit
import SwiftUI

/// The panel under the menu-bar lamp (plan 5.3): the state in one line, the setup progress while the
/// first-run setup is not finished, the two things an administrator opens every day, the rest in a
/// compact grid, and the details (addresses, fingerprint, journal) folded away. Its buttons open the
/// app's window at the matching tab.
struct MenuView: View {
    var model: AppModel
    @State private var detailsOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if let notice = model.notice {
                NoticeView(notice: notice, model: model)
            }
            if model.prefs.onboarded {
                ServerProblems(model: model)
                if model.state.isRunning, model.pairing == .needsInvite {
                    InvitePrompt(model: model)
                }
                if !model.setup.isFinished {
                    SetupProgressCard(model: model)
                }
                primaryActions
                details
                Divider()
                secondaryActions
            } else {
                Text("The server is not set up yet. The assistant installs it and walks you through the first settings.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button {
                    model.showSetup()
                } label: {
                    Label("Set up LineKeeper Up…", systemImage: "sparkles").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
            }
            Divider()
            footer
        }
        .padding(12)
        .frame(width: 348)
        .task { await model.refresh() }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Lamp(state: model.state).scaleEffect(1.25)
            VStack(alignment: .leading, spacing: 1) {
                Text("LineKeeper Up").font(.headline)
                StateText(state: model.state, port: model.config.port)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Text(verbatim: "v\(model.appVersion)").font(.caption).foregroundStyle(.tertiary)
        }
    }

    private var primaryActions: some View {
        VStack(alignment: .leading, spacing: 6) {
            if model.state.isRunning, model.trustedInBrowsers == false {
                Text("Safari and Chrome do not trust this server yet: the browser will show a warning until you trust the certificate (below).")
                    .font(.caption)
                    .foregroundStyle(Color(nsColor: StatusIcon.warn))
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Button {
                    model.openWebApp()
                } label: {
                    Label("Open web app", systemImage: "safari").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.primaryAddress == nil || !model.state.isRunning)
                .help(Text("Opens the web app in your browser and signs you in as the administrator."))
                Button {
                    model.showPlantQR()
                } label: {
                    Label("Plant QR", systemImage: "qrcode").frame(maxWidth: .infinity)
                }
                .disabled(model.plantQR == nil)
                .help(Text("The poster phones scan to connect."))
            }
            .controlSize(.large)
            if let name = model.signedInAs, let address = model.primaryAddress {
                HStack(spacing: 4) {
                    Text("Signed in as \(name)")
                    Text(verbatim: "·")
                    Text(verbatim: address.replacingOccurrences(of: "https://", with: "")).lineLimit(1).truncationMode(.middle)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
    }

    private var details: some View {
        DisclosureGroup(isExpanded: $detailsOpen) {
            VStack(alignment: .leading, spacing: 6) {
                if let health = model.health {
                    JournalText(health: health).font(.caption).foregroundStyle(.secondary)
                }
                if !model.addresses.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Addresses").font(.caption).foregroundStyle(.secondary)
                        ForEach(model.addresses, id: \.self) { address in
                            CopyRow(label: nil, value: address, onCopy: model.copy)
                        }
                    }
                }
                if let fp = model.fingerprint {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("CA fingerprint").font(.caption).foregroundStyle(.secondary)
                        CopyRow(label: nil, value: fp, onCopy: model.copy)
                    }
                }
            }
            .padding(.top, 4)
        } label: {
            Text("Details").font(.caption).foregroundStyle(.secondary)
        }
    }

    private var secondaryActions: some View {
        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], alignment: .leading, spacing: 6) {
            MenuAction("People & invites", systemImage: "person.2") { model.showPeople() }
                .disabled(!model.isAdminConnected)
            MenuAction("Backup now", systemImage: "externaldrive.badge.timemachine") { Task { await model.backupNow() } }
                .disabled(!model.isAdminConnected || model.busy)
            if model.state.isRunning || model.state == .starting {
                MenuAction("Stop server", systemImage: "stop.circle") { Task { await model.stopServer() } }.disabled(model.busy)
            } else {
                MenuAction("Start server", systemImage: "play.circle") { Task { await model.startServer() } }.disabled(model.busy)
            }
            if model.trustedInBrowsers != true {
                MenuAction("Trust certificate", systemImage: "checkmark.shield") { Task { await model.trustInBrowsers() } }
                    .disabled(model.fingerprint == nil || model.busy)
                    .help(model.distribution.isAppStore
                        ? Text("Saves a certificate profile that you install in System Settings, so Safari and Chrome open the web app without a warning.")
                        : Text("Adds the server's certificate to this Mac's keychain, so Safari and Chrome open the web app without a warning. macOS asks for your login password once."))
            } else {
                MenuAction("Setup assistant", systemImage: "sparkles") { model.showSetup() }
            }
            MenuAction("Settings…", systemImage: "gearshape") { model.showSettings() }
            MenuAction("Logs", systemImage: "doc.text.magnifyingglass") { model.openLogs() }
            if !model.distribution.isAppStore {
                MenuAction("Check for updates", systemImage: "arrow.down.circle") { model.showUpdates() }
            }
            if model.trustedInBrowsers != true {
                MenuAction("Setup assistant", systemImage: "sparkles") { model.showSetup() }
            }
        }
        .controlSize(.small)
    }

    private var footer: some View {
        HStack {
            Button("Quit") { model.quit(stoppingServer: false) }
                .help(Text("The server keeps running in the background."))
            Spacer()
            Button("Stop server and quit") { model.quit(stoppingServer: true) }
        }
        .controlSize(.small)
    }
}

/// What keeps the server from running, in red (amber for the backup copies), with the way out: the
/// background item switched off, copies that stopped, a busy port, a server that keeps exiting.
struct ServerProblems: View {
    var model: AppModel

    var body: some View {
        if model.agentStatus == .requiresApproval {
            LoginItemsOffNotice(model: model)
        }
        if model.backupStatus.needsAttention(now: Date()) {
            BackupAttentionNotice(model: model)
        }
        switch model.state {
        case .portBusy(let reason):
            VStack(alignment: .leading, spacing: 6) {
                switch reason {
                case .anotherInstance(let id):
                    Text("Another LineKeeper Up server (instance \(id)) answers on this port. Stop it or choose another port.")
                case .otherProgram:
                    Text("Another program listens on this port. Choose another port in Settings.")
                }
                Button("Change port…") { model.showSettings() }.controlSize(.small)
            }
            .font(.callout)
            .foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
        case .failing(_, let hint):
            VStack(alignment: .leading, spacing: 6) {
                Text("The server process exits right after starting. The last log line:")
                if let hint { Text(verbatim: hint).font(.system(.caption, design: .monospaced)) }
                Button("Open logs") { model.openLogs() }.controlSize(.small)
            }
            .font(.callout)
            .foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
        default:
            EmptyView()
        }
    }
}

/// The background item is switched off in System Settings: the server cannot run until it is on again.
struct LoginItemsOffNotice: View {
    var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("LineKeeper Up is switched off in Login Items, so the server cannot run. Switch it on in System Settings.")
            Button("Open Login Items") { model.openLoginItems() }.controlSize(.small)
        }
        .font(.callout)
        .foregroundStyle(.red)
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// Automatic copies are set up but have not succeeded lately: the reason and the way to Settings.
struct BackupAttentionNotice: View {
    var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let success = model.backupStatus.lastSuccessAt {
                Text("Backups have not been copied since \(success, format: .dateTime.day().month().hour().minute()).")
            } else {
                Text("Backups have not been copied yet.")
            }
            if let error = model.backupStatus.lastError {
                Text(verbatim: error).font(.caption)
            }
            HStack {
                Button("Copy now") { Task { await model.copyBackupsNow(force: true) } }.disabled(model.backupCopying)
                Button("Backup settings…") { model.showSettings() }
            }
            .controlSize(.small)
        }
        .font(.callout)
        .foregroundStyle(Color(nsColor: StatusIcon.warn))
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// The last copy in words: when, what the folder holds, or why it failed.
struct BackupStatusText: View {
    var status: BackupStatus

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let error = status.lastError, let attempt = status.lastAttemptAt, attempt >= (status.lastSuccessAt ?? .distantPast) {
                Text("Failed \(attempt, format: .relative(presentation: .named)): \(error)").foregroundStyle(.red)
            }
            if let success = status.lastSuccessAt {
                Text("\(success, format: .relative(presentation: .named)) · \(status.lastSummary ?? "")")
                if let note = status.lastNote {
                    Text(verbatim: note).foregroundStyle(.secondary)
                }
            } else if status.lastError == nil {
                Text("Not yet").foregroundStyle(.secondary)
            }
        }
        .font(.caption)
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// A grid cell of the menu: an icon and a label, full width, left-aligned.
struct MenuAction: View {
    var title: LocalizedStringKey
    var systemImage: String
    var action: () -> Void

    init(_ title: LocalizedStringKey, systemImage: String, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: systemImage)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The card the menu shows until the first-run setup is finished: progress, the next step, one button.
struct SetupProgressCard: View {
    var model: AppModel
    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("Set up your plant", systemImage: "sparkles").font(.subheadline).fontWeight(.semibold)
                Spacer()
                Text("\(setup.progress.doneCount) of \(setup.progress.total)").font(.caption).foregroundStyle(.secondary)
            }
            ProgressView(value: Double(setup.progress.doneCount), total: Double(setup.progress.total))
                .progressViewStyle(.linear)
                .tint(Color(nsColor: StatusIcon.run))
            if let next = setup.nextStep {
                HStack(spacing: 6) {
                    Text("Next:").foregroundStyle(.secondary)
                    Text(next.shortTitle)
                }
                .font(.caption)
            }
            Button {
                model.showSetup()
            } label: {
                Text(setup.progress.doneCount == 0 ? "Start setup" : "Continue setup").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(10)
        .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }
}
