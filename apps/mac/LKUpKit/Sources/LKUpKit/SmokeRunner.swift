import Foundation

/// End-to-end check on a real Mac without the UI (scripts/smoke.sh): start the bundled server binary on
/// a temporary data dir as a child process, pair as a station with the first invite, create a person,
/// issue an invite, list people, snapshot, read the journal status, then walk the setup assistant's
/// endpoints (admin account, plant, a manager with an email, the first task, the completion stamp).
public struct SmokeOptions: Sendable {
    public var binary: URL
    public var dataDir: URL
    public var port: Int
    public var expectedVersion: String?

    public init(binary: URL, dataDir: URL, port: Int, expectedVersion: String?) {
        self.binary = binary
        self.dataDir = dataDir
        self.port = port
        self.expectedVersion = expectedVersion
    }

    /// `--smoke --data-dir <dir> --port <n> [--binary <path>] [--expect-version <v>]`; nil when `--smoke` is absent.
    public static func parse(_ arguments: [String], defaultBinary: URL?) -> SmokeOptions? {
        guard arguments.contains("--smoke") else { return nil }
        func value(_ flag: String) -> String? {
            guard let i = arguments.firstIndex(of: flag), i + 1 < arguments.count else { return nil }
            return arguments[i + 1]
        }
        guard let binary = value("--binary").map({ URL(fileURLWithPath: $0) }) ?? defaultBinary else { return nil }
        let dataDir = value("--data-dir").map { URL(fileURLWithPath: $0) }
            ?? FileManager.default.temporaryDirectory.appendingPathComponent("lkup-mac-smoke-\(UUID().uuidString)")
        return SmokeOptions(
            binary: binary,
            dataDir: dataDir,
            port: value("--port").flatMap(Int.init) ?? 8433,
            expectedVersion: value("--expect-version")
        )
    }
}

public struct SmokeFailure: Error, CustomStringConvertible, Sendable {
    public var step: String
    public var detail: String
    public var description: String { "\(step): \(detail)" }

    public init(step: String, detail: String) {
        self.step = step
        self.detail = detail
    }
}

