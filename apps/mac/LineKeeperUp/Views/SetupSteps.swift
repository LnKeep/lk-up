import AppKit
import LKUpKit
import SwiftUI

private let emailPattern = try! NSRegularExpression(pattern: "^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")

func looksLikeEmail(_ value: String) -> Bool {
    let range = NSRange(value.startIndex..., in: value)
    return emailPattern.firstMatch(in: value, range: range) != nil
}

// MARK: - 1. Server

/// Install, register, start and pair on the first run; afterwards the state of the service.
struct ServerStep: View {
    var model: AppModel
    @State private var dataDirPath: String
    @State private var port: String
    @State private var phase: Phase = .idle
    @State private var step: OnboardingStep?
    @State private var error: String?

    enum Phase { case idle, working, failed }

    init(model: AppModel) {
        self.model = model
        _dataDirPath = State(initialValue: model.prefs.dataDirPath)
        _port = State(initialValue: String(model.prefs.port))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if model.prefs.onboarded, phase != .working {
                installed
            } else {
                switch phase {
                case .idle: form
                case .working: working
                case .failed: failed
                }
            }
        }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 14) {
            SetupCard {
                FormRow(label: "Data folder") {
                    Text(verbatim: dataDirPath).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    if !model.distribution.isAppStore { Button("Choose…") { chooseFolder() } }
                }
                FormRow(label: "Port") {
                    TextField("8420", text: $port).frame(width: 90).multilineTextAlignment(.trailing)
                    Spacer()
                }
            }
            if model.distribution.isAppStore {
                Text("The data folder is inside this app's container and holds the database, the attachments and the certificates. The last step sets up automatic copies into a folder you choose.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Toggle("Try it with a demo plant (Riverside Foods)", isOn: Binding(get: { model.prefs.demoPlant }, set: { model.prefs.demoPlant = $0 }))
                Text("Fills the new plant with about 150 machines, people and work orders so you can look around. It cannot be taken out again later; leave it off for a real plant.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                Text("The data folder holds the database, the attachments, the certificates and the backups. Keep it on this Mac's own disk; you can back it up like any folder.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if model.bundled?.binary(for: .current) == nil {
                Text("This build of the app contains no server binary for this Mac. Build it with `bun run --filter @lkup/mac build`.")
                    .foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            if model.distribution.isAppStore {
                Text("The server runs in the background so phones can reach it at any time, also after you close this window. Pressing the button adds LineKeeper Up to Login Items for your user account, so it starts when you log in. You can switch it off in System Settings → General → Login Items or with Stop server in this app.")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Setup adds LineKeeper Up to Login Items for your user account, so the server runs in the background; no administrator password is needed.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            StepFooter(model: model, primary: model.distribution.isAppStore ? "Allow and start the server" : "Install and start", primaryEnabled: Int(port) != nil && model.bundled?.binary(for: .current) != nil, showBack: false) { start() }
        }
    }

    private var working: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(OnboardingStep.allCases, id: \.rawValue) { s in
                HStack(spacing: 8) {
                    if let step, s.rawValue < step.rawValue {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(Color(nsColor: StatusIcon.run))
                    } else if step == s, s != .done {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "circle").foregroundStyle(.secondary)
                    }
                    stepText(s)
                }
            }
        }
        .padding(.vertical, 8)
    }

    private func stepText(_ s: OnboardingStep) -> Text {
        switch s {
        case .installing: return Text("Preparing the data folder")
        case .registering: return Text("Adding LineKeeper Up to Login Items")
        case .starting: return Text("Starting the server and creating its certificates")
        case .pairing: return Text("Connecting this app as the admin station")
        case .done: return Text("Ready")
        }
    }

    private var failed: some View {
        VStack(alignment: .leading, spacing: 12) {
            StatusLine(tone: .stop, text: "Setup did not finish", detail: error)
            HStack {
                Button("Open logs") { model.openLogs() }
                Button("Try again") { phase = .idle }
            }
        }
    }

    @ViewBuilder
    private var installed: some View {
        SetupCard {
            switch model.state {
            case .running(let h):
                StatusLine(tone: .run, text: "The server is running", detail: "v\(h.version) · instance \(h.instanceId)")
                if !model.addresses.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Addresses on the plant network").font(.caption).foregroundStyle(.secondary)
                        ForEach(model.addresses, id: \.self) { address in
                            CopyRow(label: nil, value: address, onCopy: model.copy)
                        }
                    }
                }
                if let fp = model.fingerprint {
                    CopyRow(label: "Fingerprint", value: fp, onCopy: model.copy)
                }
                if model.pairing == .needsInvite {
                    InvitePrompt(model: model)
                }
            case .starting:
                StatusLine(tone: .warn, text: "The server is starting…")
            case .stopped, .notInstalled:
                if model.agentStatus == .requiresApproval {
                    LoginItemsOffNotice(model: model)
                } else {
                    StatusLine(tone: .stop, text: "The server is stopped")
                    Button("Start server") { Task { await model.startServer() } }.disabled(model.busy)
                }
            case .portBusy(let reason):
                switch reason {
                case .anotherInstance(let id):
                    StatusLine(tone: .stop, text: "Another LineKeeper Up server answers on this port", detail: String(localized: "Instance \(id). Stop it or choose another port."))
                case .otherProgram:
                    StatusLine(tone: .stop, text: "Another program listens on this port")
                }
                Button("Change port…") { model.showSettings() }
            case .failing(_, let hint):
                StatusLine(tone: .stop, text: "The server process exits right after starting", detail: hint)
                Button("Open logs") { model.openLogs() }
            }
        }
        // The store build has no data folder to choose: it lives in the app's container.
        (model.distribution.isAppStore
            ? Text("The server starts at login and is restarted if it exits; macOS lists it under Login Items as LineKeeper Up. Stop and Start live in the menu; the port under Settings.")
            : Text("The server starts at login and is restarted if it exits; macOS lists it under Login Items as LineKeeper Up. Stop and Start live in the menu; the data folder and the port under Settings."))
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        StepFooter(model: model, primary: "Continue", primaryEnabled: model.state.isRunning, showBack: false) { model.setup.next() }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.directoryURL = URL(fileURLWithPath: dataDirPath).deletingLastPathComponent()
        panel.prompt = String(localized: "Use this folder")
        if panel.runModal() == .OK, let url = panel.url { dataDirPath = url.path }
    }

    private func start() {
        guard let portNumber = Int(port), (1...65535).contains(portNumber) else { return }
        phase = .working
        error = nil
        step = .installing
        Task {
            do {
                try await model.install(dataDirPath: dataDirPath, port: portNumber) { step = $0 }
                phase = .idle
                await model.setup.refresh(force: true)
                model.setup.next()
            } catch {
                self.error = AppModel.describe(error)
                phase = .failed
            }
        }
    }
}

