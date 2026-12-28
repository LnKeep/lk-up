import AppKit
import Foundation
import LKUpKit
import Observation

/// Whether this app is a paired station node of the server.
enum PairingState: Equatable {
    case unknown
    case pairing
    case paired(personId: String)
    /// No token, or the server refused ours (revoked node, restored snapshot, new data dir).
    case needsInvite
}

/// One operation the menu reports on (backup, trust, pairing, start/stop).
struct Notice: Equatable, Identifiable {
    enum Kind { case info, success, failure }
    let id = UUID()
    var kind: Kind
    var text: String
    var path: String?
}

/// The app's state machine: owns the preferences, the identity, the `ServerManager`, polls the server
/// and exposes the actions of the menu. Main-actor; the slow parts run in the kit off the main thread.
@MainActor
@Observable
final class AppModel {
    let paths: ServerPaths
    /// Disk-image build or Mac App Store build (the sandbox, the helper server, the profile for trust).
    let distribution: Distribution
    let prefs: Preferences
    let bundled: BundledServer?
    let identityStore: any IdentityStore
    let windows = Windows()
    static let mainWindowId = "main"
    /// The tab the window shows (and shows again when it is reopened).
    private(set) var tab: MainTab = .overview
    private(set) var manager: ServerManager

    private(set) var state: ServerState = .stopped
    private(set) var addresses: [String] = []
    private(set) var fingerprint: String?
    private(set) var instanceId: String?
    private(set) var identity: NodeIdentity?
    private(set) var pairing: PairingState = .unknown
    private(set) var people: [AdminPerson] = []
    /// Whether this Mac's keychain trusts the server's CA (`security verify-cert`); nil until checked.
    private(set) var trustedInBrowsers: Bool?
    /// The last "Open web app" link, for the autopilot and the menu's copy action.
    private(set) var lastWebSignInURL: URL?
    private(set) var lastBackup: SnapshotResponse?
    /// The background item (System Settings → Login Items); refreshed every round.
    private(set) var agentStatus: BackgroundAgentStatus = .notRegistered
    /// Automatic copies into the person's folder (plan 5.3, profile `full`); refreshed every round.
    private(set) var backupStatus = BackupStatus()
    private(set) var backupCopying = false
    private(set) var busy = false
    var notice: Notice?
    /// The setup assistant's facts, progress and step (plan 5.3, 5.5); fed by `refresh()`.
    private(set) var setup: SetupModel!

    private var monitor: Task<Void, Never>?
    private var lastSessionCheck: Date = .distantPast
    private var sessionVerified = false
    private var caDER: Data?
    private var client: ServerClient?
    private var trustCheckedFor: Data?

    init(
        distribution: Distribution = .current(),
        paths: ServerPaths? = nil,
        bundle: Bundle = .main,
        identityStore: (any IdentityStore)? = nil,
        defaults: UserDefaults = .standard
    ) {
        let paths = paths ?? .standard(distribution: distribution)
        self.distribution = distribution
        self.paths = paths
        self.prefs = Preferences(defaults: defaults, paths: paths)
        self.bundled = distribution.isAppStore
            ? BundledServer(helperIn: bundle.bundleURL)
            : bundle.resourceURL.flatMap { BundledServer(resourcesDirectory: $0) }
        self.manager = ServerManager(paths: paths, bundled: bundled, distribution: distribution)
        if let identityStore {
            self.identityStore = identityStore
        } else if ProcessInfo.processInfo.environment["LKUP_MAC_IDENTITY_STORE"] == "file" {
            self.identityStore = FileIdentityStore(url: paths.identityFile)
        } else {
            self.identityStore = KeychainIdentityStore()
        }
        self.setup = SetupModel(app: self)
    }

    // MARK: - derived

