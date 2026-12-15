import AppKit
import LKUpKit
import SwiftUI

/// Drives the real app without a hand on the mouse (apps/mac/README.md "Tests"):
/// `LKUP_MAC_AUTOPILOT="install,status,people,addperson,invite,backup,web,windows,snapshots,quit"` runs
/// those steps against the live model after launch and logs to stderr; `LKUP_MAC_AUTOPILOT_DIR` receives
/// the rendered views. The `setup:*` steps drive the setup assistant (plan 5.3, 5.5) with fixed values:
/// `setup:status`, `setup:admin`, `setup:plant`, `setup:people`, `setup:invite`, `setup:task`,
/// `setup:backup`, `setup:finish`, `setup:reopen`, `setup:render`; `shots` captures the real window
/// through the window server at every tab and every step of the setup assistant; `menu` logs the
/// activation policy (Dock icon) and the main menu. Ignored when the variable is absent.
@MainActor
enum Autopilot {
    static func runIfRequested(model: AppModel) {
        guard let spec = ProcessInfo.processInfo.environment["LKUP_MAC_AUTOPILOT"], !spec.isEmpty else { return }
        let dir = URL(fileURLWithPath: ProcessInfo.processInfo.environment["LKUP_MAC_AUTOPILOT_DIR"] ?? NSTemporaryDirectory(), isDirectory: true)
        let steps = spec.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
        Task { await run(steps: steps, model: model, dir: dir) }
    }

    private static func log(_ message: String) {
        FileHandle.standardError.write(Data("[autopilot] \(message)\n".utf8))
    }

    private static func describe(_ model: AppModel) -> String {
        "overridden=\(model.prefs.overriddenForThisRun) state=\(model.state) pairing=\(model.pairing) instance=\(model.instanceId ?? "-") fingerprint=\(model.fingerprint ?? "-") addresses=\(model.addresses) agent=\(model.agentStatus.rawValue) legacyAgent=\(model.manager.hasLegacyAgent) notice=\(model.notice?.text ?? "-")"
    }

    private static func describeBackups(_ model: AppModel) -> String {
        let s = model.backupStatus
        return "backup folder=\(s.folderPath ?? "-") success=\(s.lastSuccessAt.map { "\($0)" } ?? "-") error=\(s.lastError ?? "-") note=\(s.lastNote ?? "-") summary=\(s.lastSummary ?? "-") snapshot=\(s.lastSnapshot ?? "-") attention=\(s.needsAttention(now: Date())) item=\(BackupAgent.agent.status.rawValue) destination=\(model.backupDestination?.path ?? "-") notice=\(model.notice?.text ?? "-")"
    }

    private static func describeSetup(_ setup: SetupModel) -> String {
        let states = SetupStep.allCases.map { "\($0)=\(setup.progress[$0] == .done ? "done" : "todo")" }.joined(separator: " ")
        return "progress \(setup.progress.doneCount)/\(setup.progress.total) finished=\(setup.isFinished) next=\(setup.nextStep.map { "\($0)" } ?? "-") org=\(setup.facts.orgName ?? "-") site=\(setup.facts.siteName ?? "-") adminEmail=\(setup.facts.adminEmail ?? "-") password=\(setup.facts.adminHasPassword) manager=\(setup.manager?.name ?? "-") technician=\(setup.technician?.name ?? "-") phone=\(setup.technicianPhone?.label ?? "-") task=\(setup.firstTask.map { "\($0.number ?? "?") \($0.statusRaw)" } ?? "-") snapshots=\(setup.snapshots?.snapshots.count ?? -1) | \(states)"
    }