// MARK: - 2. Certificate

struct CertificateStep: View {
    var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SetupCard {
                switch model.trustedInBrowsers {
                case .some(true):
                    StatusLine(tone: .run, text: "Safari and Chrome on this Mac trust the server", detail: model.fingerprint)
                case .some(false):
                    StatusLine(tone: .warn, text: "Not trusted yet: the browser would show a certificate warning", detail: model.fingerprint)
                case .none:
                    StatusLine(tone: .off, text: "Checking the keychain…")
                }
            }
            if model.distribution.isAppStore {
                Text("macOS asks for your password when it installs a certificate profile, and the app cannot do that for you. Save the profile, open it, and install it in System Settings → Privacy & Security → Profiles; this step turns green by itself. Firefox keeps its own list: import the certificate from the trust page of the web app. Other computers on the network use the same trust page.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Firefox keeps its own list: import ca.crt from the data folder there, or open the trust page of the web app. Other computers on the network use the same trust page.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if model.trustedInBrowsers == true {
                StepFooter(model: model, primary: "Continue") { model.setup.next() }
            } else {
                StepFooter(model: model, primary: model.distribution.isAppStore ? "Save the certificate profile…" : "Trust in this Mac's browsers", primaryEnabled: model.fingerprint != nil, busy: model.busy, secondary: {
                    Button("Skip for now") { model.setup.next() }
                }) {
                    Task {
                        await model.trustInBrowsers()
                        if model.trustedInBrowsers == true { model.setup.next() }
                    }
                }
            }
        }
    }
}