public enum SmokeRunner {
    public static func run(_ options: SmokeOptions, log: @escaping @Sendable (String) -> Void) async -> Int32 {
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: options.dataDir, withIntermediateDirectories: true)
        } catch {
            log("cannot create \(options.dataDir.path): \(error)")
            return 1
        }
        let logURL = options.dataDir.appendingPathComponent("smoke-server.log")
        fm.createFile(atPath: logURL.path, contents: nil)
        let process = Process()
        process.executableURL = options.binary
        process.environment = [
            "PATH": "/usr/bin:/bin",
            "HOME": NSHomeDirectory(),
            "LKUP_DATA_DIR": options.dataDir.path,
            "LKUP_HOST": "127.0.0.1",
            "LKUP_PORT": String(options.port),
        ]
        let handle = try? FileHandle(forWritingTo: logURL)
        process.standardOutput = handle
        process.standardError = handle
        defer {
            if process.isRunning {
                process.terminate()
                process.waitUntilExit()
            }
            try? handle?.close()
        }
        do {
            try process.run()
            log("started \(options.binary.lastPathComponent) pid \(process.processIdentifier) on port \(options.port)")
            try await steps(options, process: process, log: log)
            log("smoke OK")
            return 0
        } catch {
            log("smoke FAILED: \(error)")
            if let tail = try? String(contentsOf: logURL, encoding: .utf8), !tail.isEmpty {
                log("--- server log ---\n\(tail)")
            }
            return 1
        }
    }

    private static func steps(_ o: SmokeOptions, process: Process, log: @escaping @Sendable (String) -> Void) async throws {
        let dataDir = DataDirectory(o.dataDir)
        // 1. Certificates appear before the server listens; then health answers over our CA.
        var health: HealthResponse?
        var client: ServerClient?
        for _ in 0..<120 {
            if !process.isRunning { throw SmokeFailure(step: "start", detail: "server exited with \(process.terminationStatus)") }
            if client == nil, let ca = dataDir.caCertificateDER() {
                client = ServerClient(baseURL: ServerClient.localURL(port: o.port), anchorsDER: [ca], timeout: 5)
            }
            if let c = client, case .health(let h) = await c.probe() {
                health = h
                break
            }
            try await Task.sleep(for: .milliseconds(250))
        }
        guard var api = client, let h = health else { throw SmokeFailure(step: "health", detail: "no answer in 30 s") }
        log("health: version \(h.version), instance \(h.instanceId), fingerprint \(h.fingerprint)")
        if let expected = o.expectedVersion, expected != h.version {
            throw SmokeFailure(step: "health", detail: "version \(h.version), expected \(expected)")
        }
        guard let ca = dataDir.ca(), ca.spkiFingerprint == h.fingerprint else {
            throw SmokeFailure(step: "fingerprint", detail: "ca.crt SPKI does not match /api/health")
        }
        guard let leaf = dataDir.leaf(), leaf.subjectAlternativeNames.contains(.ip("127.0.0.1")) else {
            throw SmokeFailure(step: "san", detail: "server.crt has no 127.0.0.1 in its SAN")
        }
        log("addresses: \(ServerAddresses.urls(san: leaf.subjectAlternativeNames, port: o.port).joined(separator: " "))")

        // 2. Pair as a station with the first invite.
        guard let invite = dataDir.firstInvite() else { throw SmokeFailure(step: "first-invite", detail: "first-invite.txt missing") }
        let identity = NodeIdentity.generate()
        let paired = try await api.pair(PairRequest(code: invite, node: identity.pairNode(label: "smoke station")))
        guard paired.role == Role.admin.rawValue, paired.nodeId == identity.nodeId, paired.instanceId == h.instanceId else {
            throw SmokeFailure(step: "pair", detail: "unexpected answer \(paired)")
        }
        api = api.withToken(paired.token)
        log("paired node \(identity.nodeId) as \(paired.personId) (\(paired.role))")
        if fm.fileExists(atPath: FirstInvite.url(dataDir: o.dataDir).path) {
            throw SmokeFailure(step: "pair", detail: "first-invite.txt survived the pairing")
        }
        let session = try await api.session()
        guard session.isAdmin, session.nodeId == identity.nodeId else { throw SmokeFailure(step: "session", detail: "\(session)") }

        // 3. Admin: people, person, invite, list, snapshot, journal.
        let before = try await api.people()
        guard before.count == 1, before[0].nodes.map(\.nodeId) == [identity.nodeId] else {
            throw SmokeFailure(step: "people", detail: "expected Admin with our node, got \(before)")
        }
        let personId = try await api.createPerson(name: "Smoke Tech", role: .technician)
        let issued = try await api.createInvite(personId: personId, expiresInS: 3600)
        guard InviteCode.display(issued.code) == issued.code else { throw SmokeFailure(step: "invite", detail: issued.code) }
        log("person \(personId), invite \(issued.code)")
        let after = try await api.people()
        guard after.count == 2, after[1].personId == personId, after[1].role == .technician else {
            throw SmokeFailure(step: "people", detail: "expected two people, got \(after)")
        }
        let snapshot = try await api.snapshot()
        guard fm.fileExists(atPath: snapshot.file) else { throw SmokeFailure(step: "snapshot", detail: "missing \(snapshot.file)") }
        log("snapshot \(snapshot.file) at #\(snapshot.seqHigh)")
        let journal = try await api.journal()
        guard journal.seqHigh >= snapshot.seqHigh else { throw SmokeFailure(step: "journal", detail: "\(journal)") }
        let qr = PlantQR(url: ServerAddresses.primary(san: leaf.subjectAlternativeNames, port: o.port) ?? "", fingerprint: h.fingerprint, instanceId: h.instanceId, invite: issued.code)
        guard let back = PlantQR.parse(qr.text), back == qr else { throw SmokeFailure(step: "qr", detail: qr.text) }
        log("qr \(qr.text)")

        // 4. The setup assistant's endpoints (contracts §18): admin account, plant, a person with an
        //    email, the first task, the snapshot list, the completion stamp.
        try await api.updatePerson(paired.personId, UpdatePersonRequest(name: "Ann Admin", email: "admin@plant.example"))
        try await api.setPassword(personId: paired.personId, password: "first password")
        let me = try await api.people().first { $0.personId == paired.personId }
        guard me?.email == "admin@plant.example", me?.hasPassword == true else {
            throw SmokeFailure(step: "admin", detail: "expected email and password on \(String(describing: me))")
        }
        var plant = try await api.plant()
        guard plant.org.name == "LineKeeper Up", plant.org.setupCompletedAt == nil, let site = plant.mainSite else {
            throw SmokeFailure(step: "plant", detail: "\(plant)")
        }
        plant = try await api.updatePlant(PlantPatch(orgName: "Acme Plastics", siteId: site.id, siteName: "Rancho line"))
        guard plant.org.name == "Acme Plastics", plant.mainSite?.name == "Rancho line" else {
            throw SmokeFailure(step: "plant", detail: "update not applied: \(plant)")
        }
        let managerId = try await api.createPerson(name: "Max Manager", role: .manager, email: "max@plant.example")
        guard try await api.people().first(where: { $0.personId == managerId })?.email == "max@plant.example" else {
            throw SmokeFailure(step: "people", detail: "manager without email")
        }
        let created = try await api.createWorkOrder(CreateWorkOrderRequest(title: "Check in from your phone", description: "Press Start, then Done.", assigneeId: personId))
        guard created.number == "WO-1" else { throw SmokeFailure(step: "work-order", detail: "\(created)") }
        let orders = try await api.workOrders(assigneeId: personId)
        guard orders.count == 1, orders[0].workOrderId == created.workOrderId, orders[0].status == .open, orders[0].assigneeId == personId else {
            throw SmokeFailure(step: "work-orders", detail: "\(orders)")
        }
        guard try await api.workOrders(assigneeId: managerId).isEmpty else { throw SmokeFailure(step: "work-orders", detail: "filter ignored") }
        log("first task \(created.number ?? "?") \(created.workOrderId) for \(personId)")
        let snapshots = try await api.snapshots()
        guard snapshots.snapshots.contains(where: { $0.file == snapshot.file }) else {
            throw SmokeFailure(step: "snapshots", detail: "\(snapshots)")
        }
        plant = try await api.updatePlant(PlantPatch(setupCompletedAt: Int64(Date().timeIntervalSince1970 * 1000)))
        guard plant.org.setupCompletedAt != nil else { throw SmokeFailure(step: "finish", detail: "\(plant)") }
        var facts = SetupFacts()
        facts.serverRunning = true
        facts.trustedInBrowsers = true
        facts.apply(people: try await api.people(), adminPersonId: paired.personId)
        facts.apply(plant: plant)
        facts.hasSnapshot = true
        facts.firstTaskStatus = orders[0].status
        let progress = SetupProgress.evaluate(facts)
        guard progress[.admin] == .done, progress[.plant] == .done, progress[.people] == .done, progress[.backup] == .done,
            progress[.phones] == .todo, progress[.firstTask] == .todo
        else { throw SmokeFailure(step: "progress", detail: "\(progress.states)") }
        log("setup progress \(progress.doneCount)/\(progress.total)")
    }

    private static var fm: FileManager { .default }
}