    static func run(steps: [String], model: AppModel, dir: URL) async {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for step in steps {
            log("step \(step)")
            do {
                switch step {
                case "install":
                    try await model.install(dataDirPath: model.prefs.dataDirPath, port: model.prefs.port) { log("  progress \($0)") }
                case "status":
                    await model.refresh()
                    log("  \(describe(model))")
                case "trustprofile":
                    // The profile the store build offers for trust: fetched like the Trust button does, not saved.
                    guard let client = model.publicClient else { throw SmokeFailure(step: step, detail: "no client") }
                    let profile = try await client.trustProfile()
                    let text = String(data: profile, encoding: .utf8) ?? ""
                    log("  trust profile \(profile.count) bytes, has root payload=\(text.contains("com.apple.security.root")), trusted=\(String(describing: model.trustedInBrowsers))")
                case let s where s.hasPrefix("backupfolder:"):
                    // A folder the sandbox can already reach (the container); the real flow goes through the open panel.
                    let folder = URL(fileURLWithPath: String(s.dropFirst(13)), isDirectory: true)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    await model.setBackupFolder(folder)
                    log("  \(describeBackups(model))")
                case "stopbackup":
                    await model.stopBackupCopies()
                    log("  \(describeBackups(model))")
                case "import-selftest":
                    // Copies the live data folder next to itself and imports that copy: the set-aside and copy code.
                    let fm = FileManager.default
                    let fixture = model.paths.appSupportDir.appendingPathComponent("fixture-old-install", isDirectory: true)
                    try? fm.removeItem(at: fixture)
                    try await model.manager.stop()
                    await model.manager.launchd.waitUntilUnloaded(label: model.manager.label)
                    try fm.copyItem(at: model.config.dataDir, to: fixture)
                    try await model.importData(from: fixture)
                    try? fm.removeItem(at: fixture)
                    await model.refresh()
                    log("  imported; \(describe(model))")
                case "demo:on":
                    model.prefs.demoPlant = true
                    log("  demo plant for the first start: on")
                case "identity":
                    if let id = model.identity {
                        let req = PairRequest(code: "AAAA-BBBB", node: id.pairNode(label: model.machineLabel))
                        log("  identity \(id.nodeId) paired=\(id.isPaired) request=\(String(data: (try? Api.encoder.encode(req)) ?? Data(), encoding: .utf8) ?? "-")")
                    } else {
                        log("  no identity")
                    }
                case "logs":
                    // The sandbox keeps a shell out of the group container: the app reads its own logs.
                    for url in [model.paths.serverStdoutLog, model.paths.serverStderrLog] {
                        log("  \(url.path)")
                        for line in LogTail.lastLines(of: url, count: 25) { log("    \(line)") }
                    }
                    let data = model.dataDirectory
                    log("  data dir \(data.url.path) exists=\(data.exists()) firstInvite=\(data.firstInvite() ?? "-") identityFile=\(FileManager.default.fileExists(atPath: model.paths.identityFile.path))")
                case "people":
                    try await model.loadPeople()
                    for p in model.people {
                        log("  person \(p.personId) \(p.name) role=\(p.role?.rawValue ?? "-") nodes=\(p.nodes.map { "\($0.kind):\($0.label ?? $0.nodeId)\($0.isRevoked ? ":revoked" : "")" })")
                    }
                case "addperson":
                    let id = try await model.addPerson(name: "Autopilot Tech", role: .technician)
                    log("  created \(id)")
                case "invite":
                    guard let person = model.people.last else { throw SmokeFailure(step: step, detail: "no people loaded") }
                    let invite = try await model.invite(personId: person.personId)
                    log("  invite \(invite.code) for \(person.name) until \(invite.expiresAtDate)")
                case "backup":
                    await model.backupNow()
                    log("  backup=\(model.lastBackup?.file ?? "-") notice=\(model.notice?.text ?? "-")")
                case "web":
                    // The "Open web app" link without opening a browser: the URL carries a 10-minute invite.
                    let url = await model.openWebApp(open: false)
                    log("  web=\(url?.absoluteString ?? "-") trusted=\(String(describing: model.trustedInBrowsers)) signedInAs=\(model.signedInAs ?? "-") notice=\(model.notice?.text ?? "-")")
                case "stop":
                    await model.stopServer()
                    log("  \(describe(model))")
                case "start":
                    await model.startServer()
                    log("  \(describe(model))")
                case "setup:status":
                    await model.setup.refresh(force: true)
                    log("  \(describeSetup(model.setup))")
                case "setup:admin":
                    try await model.setup.saveAdmin(name: "Ann Admin", email: "admin@plant.example", password: "first password")
                    log("  \(describeSetup(model.setup))")
                case "setup:plant":
                    try await model.setup.savePlant(orgName: "Acme Plastics", siteName: "Rancho line", timezone: TimeZone.current.identifier)
                    log("  \(describeSetup(model.setup))")
                case "setup:people":
                    var people: [SetupModel.NewPerson] = []
                    if model.setup.manager == nil { people.append(.init(name: "Max Manager", email: "max@plant.example", role: .manager)) }
                    if model.setup.technician == nil { people.append(.init(name: "Tom Tech", email: "", role: .technician)) }
                    try await model.setup.createPeople(people)
                    log("  \(describeSetup(model.setup))")
                case "setup:invite":
                    guard let tech = model.setup.technician else { throw SmokeFailure(step: step, detail: "no technician") }
                    let invite = try await model.setup.invite(for: tech)
                    log("  invite \(invite.code) for \(tech.name) qr=\(model.setup.inviteQR(invite)?.text ?? "-")")
                case "setup:task":
                    let task = try await model.setup.createFirstTask()
                    log("  task \(task.map { "\($0.number ?? "?") \($0.workOrderId) \($0.statusRaw)" } ?? "-")")
                case "setup:backup":
                    await model.setup.backupNow()
                    log("  backup=\(model.lastBackup?.file ?? "-") snapshots=\(model.setup.snapshots?.snapshots.count ?? -1)")
                case "setup:finish":
                    try await model.setup.finish()
                    log("  \(describeSetup(model.setup))")
                case "setup:reopen":
                    try await model.setup.reopen()
                    log("  \(describeSetup(model.setup))")
                case "setup:render":
                    await model.setup.refresh(force: true)
                    for s in SetupStep.allCases {
                        model.setup.go(to: s)
                        render(SetupAssistantView(model: model).frame(width: 880, height: 660), "setup-\(s.rawValue + 1)-\(s)", to: dir)
                    }
                    render(MenuView(model: model), "menu", to: dir)
                case "shots":
                    // Real windows captured as the person sees them (ImageRenderer draws no AppKit-backed
                    // controls: text fields, scroll views, progress bars come out blank).
                    await model.setup.refresh(force: true)
                    for s in SetupStep.allCases {
                        model.showSetup(step: s)
                        try await Task.sleep(for: .milliseconds(700))
                        capture(windowId: AppModel.mainWindowId, "setup-\(s.rawValue + 1)-\(s)", to: dir)
                    }
                    for tab in MainTab.visible where tab != .setup {
                        model.show(tab)
                        try await Task.sleep(for: .seconds(tab == .people ? 1 : 0.7))
                        capture(windowId: AppModel.mainWindowId, "tab-\(tab.rawValue)", to: dir)
                        if tab == .overview || tab == .settings {
                            scrollToEnd(windowId: AppModel.mainWindowId)
                            try await Task.sleep(for: .milliseconds(300))
                            capture(windowId: AppModel.mainWindowId, "tab-\(tab.rawValue)-end", to: dir)
                        }
                    }
                    model.windows.close(id: AppModel.mainWindowId)
                    render(MenuView(model: model), "menu", to: dir)
                case let s where s.hasPrefix("agent-probe:"):
                    // Registers another plist of the bundle (a test build adds one with its own label),
                    // reports what SMAppService says, and unregisters it: the server's item is not touched.
                    let name = String(s.dropFirst("agent-probe:".count))
                    let probe = AppServiceAgent(plistName: name)
                    log("  \(name): before=\(probe.status.rawValue)")
                    do {
                        try probe.register()
                        log("  registered: status=\(probe.status.rawValue)")
                    } catch {
                        let e = error as NSError
                        log("  register failed: \(e.domain) \(e.code) \(e.localizedDescription) \(e.userInfo)")
                    }
                    try await Task.sleep(for: .seconds(20))
                    let label = name.replacingOccurrences(of: ".plist", with: "")
                    let job = await LaunchdClient().info(label: label)
                    log("  job \(label): \(job.map { "pid \($0.pid.map(String.init) ?? "-") running=\($0.isRunning) exit=\($0.lastExitCode.map(String.init) ?? "-")" } ?? "none")")
                    do {
                        try await probe.unregister()
                        log("  unregistered: status=\(probe.status.rawValue)")
                    } catch {
                        log("  unregister failed: \(error)")
                    }
                case let s where s.hasPrefix("backup:folder:"):
                    await model.setBackupFolder(URL(fileURLWithPath: String(s.dropFirst("backup:folder:".count)), isDirectory: true))
                    log("  \(describeBackups(model))")
                case "backup:copy":
                    await model.copyBackupsNow(force: true)
                    log("  \(describeBackups(model))")
                case "backup:status":
                    await model.refresh()
                    log("  \(describeBackups(model))")
                case "backup:stop":
                    await model.stopBackupCopies()
                    log("  \(describeBackups(model))")
                case "agent":
                    await model.refresh()
                    let job = await model.manager.jobInfo()
                    log("  agent=\(model.agentStatus.rawValue) job=\(job.map { "pid \($0.pid.map(String.init) ?? "-") running=\($0.isRunning)" } ?? "none") legacyAgent=\(model.manager.hasLegacyAgent) legacyBinary=\(model.manager.installed.exists()) bundled=\(model.bundledServerVersion ?? "-") running=\(model.health?.version ?? "-") notice=\(model.notice?.text ?? "-")")
                case "menu":
                    let policy: String
                    switch NSApp.activationPolicy() {
                    case .regular: policy = "regular"
                    case .accessory: policy = "accessory"
                    case .prohibited: policy = "prohibited"
                    @unknown default: policy = "?"
                    }
                    let menu = NSApp.mainMenu?.items ?? []
                    log("  policy=\(policy) showInDock=\(model.prefs.showInDock) windows=\(model.windows.openIds) menu=\(menu.map(\.title))")
                    for item in menu {
                        let items = (item.submenu?.items ?? []).filter { !$0.isHidden }
                        log("  \(item.title.isEmpty ? "(app)" : item.title): \(items.map { $0.isSeparatorItem ? "—" : $0.title + ($0.isEnabled ? "" : " (off)") })")
                    }
                case "windows":
                    for tab in MainTab.visible {
                        model.show(tab)
                        try await Task.sleep(for: .milliseconds(500))
                        for w in NSApp.windows where w.isVisible {
                            log("  \(tab.rawValue): window \"\(w.title)\" \(Int(w.frame.width))x\(Int(w.frame.height)) min=\(Int(w.contentMinSize.width))x\(Int(w.contentMinSize.height)) toolbar=\(w.toolbar?.items.count ?? 0) items")
                        }
                    }
                case "snapshots":
                    try await model.loadPeople()
                    render(MenuView(model: model), "menu", to: dir)
                    render(SetupAssistantView(model: model).frame(width: 880, height: 660), "setup", to: dir)
                    if let qr = model.plantQR {
                        render(Poster(qr: qr, appVersion: model.appVersion, storeBuild: model.distribution.isAppStore).frame(width: 520), "poster", to: dir)
                        var withInvite = qr
                        withInvite.invite = "ABCD-EFGH"
                        render(InviteSheet(model: model, invite: .init(person: model.people.first ?? AdminPerson(personId: "x", name: "Demo", role: .admin, siteIds: [], createdAt: 0, nodes: []), response: InviteResponse(code: "ABCD-EFGH", expiresAt: Int64(Date().timeIntervalSince1970 * 1000) + 86_400_000))), "invite", to: dir)
                    }
                    render(SettingsView(model: model).frame(width: 520, height: 420), "settings", to: dir)
                    render(UpdatesView(model: model).frame(width: 460), "updates", to: dir)
                    render(PeopleView(model: model).frame(width: 720, height: 480), "people", to: dir)
                case let s where s.hasPrefix("wait:"):
                    try await Task.sleep(for: .seconds(Double(s.dropFirst(5)) ?? 1))
                case let s where s.hasPrefix("port:"):
                    await model.applySettings(port: Int(s.dropFirst(5)) ?? model.prefs.port, dataDirPath: model.prefs.dataDirPath)
                    log("  \(describe(model))")
                case let s where s.hasPrefix("pair:"):
                    try await model.pair(code: String(s.dropFirst(5)))
                    log("  paired \(model.pairing)")
                case "quit":
                    log("done")
                    NSApp.terminate(nil)
                default:
                    log("  unknown step")
                }
            } catch {
                log("  ERROR \(AppModel.describe(error)) | \(error)")
            }
        }
        log("finished")
    }