// MARK: - 3. Administrator

struct AdminStep: View {
    var model: AppModel
    @State private var name = ""
    @State private var email = ""
    @State private var password = ""
    @State private var confirm = ""
    @State private var error: String?
    @State private var busy = false
    @State private var seeded = false

    private var admin: AdminPerson? { model.setup.adminPerson }
    private var hasPassword: Bool { admin?.hasPassword ?? false }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SetupCard {
                FormRow(label: "Name") { TextField("Your name", text: $name).textFieldStyle(.roundedBorder) }
                FormRow(label: "Email") { TextField("you@plant.example", text: $email).textFieldStyle(.roundedBorder).autocorrectionDisabled() }
                Divider()
                if hasPassword {
                    StatusLine(tone: .run, text: "A password is set", detail: String(localized: "Leave the fields below empty to keep it."))
                }
                FormRow(label: hasPassword ? "New password" : "Password") { SecureField("At least 8 characters", text: $password).textFieldStyle(.roundedBorder) }
                FormRow(label: "Repeat") { SecureField("The same password again", text: $confirm).textFieldStyle(.roundedBorder) }
                Text("At least 8 characters. The email is your login, together with the name.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let error { Text(verbatim: error).foregroundStyle(.red).font(.callout) }
            StepFooter(model: model, primary: "Continue", primaryEnabled: admin != nil, busy: busy) { save() }
        }
        .onAppear(perform: seed)
        .onChange(of: admin?.personId) { seed() }
    }

    private func seed() {
        guard !seeded, let admin else { return }
        seeded = true
        name = admin.name == "Admin" ? "" : admin.name
        email = admin.email ?? ""
    }

    private func save() {
        let trimmedName = name.trimmingCharacters(in: .whitespaces)
        let trimmedEmail = email.trimmingCharacters(in: .whitespaces)
        if trimmedName.isEmpty { return error = String(localized: "Enter your name.") }
        if !looksLikeEmail(trimmedEmail) { return error = String(localized: "Enter a valid email address; it is what you sign in with.") }
        let wantsPassword = !password.isEmpty || !hasPassword
        if wantsPassword {
            if password.count < 8 { return error = String(localized: "The password needs at least 8 characters.") }
            if password != confirm { return error = String(localized: "The two passwords differ.") }
        }
        busy = true
        error = nil
        Task {
            do {
                try await model.setup.saveAdmin(name: trimmedName, email: trimmedEmail, password: wantsPassword ? password : nil)
                password = ""
                confirm = ""
                model.setup.next()
            } catch {
                self.error = AppModel.describe(error)
            }
            busy = false
        }
    }
}

// MARK: - 4. Plant

struct PlantStep: View {
    var model: AppModel
    @State private var orgName = ""
    @State private var siteName = ""
    @State private var useMacTimeZone = false
    @State private var error: String?
    @State private var busy = false
    @State private var seeded = false