    var config: ServerConfig { prefs.config }
    var dataDirectory: DataDirectory { DataDirectory(config.dataDir) }
    var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }
    /// Version and build number: what `Preferences.registeredBuild` compares.
    var buildIdentifier: String {
        "\(appVersion) (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"))"
    }
    /// The store build registers the item again when it is another build than the one that registered it.
    private var needsReload: Bool { distribution.isAppStore && prefs.registeredBuild != buildIdentifier }
    var bundledServerVersion: String? { bundled?.version }
    var health: HealthResponse? { state.health }
    var isAdminConnected: Bool {
        if case .paired = pairing, state.isRunning { return true }
        return false
    }
    var primaryAddress: String? { addresses.first }
    /// The person this app is paired as, by name when the people list is loaded ("Admin" until then).
    var signedInAs: String? {
        guard case .paired(let personId) = pairing else { return nil }
        return people.first(where: { $0.personId == personId })?.name ?? "Admin"
    }
    var machineLabel: String {
        "\(Host.current().localizedName ?? "Mac") (LineKeeper Up app)"
    }
    /// The plant QR: the LAN address, the CA fingerprint and the instance id.
    var plantQR: PlantQR? {
        guard let url = primaryAddress else { return nil }
        return PlantQR(url: url, fingerprint: fingerprint, instanceId: instanceId)
    }

    // MARK: - lifecycle

    /// At launch: the window on the setup assistant until the server is installed, on the overview
    /// afterwards (only while the app shows in the Dock; a menu-bar-only app stays out of the way).
    func launch() {
        identity = try? identityStore.load()
        windows.keepsDockIcon = prefs.showInDock
        if prefs.onboarded {
            startMonitoring()
            // A test instance (-dataDir/-port on the command line) must not touch the background item:
            // before this guard one restarted the owner's server with its own folder and port (2026-09-26).
            if !prefs.overriddenForThisRun { Task { await bringServerUpToDate() } }
            if prefs.showInDock { show(.overview) }
        } else {
            showSetup()
        }
    }

    /// Settings → "Show in the Dock": applied at once, remembered for the next launch.
    func setShowInDock(_ on: Bool) {
        prefs.showInDock = on
        windows.keepsDockIcon = on
    }

    /// Settings → Language: remembered at once; macOS applies it when the app is opened again.
    func setLanguage(_ language: AppLanguage) {
        prefs.language = language
    }

    /// True while the chosen language differs from the one this process runs in.
    var languageChangePending: Bool {
        prefs.languageAfterReopen != (Bundle.main.preferredLocalizations.first ?? "en")
    }

    /// Opens a new instance of this app and quits this one, so the new language applies. The server is a
    /// background item of launchd and keeps running through it.
    func relaunch() {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { app, _ in
            DispatchQueue.main.async {
                if app != nil {
                    NSApp.terminate(nil)
                } else {
                    self.notice = Notice(kind: .failure, text: String(localized: "The app could not reopen itself: quit it and open it again."))
                }
            }
        }
    }

    func startMonitoring() {
        guard monitor == nil else { return }
        monitor = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    /// One round: launchd, health, certificates, pairing.
    func refresh() async {
        let config = self.config
        let data = DataDirectory(config.dataDir)
        // Set up once = installed: after Stop the item is unregistered, and the lamp says "stopped".
        let installed = prefs.onboarded
        agentStatus = manager.agentStatus
        backupStatus = backupStore.load()
        let job = await manager.jobInfo()
        let ca = data.caCertificateDER()
        if ca != caDER || client?.baseURL != ServerClient.localURL(port: config.port) {
            caDER = ca
            client = ca.map { ServerClient(baseURL: ServerClient.localURL(port: config.port), anchorsDER: [$0], timeout: 60) }
        }
        let probe: ProbeResult
        if let ca {
            let probeClient = ServerClient(baseURL: ServerClient.localURL(port: config.port), anchorsDER: [ca], timeout: 3)
            probe = await probeClient.probe()
        } else {
            probe = .unreachable
        }
        let tail = LogTail.lastLines(of: paths.serverStderrLog, count: 5)
        state = ServerState.classify(
            job: job,
            probe: probe,
            expectedInstanceId: data.instanceId(),
            installed: installed,
            errorLogTail: tail
        )
        if let leaf = data.leaf() {
            addresses = ServerAddresses.urls(san: leaf.subjectAlternativeNames, port: config.port)
        }
        fingerprint = data.ca()?.spkiFingerprint ?? health?.fingerprint
        instanceId = data.instanceId() ?? health?.instanceId
        if distribution.isAppStore {
            // In the app, every round while it is untrusted: the person installs the profile in System
            // Settings and comes back, and the next round sees it.
            if trustedInBrowsers != true, let leaf = data.leaf() {
                trustedInBrowsers = TrustCheck.isTrusted(leafDER: leaf.der)
            }
        } else if let ca, trustCheckedFor != ca {
            trustCheckedFor = ca
            trustedInBrowsers = await TrustInstaller(paths: paths).isTrusted(caCertificate: data.caCertificate)
        }
        if state.isRunning {
            await ensurePaired()
            if case .paired = pairing, people.isEmpty { try? await loadPeople() }
        } else if pairing == .pairing {
            pairing = .unknown
        }
        await setup.refresh()
    }

    // MARK: - pairing

    /// The client without a token (health, the certificate profile).
    var publicClient: ServerClient? { client }

    var adminClient: ServerClient? {
        guard let client, let token = identity?.token else { return nil }
        return client.withToken(token)
    }

    private func ensurePaired() async {
        guard let client else { return }
        if identity == nil {
            let fresh = NodeIdentity.generate()
            try? identityStore.save(fresh)
            identity = fresh
        }
        guard let current = identity else { return }
        if current.token != nil {
            if case .paired = pairing, sessionVerified, Date().timeIntervalSince(lastSessionCheck) < 30 { return }
            do {
                let session = try await client.withToken(current.token).session()
                lastSessionCheck = Date()
                sessionVerified = true
                pairing = .paired(personId: session.personId)
            } catch let error as ServerClientError where error.isUnauthorized {
                // Revoked or forgotten: the server never pairs that node id again, so start a fresh
                // identity. Unknown token (a restored or re-created server): the key can stay.
                sessionVerified = false
                let next = Self.retiresNode(error) ? NodeIdentity.generate() : current.unpaired
                try? identityStore.save(next)
                identity = next
                pairing = .needsInvite
            } catch {
                lastSessionCheck = Date()
            }
            return
        }
        if pairing == .pairing { return }
        if let code = dataDirectory.firstInvite() {
            pairing = .pairing
            do {
                try await pair(code: code)
            } catch {
                pairing = .needsInvite
            }
        } else {
            pairing = .needsInvite
        }
    }

    /// Pairs this app as a `station` node with an admin invite (the first one, or one typed by the owner).
    func pair(code: String) async throws {
        if client == nil { await refresh() }
        guard let client else { throw ServerClientError.transport("server not reachable") }
        guard let normalized = InviteCode.display(code) else {
            throw ServerClientError.http(status: 400, error: "invite_invalid", reason: nil)
        }
        var current = identity ?? NodeIdentity.generate()
        pairing = .pairing
        do {
            var res: PairResponse
            do {
                res = try await client.pair(PairRequest(code: normalized, node: current.pairNode(label: machineLabel), nodeProof: current.nodeProof(instanceId: instanceId)))
            } catch let error as ServerClientError where Self.retiresNode(error) {
                // The server remembers the old node as revoked or forgotten; the invite is still unused.
                current = NodeIdentity.generate()
                res = try await client.pair(PairRequest(code: normalized, node: current.pairNode(label: machineLabel), nodeProof: current.nodeProof(instanceId: instanceId)))
            }
            var paired = current
            paired.token = res.token
            paired.personId = res.personId
            paired.pairedAt = Date()
            try identityStore.save(paired)
            identity = paired
            sessionVerified = true
            lastSessionCheck = Date()
            pairing = .paired(personId: res.personId)
        } catch {
            pairing = .needsInvite
            throw error
        }
    }

    /// Errors after which the server will never accept this node id or key again.
    private static func retiresNode(_ error: ServerClientError) -> Bool {
        switch error.code {
        case "node_revoked", "node_forgotten", "node_key_mismatch": return true
        default: return false
        }
    }

    // MARK: - server control

    /// At launch: an installation from 0.6 or older moves to the background item (and back when the
    /// new one does not answer); a server older than the bundled one restarts, which runs the new binary —
    /// so does one that started before the app was replaced, even with the same version (a rebuild).
    func bringServerUpToDate() async {
        let config = self.config
        if manager.hasLegacyAgent {
            await moveToBackgroundItem(config: config)
        }
        await refresh()
        guard agentStatus == .enabled else { return }
        if needsReload {
            // Another build than the one that registered the item (an update from the store, or the
            // store copy replacing a disk-image copy): load this bundle's plist.
            try? await manager.restart(config: config, reload: true)
            prefs.registeredBuild = buildIdentifier
            await refresh()
            return
        }
        let versionChanged = health?.version != nil && bundledServerVersion != nil && health?.version != bundledServerVersion
        if versionChanged {
            try? await manager.restart(config: config)
            await refresh()
        } else if await manager.runningServerPredatesBundle() {
            try? await manager.restart(config: config)
            await refresh()
        }
    }

    /// The old LaunchAgent → the background item. The old binary copy is deleted only after the new
    /// server answered; otherwise the old agent comes back and the menu says why.
    private func moveToBackgroundItem(config: ServerConfig) async {
        let manager = self.manager
        do {
            guard try await manager.migrateFromLegacyAgent(config: config) else { return }
        } catch {
            notice = Notice(kind: .failure, text: String(localized: "The server could not move to Login Items and runs as before: \(Self.describe(error))"))
            return
        }
        // Up to two minutes: on a busy Mac the server took almost one to answer (2026-09-26). Only a
        // clear failure or silence after that puts the old agent back.
        for _ in 0..<240 {
            await refresh()
            if state.isRunning || isBlocking(state) { break }
            try? await Task.sleep(for: .milliseconds(500))
        }
        if state.isRunning {
            try? manager.removeLegacyBinary()
            return
        }
        try? await manager.restoreLegacyAgent(config: config)
        notice = Notice(kind: .failure, text: String(localized: "The server did not start from Login Items, so it runs as before. Open the logs for the reason."))
    }

    // MARK: - automatic backup copies

    /// Where the copy settings and results live: the app's preferences, which the background item reads
    /// too; a test instance (`-dataDir`/`-port`) keeps its own so it never changes the real ones.
    var backupStore: BackupStatusStore {
        BackupStatusStore(defaults: prefs.overriddenForThisRun ? (UserDefaults(suiteName: "net.linekeeper.up.mac.autopilot") ?? .standard) : .standard)
    }

    /// `<folder>/LineKeeper Up Backups/<instance>` once a folder is chosen and the server has an instance.
    var backupDestination: URL? {
        guard let path = backupStatus.folderPath, let instanceId else { return nil }
        return BackupCopier(dataDir: config.dataDir, folder: URL(fileURLWithPath: path), instanceId: instanceId).destination
    }

    func chooseBackupFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.prompt = String(localized: "Copy backups here")
        panel.message = String(localized: "Choose a folder on another disk, a NAS or a synced folder such as iCloud Drive or Dropbox.")
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task { await setBackupFolder(url) }
    }

    /// Remembers the folder, registers the hourly background item and copies right away.
    func setBackupFolder(_ url: URL) async {
        do {
            try backupStore.setFolder(url)
        } catch {
            notice = Notice(kind: .failure, text: String(localized: "Cannot use that folder: \(error.localizedDescription)"))
            return
        }
        syncPreferences()
        if !prefs.overriddenForThisRun {
            do {
                try BackupAgent.agent.register()
            } catch {
                notice = Notice(kind: .failure, text: String(localized: "Copies run only while this app is open: the background item was refused (\(error.localizedDescription))."))
            }
        }
        backupStatus = backupStore.load()
        await copyBackupsNow(force: true)
    }

    func stopBackupCopies() async {
        if !prefs.overriddenForThisRun {
            try? await BackupAgent.agent.unregister()
        }
        backupStore.clearFolder()
        syncPreferences()
        backupStatus = backupStore.load()
        notice = Notice(kind: .info, text: String(localized: "Automatic copies stopped. What was copied stays in the folder."))
    }

    /// One round now; `force` takes a fresh snapshot first (otherwise only when the newest is a day old).
    func copyBackupsNow(force: Bool = false) async {
        guard !backupCopying else { return }
        backupCopying = true
        defer { backupCopying = false }
        var takeSnapshot: (@Sendable () async throws -> Void)?
        if let adminClient, state.isRunning {
            takeSnapshot = { _ = try await adminClient.snapshot() }
        }
        let runner = BackupRunner(config: config, store: backupStore, takeSnapshot: takeSnapshot, interval: force ? 0 : 24 * 3600)
        let outcome = await Task.detached { await runner.run() }.value
        backupStatus = backupStore.load()
        switch outcome {
        case .copied(let report, let note):
            notice = Notice(kind: .success, text: String(localized: "Backup copied: \(report.summary)") + (note.map { " — \($0)" } ?? ""), path: report.destination.path)
        case .failed(let message):
            notice = Notice(kind: .failure, text: String(localized: "Backup not copied: \(message)"))
        case .busy:
            notice = Notice(kind: .info, text: String(localized: "A copy is already running in the background."))
        case .notConfigured:
            break
        }
    }

    /// System Settings → General → Login Items, where LineKeeper Up can be switched back on.
    func openLoginItems() {
        AppServiceAgent.openLoginItemsSettings()
    }

    /// The background item reads the port and the folder from the preferences when it starts; make sure
    /// the new values reached `cfprefsd` before it does.
    private func syncPreferences() {
        CFPreferencesAppSynchronize((Bundle.main.bundleIdentifier ?? "net.linekeeper.up.mac") as CFString)
    }

    func startServer() async {
        await perform {
            let manager = self.manager
            let config = self.config
            self.syncPreferences()
            let reload = self.needsReload
            try await manager.start(config: config, reload: reload)
            if reload { self.prefs.registeredBuild = self.buildIdentifier }
            self.notice = Notice(kind: .info, text: String(localized: "Server starting…"))
        }
    }

    func stopServer() async {
        await perform {
            try await self.manager.stop()
            self.sessionVerified = false
            self.notice = Notice(kind: .info, text: String(localized: "Server stopped. It will not start again until you press Start."))
        }
    }

    /// Applies a new port (and data dir): the background item restarts and reads them.
    func applySettings(port: Int, dataDirPath: String) async {
        prefs.port = port
        if !distribution.isAppStore { prefs.dataDirPath = dataDirPath }
        syncPreferences()
        sessionVerified = false
        client = nil
        caDER = nil
        if manager.agentStatus == .enabled {
            await perform {
                let manager = self.manager
                let config = self.config
                try await manager.restart(config: config)
            }
        }
        await refresh()
    }

    /// The first step of the assistant: folders, the background item, start, wait for health, pair.
    func install(dataDirPath: String, port: Int, progress: @MainActor (OnboardingStep) -> Void) async throws {
        if !distribution.isAppStore { prefs.dataDirPath = dataDirPath }
        prefs.port = port
        syncPreferences()
        let manager = self.manager
        let config = self.config
        progress(.installing)
        guard manager.bundledBinary != nil else { throw ServerManagerError.noBundledBinary(arch: manager.arch) }
        try manager.prepareDirectories(for: config)
        progress(.registering)
        let demo = distribution.isAppStore && prefs.demoPlant
        try await manager.start(config: config, reload: needsReload, demo: demo)
        prefs.registeredBuild = buildIdentifier
        // The demo plant is for the very first start only; later starts do not ask for it.
        prefs.demoPlant = false
        progress(.starting)
        prefs.onboarded = true
        startMonitoring()
        for _ in 0..<180 {
            await refresh()
            if state.isRunning || isBlocking(state) { break }
            try await Task.sleep(for: .milliseconds(500))
        }
        if case .portBusy = state { throw OnboardingError.portBusy(port) }
        if case .failing(_, let hint) = state { throw OnboardingError.failed(hint) }
        guard state.isRunning else { throw OnboardingError.timeout }
        progress(.pairing)
        for _ in 0..<20 {
            if case .paired = pairing { break }
            if pairing == .needsInvite { break }
            await refresh()
            try await Task.sleep(for: .milliseconds(500))
        }
        progress(.done)
    }

    private func isBlocking(_ state: ServerState) -> Bool {
        switch state {
        case .portBusy, .failing: return true
        default: return false
        }
    }

    // MARK: - admin actions

    func loadPeople() async throws {
        guard let adminClient else { throw ServerClientError.transport("not paired") }
        people = try await adminClient.people()
    }

    func addPerson(name: String, role: Role) async throws -> String {
        guard let adminClient else { throw ServerClientError.transport("not paired") }
        let id = try await adminClient.createPerson(name: name, role: role)
        try await loadPeople()
        return id
    }

    func invite(personId: String) async throws -> InviteResponse {
        guard let adminClient else { throw ServerClientError.transport("not paired") }
        return try await adminClient.createInvite(personId: personId)
    }

    func revoke(nodeId: String) async throws {
        guard let adminClient else { throw ServerClientError.transport("not paired") }
        _ = try await adminClient.revokeNode(nodeId)
        try await loadPeople()
    }

    func backupNow() async {
        await perform {
            guard let adminClient = self.adminClient else { throw ServerClientError.transport("not paired") }
            let snapshot = try await adminClient.snapshot()
            self.lastBackup = snapshot
            self.notice = Notice(kind: .success, text: String(localized: "Backup saved"), path: snapshot.file)
        }
    }

    /// `security add-trusted-cert` into the login keychain; macOS asks for the password itself.
    func trustInBrowsers() async {
        if distribution.isAppStore {
            await installTrustProfile()
            return
        }
        await perform {
            let installer = TrustInstaller(paths: self.paths)
            let result = try await installer.install(caCertificate: self.dataDirectory.caCertificate)
            if result.succeeded {
                self.trustedInBrowsers = true
                self.notice = Notice(kind: .success, text: String(localized: "The server certificate is now trusted by Safari and Chrome on this Mac. Firefox keeps its own list: import ca.crt there."))
            } else {
                self.notice = Notice(kind: .failure, text: String(localized: "Certificate not installed: \(result.output)"))
            }
        }
    }

    /// Store build: the app cannot add a certificate to the keychain (that needs a password prompt the
    /// sandbox does not allow), so it saves the server's configuration profile (contracts §51) where the
    /// person chooses and opens it: System Settings → Privacy & Security → Profiles installs it, and
    /// from then on this Mac's browsers trust the server. The next refresh notices.
    func installTrustProfile() async {
        await perform {
            guard let client = self.client else { throw ServerClientError.transport("server not reachable") }
            let profile = try await client.trustProfile()
            let panel = NSSavePanel()
            panel.title = String(localized: "Save the certificate profile")
            panel.message = String(localized: "Open the saved file, then install it in System Settings → Privacy & Security → Profiles.")
            panel.nameFieldStringValue = "LineKeeper Up Certificate.mobileconfig"
            panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            panel.prompt = String(localized: "Save and open")
            guard panel.runModal() == .OK, let url = panel.url else { return }
            try profile.write(to: url, options: [.atomic])
            NSWorkspace.shared.open(url)
            self.notice = Notice(kind: .info, text: String(localized: "Profile saved. In System Settings → Privacy & Security → Profiles, open “LineKeeper Up” and press Install. This window notices when it is done."), path: url.path)
        }
    }

    // MARK: - import of an older install

    enum ImportError: Error, CustomStringConvertible {
        case noData
        var description: String {
            switch self {
            case .noData: return String(localized: "That folder holds no LineKeeper Up data (there is no lkup.db in it).")
            }
        }
    }

    /// Store build: the data folder of the disk-image build (`~/Library/Application Support/lkup`) is outside
    /// the sandbox, so the person points the app at it once; the files are copied into the container, and
    /// the plant, its phones and its certificates carry on.
    func importOlderInstall() async {
        let panel = NSOpenPanel()
        panel.title = String(localized: "Choose the data folder of the older install")
        panel.message = String(localized: "Quit the older LineKeeper Up first (Stop server and quit). Its data folder is usually Library/Application Support/lkup in your home folder.")
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.prompt = String(localized: "Import")
        if let entry = getpwuid(getuid()), let dir = entry.pointee.pw_dir {
            panel.directoryURL = URL(fileURLWithPath: Distribution.realHome(String(cString: dir)), isDirectory: true)
                .appendingPathComponent("Library/Application Support/lkup", isDirectory: true)
        }
        guard panel.runModal() == .OK, let source = panel.url else { return }
        await perform { try await self.importData(from: source) }
    }

    /// Copies an older install's data folder into this build's data folder; what was there is set aside
    /// next to it (`lkup.before-import-<time>`), never deleted.
    func importData(from source: URL) async throws {
        let fm = FileManager.default
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        guard fm.fileExists(atPath: source.appendingPathComponent("lkup.db").path) else { throw ImportError.noData }
        let target = config.dataDir
        let wasRunning = agentStatus == .enabled
        if wasRunning {
            try await manager.stop()
            await manager.launchd.waitUntilUnloaded(label: manager.label)
        }
        sessionVerified = false
        if let left = try? fm.contentsOfDirectory(atPath: target.path), !left.isEmpty {
            let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
            try fm.moveItem(at: target, to: target.deletingLastPathComponent().appendingPathComponent("lkup.before-import-\(stamp)", isDirectory: true))
        }
        try fm.createDirectory(at: target, withIntermediateDirectories: true)
        let skipped: Set<String> = ["bin", "server.pid", "station-node.json", ".DS_Store"]
        for name in try fm.contentsOfDirectory(atPath: source.path) where !skipped.contains(name) && !name.hasPrefix("lkup-server") {
            try fm.copyItem(at: source.appendingPathComponent(name), to: target.appendingPathComponent(name))
        }
        client = nil
        caDER = nil
        if wasRunning || prefs.onboarded {
            syncPreferences()
            try await manager.start(config: config, reload: needsReload)
            prefs.registeredBuild = buildIdentifier
        }
        notice = Notice(kind: .success, text: String(localized: "Imported. The server now runs on the data of the older install; phones keep their connection. If this app asks for an admin invite, issue one in the web app."))
    }

    /// "Open web app" (plan 5.5): a ten-minute invite for this app's admin, put into the web app's
    /// `/sign-in?code=` address, which signs the browser in by itself. Without a paired admin the
    /// plain address opens and the person signs in there.
    func openWebApp() {
        Task { await openWebApp(open: true) }
    }

    /// Builds the link (issuing the invite) and opens it in the default browser when `open`.
    @discardableResult
    func openWebApp(open: Bool = true) async -> URL? {
        // The loopback address, not the first LAN one (WebSignIn.localBase), and only once the port answers:
        // the lamp is up to three seconds old, and a browser sent to a server that is still starting shows
        // a page that does not load.
        let address = WebSignIn.localBase(port: config.port)
        guard await serverAnswers() else {
            notice = Notice(kind: .failure, text: String(localized: "The server is not answering yet. Try again in a moment."))
            return nil
        }
        var url = WebSignIn.appUrl(base: address)
        if let adminClient, case .paired(let personId) = pairing {
            do {
                let invite = try await adminClient.createInvite(personId: personId, expiresInS: WebSignIn.inviteLifetimeS)
                url = WebSignIn.url(base: address, code: invite.code)
            } catch {
                notice = Notice(kind: .failure, text: Self.describe(error))
            }
        }
        guard let url else { return nil }
        lastWebSignInURL = url
        if open { NSWorkspace.shared.open(url) }
        return url
    }

    /// A health answer from the server on the loopback address, asked now; up to `seconds` of retries.
    private func serverAnswers(within seconds: TimeInterval = 10) async -> Bool {
        guard let ca = caDER ?? DataDirectory(config.dataDir).caCertificateDER() else { return false }
        let probeClient = ServerClient(baseURL: ServerClient.localURL(port: config.port), anchorsDER: [ca], timeout: 3)
        let deadline = Date().addingTimeInterval(seconds)
        while true {
            if case .health = await probeClient.probe() { return true }
            if Date() >= deadline { return false }
            try? await Task.sleep(for: .milliseconds(500))
        }
    }

    func openLogs() {
        try? FileManager.default.createDirectory(at: paths.logsDir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(paths.logsDir)
    }

    func openHelp() {
        NSWorkspace.shared.open(Links.help)
    }

    func showAbout() {
        NSApp.activate(ignoringOtherApps: true)
        NSApp.orderFrontStandardAboutPanel(options: [.applicationName: String(localized: "LineKeeper Up")])
    }

    func revealInFinder(_ path: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func quit(stoppingServer: Bool) {
        if stoppingServer {
            Task {
                try? await manager.stop()
                NSApp.terminate(nil)
            }
        } else {
            NSApp.terminate(nil)
        }
    }

    // MARK: - window

    /// Opens the app's window at `tab` (or brings it to the front and switches to it).
    func show(_ tab: MainTab) {
        select(tab)
        windows.show(id: Self.mainWindowId, title: String(localized: "LineKeeper Up"), size: CGSize(width: 880, height: 660)) {
            MainWindowView(model: self)
        }
    }

    /// Switches the window's tab. The setup assistant, when it was not on screen, comes back at the
    /// first step that is not done.
    func select(_ tab: MainTab) {
        if tab == .setup, !setup.onScreen { setup.resume() }
        self.tab = tab
    }

    /// What a click on the Dock icon opens when no window is on screen: the tab it was left on, or the
    /// assistant until the server is installed.
    func showMain() {
        show(prefs.onboarded ? tab : .setup)
    }

    /// The setup assistant, at the first step that is not done (or at `step`).
    func showSetup(step: SetupStep? = nil) {
        show(.setup)
        if let step { setup.go(to: step) }
    }

    func showPlantQR() { show(.plantQR) }
    func showPeople() { show(.people) }
    func showSettings() { show(.settings) }
    func showUpdates() { show(.updates) }

    // MARK: - helpers

    private func perform(_ work: @MainActor () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            try await work()
        } catch {
            notice = Notice(kind: .failure, text: Self.describe(error))
        }
        await refresh()
    }

    /// Human text for the errors the server and the system produce.
    nonisolated static func describe(_ error: any Error) -> String {
        if let e = error as? ServerClientError {
            switch e {
            case .http(_, let code, let reason):
                switch code {
                case "invite_invalid": return String(localized: "That invite code is not valid.")
                case "invite_used": return String(localized: "That invite was already used. Issue a new one.")
                case "invite_expired": return String(localized: "That invite has expired. Issue a new one.")
                case "node_revoked", "node_forgotten": return String(localized: "This app's access was revoked. Enter a new admin invite.")
                case "forbidden": return String(localized: "This app is not signed in as an admin.")
                case "unauthorized": return String(localized: "The server does not recognise this app. Enter an admin invite.")
                case "restoring": return String(localized: "The server is restoring a backup. Try again in a moment.")
                default: return String(localized: "Server error: \(String(describing: e))") + (reason.map { " — \($0)" } ?? "")
                }
            case .transport(let message): return String(localized: "Cannot reach the server: \(message)")
            case .decoding(let message): return String(localized: "Unexpected answer from the server: \(message)")
            case .untrusted: return String(localized: "The server presented a certificate that this app does not trust.")
            }
        }
        if let e = error as? LaunchdError { return String(localized: "launchd refused: \(e.description)") }
        if let e = error as? ServerManagerError { return e.description }
        if let e = error as? OnboardingError { return e.text }
        return error.localizedDescription
    }
}

/// Where the app sends people on the web.
enum Links {
    static let help = URL(string: "https://lnkeep.tech/support.html")!
    /// Where new versions are published. The source repository is private: its releases page is a 404 for a plant.
    static let downloads = URL(string: "https://lnkeep.tech/up#download")!
}

enum OnboardingStep: Int, CaseIterable {
    case installing
    case registering
    case starting
    case pairing
    case done
}

enum OnboardingError: Error, Equatable {
    case portBusy(Int)
    case failed(String?)
    case timeout

    var text: String {
        switch self {
        case .portBusy(let port): return String(localized: "Port \(String(port)) is already in use on this Mac. Choose another port and try again.")
        case .failed(let hint): return String(localized: "The server did not start.") + (hint.map { " \($0)" } ?? "")
        case .timeout: return String(localized: "The server did not answer within 90 seconds. Check the logs.")
        }
    }
}