    /// A screenshot of one of the app's own windows (`Windows.show` id) through the window server;
    /// the app's own windows need no screen-recording permission.
    private static func capture(windowId: String, _ name: String, to dir: URL) {
        guard let window = NSApp.windows.first(where: { $0.identifier?.rawValue == windowId }), window.isVisible else {
            log("  capture \(name): window \(windowId) not visible")
            return
        }
        let id = CGWindowID(window.windowNumber)
        guard let cg = CGWindowListCreateImage(.null, .optionIncludingWindow, id, [.boundsIgnoreFraming, .bestResolution]) else {
            log("  capture \(name): CGWindowListCreateImage failed")
            return
        }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:]) else {
            log("  capture \(name): no png")
            return
        }
        let url = dir.appendingPathComponent("\(name).png")
        try? png.write(to: url)
        log("  capture \(name): \(url.path) \(cg.width)x\(cg.height)")
    }

    /// Scrolls the first scroll view of the window to its end (the bottom of a form taller than the window).
    private static func scrollToEnd(windowId: String) {
        func firstScrollView(in view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView { return scroll }
            for sub in view.subviews { if let found = firstScrollView(in: sub) { return found } }
            return nil
        }
        guard let window = NSApp.windows.first(where: { $0.identifier?.rawValue == windowId }),
            let content = window.contentView, let scroll = firstScrollView(in: content), let document = scroll.documentView
        else { return }
        let y = document.isFlipped ? max(0, document.frame.height - scroll.contentView.bounds.height) : 0
        scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    private static func render<V: View>(_ view: V, _ name: String, to dir: URL) {
        let renderer = ImageRenderer(content: view.background(Color(nsColor: .windowBackgroundColor)))
        renderer.scale = 2
        guard let image = renderer.nsImage, let tiff = image.tiffRepresentation,
            let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:])
        else {
            log("  render \(name): failed")
            return
        }
        let url = dir.appendingPathComponent("\(name).png")
        try? png.write(to: url)
        log("  render \(name): \(url.path) \(Int(image.size.width))x\(Int(image.size.height))")
    }
}