    private var site: PlantSite? { model.setup.mainSite }
    private var macZone: String { TimeZone.current.identifier }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SetupCard {
                FormRow(label: "Organization") { TextField("Acme Plastics", text: $orgName).textFieldStyle(.roundedBorder) }
                FormRow(label: "Site") { TextField("Main plant", text: $siteName).textFieldStyle(.roundedBorder) }
                FormRow(label: "Time zone") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: site?.timezone ?? "—")
                        if let site, site.timezone != macZone {
                            Toggle(isOn: $useMacTimeZone) { Text("Use this Mac's time zone (\(macZone))") }.toggleStyle(.checkbox)
                        }
                    }
                }
            }
            Text("Work orders and reports show times in the site's time zone.")
                .font(.callout).foregroundStyle(.secondary)
            if let error { Text(verbatim: error).foregroundStyle(.red).font(.callout) }
            StepFooter(model: model, primary: "Continue", primaryEnabled: model.setup.plant != nil, busy: busy) { save() }
        }
        .onAppear(perform: seed)
        .onChange(of: model.setup.plant?.org.id) { seed() }
    }

    private func seed() {
        guard !seeded, let plant = model.setup.plant else { return }
        seeded = true
        orgName = plant.org.name == SetupFacts.seedOrgName ? "" : plant.org.name
        siteName = plant.mainSite?.name == SetupFacts.seedSiteName ? "" : (plant.mainSite?.name ?? "")
    }

    private func save() {
        let org = orgName.trimmingCharacters(in: .whitespaces)
        let siteValue = siteName.trimmingCharacters(in: .whitespaces)
        if org.isEmpty { return error = String(localized: "Enter the organization's name.") }
        if siteValue.isEmpty { return error = String(localized: "Enter the site's name.") }
        busy = true
        error = nil
        Task {
            do {
                try await model.setup.savePlant(orgName: org, siteName: siteValue, timezone: useMacTimeZone ? macZone : nil)
                model.setup.next()
            } catch {
                self.error = AppModel.describe(error)
            }
            busy = false
        }
    }
}

// MARK: - 5. People

struct PeopleStep: View {
    var model: AppModel
    @State private var managerName = ""
    @State private var managerEmail = ""
    @State private var techName = ""
    @State private var techEmail = ""
    @State private var error: String?
    @State private var busy = false

    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            personCard(title: "Manager", existing: setup.manager, name: $managerName, email: $managerEmail,
                       note: "Triages requests, assigns work, keeps the asset list. Works in the web app with the email and a password, or on a phone.")
            personCard(title: "Technician", existing: setup.technician, name: $techName, email: $techEmail,
                       note: "Does the work orders on the phone. The email is optional; the phone signs in with an invite.")
            if setup.manager != nil || setup.technician != nil {
                Button("People & invites…") { model.showPeople() }.controlSize(.small)
            }
            if let error { Text(verbatim: error).foregroundStyle(.red).font(.callout) }
            StepFooter(model: model, primary: "Continue", busy: busy, secondary: {
                if setup.manager == nil || setup.technician == nil {
                    Button("Skip for now") { setup.next() }
                }
            }) { save() }
        }
    }

    @ViewBuilder
    private func personCard(title: LocalizedStringKey, existing: AdminPerson?, name: Binding<String>, email: Binding<String>, note: LocalizedStringKey) -> some View {
        SetupCard(title: title) {
            if let existing {
                StatusLine(tone: .run, verbatim: existing.name, detail: existing.email ?? String(localized: "no email"))
            } else {
                FormRow(label: "Name") { TextField("First and last name", text: name).textFieldStyle(.roundedBorder) }
                FormRow(label: "Email") { TextField("name@plant.example", text: email).textFieldStyle(.roundedBorder).autocorrectionDisabled() }
            }
            Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func save() {
        var people: [SetupModel.NewPerson] = []
        if setup.manager == nil {
            let n = managerName.trimmingCharacters(in: .whitespaces)
            let e = managerEmail.trimmingCharacters(in: .whitespaces)
            if n.isEmpty { return error = String(localized: "Enter the manager's name, or skip for now.") }
            if !e.isEmpty, !looksLikeEmail(e) { return error = String(localized: "The manager's email does not look right.") }
            people.append(.init(name: n, email: e, role: .manager))
        }
        if setup.technician == nil {
            let n = techName.trimmingCharacters(in: .whitespaces)
            let e = techEmail.trimmingCharacters(in: .whitespaces)
            if n.isEmpty { return error = String(localized: "Enter the technician's name, or skip for now.") }
            if !e.isEmpty, !looksLikeEmail(e) { return error = String(localized: "The technician's email does not look right.") }
            people.append(.init(name: n, email: e, role: .technician))
        }
        busy = true
        error = nil
        Task {
            do {
                try await setup.createPeople(people)
                setup.next()
            } catch {
                self.error = AppModel.describe(error)
            }
            busy = false
        }
    }
}

// MARK: - 6. Phone

struct PhonesStep: View {
    var model: AppModel
    @State private var techInvite: InviteResponse?
    @State private var managerInvite: InviteResponse?
    @State private var error: String?

    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let tech = setup.technician {
                SetupCard {
                    HStack(alignment: .top, spacing: 18) {
                        VStack(spacing: 6) {
                            if let invite = techInvite, let qr = setup.inviteQR(invite), let image = QRCode.image(qr.text, side: 200) {
                                Image(nsImage: image).interpolation(.none).resizable().frame(width: 200, height: 200)
                                    .padding(8).background(Color.white, in: RoundedRectangle(cornerRadius: 6))
                            } else {
                                RoundedRectangle(cornerRadius: 6).fill(Color.secondary.opacity(0.1)).frame(width: 216, height: 216)
                                    .overlay(ProgressView())
                            }
                            if let invite = techInvite {
                                Text(verbatim: invite.code).font(.system(size: 22, weight: .bold, design: .monospaced)).textSelection(.enabled)
                                Text("Valid until \(invite.expiresAtDate, format: .dateTime.day().month().hour().minute())").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        VStack(alignment: .leading, spacing: 10) {
                            Text("For \(tech.name)").font(.headline)
                            VStack(alignment: .leading, spacing: 6) {
                                // The Mac App Store build names no other store (review guideline 2.3.10).
                                if model.distribution.isAppStore {
                                    Text("1. On the phone, install the LineKeeper Up app.")
                                } else {
                                    Text("1. On the phone, install LineKeeper Up from the App Store or Google Play.")
                                }
                                Text("2. Open it, tap Scan plant QR and point the camera here.")
                                Text("3. Check the fingerprint, tap Trust. The phone signs in by itself.")
                                Text("Typing instead: the address and the code above, on the Connect and Sign in screens.")
                                    .foregroundStyle(.secondary)
                            }
                            .font(.callout)
                            .fixedSize(horizontal: false, vertical: true)
                            Divider()
                            if let phone = setup.technicianPhone {
                                StatusLine(tone: .run, text: "\(tech.name)'s phone is connected", detail: phone.label)
                            } else {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("Waiting for the phone…").foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                if let manager = setup.manager {
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: 8) {
                            if let invite = managerInvite {
                                HStack(spacing: 12) {
                                    Text(verbatim: invite.code).font(.system(size: 20, weight: .bold, design: .monospaced)).textSelection(.enabled)
                                    Button("Copy") { model.copy(invite.code) }.controlSize(.small)
                                }
                            } else {
                                Button("Create an invite for \(manager.name)") { issue(manager) { managerInvite = $0 } }
                            }
                            Text("Managers usually work in the web app: at \(model.primaryAddress.map { $0 + "/sign-in" } ?? "the server address") choose Invite code, then set a password under Settings. The same code works on a phone.")
                                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.top, 6)
                    } label: {
                        Text("Invite the manager too")
                    }
                }
                Text("An invite works once and expires in 24 hours; a new one comes from People & invites at any time. The plant QR without a code is under Show plant QR — post it where the phones are.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                SetupCard {
                    StatusLine(tone: .warn, text: "No technician yet", detail: String(localized: "Add one in the previous step; the phone is theirs."))
                    Button("Back to People") { setup.go(to: .people) }
                }
            }
            if let error { Text(verbatim: error).foregroundStyle(.red).font(.callout) }
            StepFooter(model: model, primary: "Continue") { setup.next() }
        }
        .task(id: setup.technician?.personId) {
            guard let tech = setup.technician, techInvite == nil else { return }
            issue(tech) { techInvite = $0 }
        }
    }

    private func issue(_ person: AdminPerson, _ store: @escaping (InviteResponse) -> Void) {
        Task {
            do {
                store(try await setup.invite(for: person))
                error = nil
            } catch {
                self.error = AppModel.describe(error)
            }
        }
    }
}

// MARK: - 7. First task

struct FirstTaskStep: View {
    var model: AppModel
    @State private var error: String?
    @State private var creating = false

    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let task = setup.firstTask {
                SetupCard {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(verbatim: task.number ?? "WO").font(.system(.title3, design: .monospaced)).bold()
                        Text(verbatim: task.title).font(.title3)
                    }
                    if let tech = setup.technician {
                        Text("Assigned to \(tech.name)").font(.callout).foregroundStyle(.secondary)
                    }
                    Divider()
                    switch task.status {
                    case .some(.open), .none:
                        StatusLine(tone: .warn, text: "Waiting: not opened on the phone yet")
                    case .some(.inProgress):
                        StatusLine(tone: .warn, text: "In progress on the phone — press Done there")
                    case .some(.onHold):
                        StatusLine(tone: .warn, text: "On hold on the phone — press Start, then Done")
                    case .some(.done), .some(.closed):
                        StatusLine(tone: .run, text: "Done — the phone is connected, signed in and syncing")
                    }
                }
                if setup.technicianPhone == nil {
                    StatusLine(tone: .warn, text: "The technician's phone is not connected yet", detail: String(localized: "Connect it in the previous step; the task waits here."))
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text("On the phone:").font(.headline)
                    Text("1. Open Work orders (or Assigned to me on the home screen) and tap the task.")
                    Text("2. Press Start, then Done.")
                    Text("3. Watch this line turn green — usually within a few seconds.")
                }
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            } else if setup.technician == nil {
                SetupCard {
                    StatusLine(tone: .warn, text: "No technician yet", detail: String(localized: "Add one in step 5; the first task is theirs."))
                    Button("Back to People") { setup.go(to: .people) }
                }
            } else {
                SetupCard {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Creating the first task…").foregroundStyle(.secondary)
                    }
                }
            }
            if let error {
                Text(verbatim: error).foregroundStyle(.red).font(.callout)
                Button("Try again") { create() }
            }
            StepFooter(model: model, primary: "Continue") { setup.next() }
        }
        .task(id: setup.technician?.personId) {
            if setup.firstTask == nil, setup.technician != nil, !creating { create() }
        }
    }

    private func create() {
        creating = true
        error = nil
        Task {
            do {
                try await setup.createFirstTask()
            } catch {
                self.error = AppModel.describe(error)
            }
            creating = false
        }
    }
}

// MARK: - 8. Backup and finish

struct BackupStep: View {
    var model: AppModel
    @State private var error: String?
    @State private var busy = false

    private var setup: SetupModel { model.setup }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if setup.isFinished {
                finished
            } else {
                backupCard
                copiesCard
                checklist
                if let error { Text(verbatim: error).foregroundStyle(.red).font(.callout) }
                StepFooter(model: model, primary: "Finish", busy: busy) { finish() }
            }
        }
    }

    private var backupCard: some View {
        SetupCard(title: "Backup") {
            if let snaps = setup.snapshots, let newest = snaps.snapshots.first {
                StatusLine(tone: .run, text: "\(snaps.snapshots.count) snapshot(s), the newest \(Date(timeIntervalSince1970: Double(newest.createdAt) / 1000), format: .dateTime.day().month().hour().minute())", detail: snaps.dir)
            } else {
                StatusLine(tone: .warn, text: "No backup yet", detail: setup.snapshots?.dir)
            }
            HStack {
                Button("Backup now") { Task { await setup.backupNow() } }.disabled(model.busy || !model.isAdminConnected)
                if let file = model.lastBackup?.file {
                    Button("Show in Finder") { model.revealInFinder(file) }
                }
            }
            Text("Snapshots are complete copies of the database, kept on this Mac; the journal export next to them runs by itself.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// Automatic copies to another disk, a NAS or a synced folder (recommended, not required to finish).
    private var copiesCard: some View {
        SetupCard(title: "Automatic copies") {
            if let path = model.backupStatus.folderPath {
                if model.backupStatus.lastSuccessAt != nil, !model.backupStatus.needsAttention(now: Date()) {
                    StatusLine(tone: .run, text: "Copied every day to this folder", detail: path)
                } else {
                    StatusLine(tone: .warn, text: "Folder chosen, no copy yet", detail: path)
                }
                BackupStatusText(status: model.backupStatus)
                HStack {
                    Button("Change…") { model.chooseBackupFolder() }
                    Button(model.backupCopying ? "Copying…" : "Copy now") { Task { await model.copyBackupsNow(force: true) } }.disabled(model.backupCopying)
                }
            } else {
                StatusLine(tone: .warn, text: "No folder for automatic copies")
                Button("Choose folder…") { model.chooseBackupFolder() }
            }
            Text("A copy away from this Mac survives a broken disk: choose a folder on another disk, a NAS or a synced folder such as iCloud Drive or Dropbox. LineKeeper Up copies the newest snapshot, the journal and the attachments there every day.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var checklist: some View {
        SetupCard(title: "Checklist") {
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], alignment: .leading, spacing: 6) {
                ForEach(SetupStep.allCases) { step in
                    HStack(spacing: 8) {
                        StepBadge(number: step.rawValue + 1, done: setup.progress[step] == .done, current: false)
                        Text(step.shortTitle).lineLimit(1)
                        if setup.progress[step] != .done, step != .backup {
                            Button("Go") { setup.go(to: step) }.controlSize(.mini)
                        }
                        Spacer(minLength: 0)
                    }
                }
            }
            Text("Finish marks the setup as complete; the steps that are still open stay reachable from the menu.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var finished: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                Image(systemName: "checkmark.seal.fill").font(.system(size: 40)).foregroundStyle(Color(nsColor: StatusIcon.run))
                VStack(alignment: .leading, spacing: 4) {
                    Text("Your plant is set up").font(.title2).bold()
                    if let at = setup.facts.setupCompletedAt {
                        Text("Finished \(Date(timeIntervalSince1970: Double(at) / 1000), format: .dateTime.day().month().year().hour().minute())").foregroundStyle(.secondary)
                    }
                }
            }
            SetupCard(title: "What next") {
                Text("• Open web app signs you in as the administrator: assets, requests, work orders and people live there.")
                Text("• Show plant QR prints the poster for the shop floor; phones connect with it, people sign in with an invite.")
                Text("• Backups are copied every day to the folder chosen here; Settings → Backups changes it.")
            }
            .font(.callout)
            HStack {
                Button("Open web app") { model.openWebApp() }.buttonStyle(.borderedProminent).disabled(!model.state.isRunning)
                Button("Show plant QR") { model.showPlantQR() }
                Spacer()
                Button("Run the setup again") { Task { try? await setup.reopen() } }.controlSize(.small)
                Button("Done") { model.show(.overview) }
            }
        }
    }

    private func finish() {
        busy = true
        error = nil
        Task {
            do {
                try await setup.finish()
            } catch {
                self.error = AppModel.describe(error)
            }
            busy = false
        }
    }
}
