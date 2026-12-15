import AppKit
import Foundation
import LKUpKit
import Observation

/// The setup assistant's state (plan 5.3, 5.5): the facts gathered from the server and this Mac, the
/// evaluated checklist, the step on screen and the action of every step. Owned by `AppModel`, which
/// feeds it on every refresh; the window and the menu read it. Nothing here is remembered as a flag:
/// a step is done when the server says so, so the assistant resumes where it stopped after a restart.
@MainActor
@Observable
final class SetupModel {
    unowned let app: AppModel

    private(set) var facts = SetupFacts()
    private(set) var progress = SetupProgress.evaluate(SetupFacts())
    private(set) var plant: PlantInfo?
    /// The technician's first task, once it exists.
    private(set) var firstTask: WorkOrderSummary?
    private(set) var snapshots: SnapshotsResponse?
    /// Invites issued in this session for the phones step, by person id.
    private(set) var invites: [String: InviteResponse] = [:]
    /// The last server read that failed, for the window's footer.
    private(set) var lastError: String?
    /// The step on screen.
    var current: SetupStep = .server
    /// True while the assistant is on screen (its tab of the window): facts are read every couple of seconds then.
    var onScreen = false

    private var lastLoadAt: Date = .distantPast
    private var loading = false

    /// The title of the first task; the technician reads it on the phone.
    nonisolated static var firstTaskTitle: String { String(localized: "Check in from your phone") }
    nonisolated static var firstTaskDescription: String {
        String(localized: "This is a test task from the setup on the plant Mac. Press Start, then Done. That proves your phone is connected, signed in and syncing.")
    }

    init(app: AppModel) {
        self.app = app
    }

    // MARK: - derived

    /// Either wizard pressed Finish.
    var isFinished: Bool { facts.setupCompletedAt != nil }
    var adminPerson: AdminPerson? { app.people.first { $0.personId == app.identity?.personId } }
    var manager: AdminPerson? { app.people.first { $0.role == .manager } }
    var technician: AdminPerson? { app.people.first { $0.role == .technician } }
    var mainSite: PlantSite? { plant?.mainSite }
    var technicianPhone: AdminNode? { technician?.nodes.first { $0.kind == "phone" && !$0.isRevoked } }

    /// What the menu shows under the progress bar: the first step that is not done.
    var nextStep: SetupStep? {
        guard app.prefs.onboarded else { return .server }
        return progress.firstIncomplete
    }

    /// Where the assistant opens: the first step that is not done, or the last one when all are.
    func resume() {
        current = app.prefs.onboarded ? (progress.firstIncomplete ?? .backup) : .server
    }

    func go(to step: SetupStep) {
        current = step
    }

    func next() {
        if let n = current.next { current = n }
    }

    func back() {
        if let p = current.previous { current = p }
    }

    // MARK: - facts

    /// Called by `AppModel.refresh()`: the cheap facts every time, the server reads on a cadence
    /// (every 2 s while the assistant is on screen, every 10 s while the setup is unfinished, else a minute).
    func refresh(force: Bool = false) async {
        facts.serverRunning = app.state.isRunning
        facts.trustedInBrowsers = app.trustedInBrowsers
        facts.apply(people: app.people, adminPersonId: app.identity?.personId)
        let interval: TimeInterval = onScreen ? 2 : (isFinished ? 60 : 10)
        if app.isAdminConnected, !loading, force || Date().timeIntervalSince(lastLoadAt) >= interval {
            loading = true
            lastLoadAt = Date()
            await loadFromServer()
            loading = false
        }
        progress = SetupProgress.evaluate(facts)
    }

    private func loadFromServer() async {
        guard let client = app.adminClient else { return }
        do {
            try await app.loadPeople()
            facts.apply(people: app.people, adminPersonId: app.identity?.personId)
            let plant = try await client.plant()
            self.plant = plant
            facts.apply(plant: plant)
            let snaps = try await client.snapshots()
            snapshots = snaps
            facts.hasSnapshot = !snaps.snapshots.isEmpty
            let orders = try await client.workOrders()
            firstTask = Self.pickFirstTask(orders, rememberedId: app.prefs.setupTaskId)
            facts.firstTaskStatus = firstTask?.status
            lastError = nil
        } catch {
            lastError = AppModel.describe(error)
        }
    }

    /// The remembered task, else the oldest work order with the assistant's title (the list is newest first).
    nonisolated static func pickFirstTask(_ orders: [WorkOrderSummary], rememberedId: String?) -> WorkOrderSummary? {
        if let id = rememberedId, let wo = orders.first(where: { $0.workOrderId == id }) { return wo }
        return orders.last { $0.title == firstTaskTitle }
    }

    // MARK: - actions of the steps

    private func client() throws -> ServerClient {
        guard let c = app.adminClient else { throw ServerClientError.transport(String(localized: "The app is not connected to the server as an admin yet.")) }
        return c
    }

    /// Step "Administrator": name and email on the person, the password when given.
    func saveAdmin(name: String, email: String, password: String?) async throws {
        let api = try client()
        guard let me = app.identity?.personId else { throw ServerClientError.transport("not paired") }
        let patch = UpdatePersonRequest(
            name: name == adminPerson?.name ? nil : name,
            email: email == (adminPerson?.email ?? "") ? nil : email
        )
        if patch.name != nil || patch.email != nil {
            try await api.updatePerson(me, patch)
        }
        if let password, !password.isEmpty {
            try await api.setPassword(personId: me, password: password)
        }
        await refresh(force: true)
    }

    /// Step "Plant": the organization and the first site.
    func savePlant(orgName: String, siteName: String, timezone: String?) async throws {
        let api = try client()
        var patch = PlantPatch()
        if orgName != plant?.org.name { patch.orgName = orgName }
        if let site = mainSite {
            patch.siteId = site.id
            if siteName != site.name { patch.siteName = siteName }
            if let timezone, timezone != site.timezone { patch.timezone = timezone }
        }
        if patch != PlantPatch() {
            let updated = try await api.updatePlant(patch)
            plant = updated
            facts.apply(plant: updated)
        }
        await refresh(force: true)
    }

    struct NewPerson: Equatable {
        var name: String
        var email: String
        var role: Role
    }

    /// Step "People": creates the ones that do not exist yet.
    func createPeople(_ people: [NewPerson]) async throws {
        let api = try client()
        for p in people {
            let name = p.name.trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty else { continue }
            let email = p.email.trimmingCharacters(in: .whitespaces)
            _ = try await api.createPerson(name: name, role: p.role, siteId: mainSite?.id, email: email.isEmpty ? nil : email)
        }
        try await app.loadPeople()
        await refresh(force: true)
    }

    /// Step "Phones": one invite per person for this session (24 h on the server).
    func invite(for person: AdminPerson) async throws -> InviteResponse {
        if let existing = invites[person.personId], existing.expiresAtDate > Date().addingTimeInterval(60) { return existing }
        let issued = try await client().createInvite(personId: person.personId)
        invites[person.personId] = issued
        return issued
    }

    /// The QR of the phones step: the plant QR plus the invite.
    func inviteQR(_ invite: InviteResponse) -> PlantQR? {
        guard var qr = app.plantQR else { return nil }
        qr.invite = invite.code
        return qr
    }

    /// Step "First task": a work order for the technician; remembered so the step tracks this one.
    @discardableResult
    func createFirstTask() async throws -> WorkOrderSummary? {
        let api = try client()
        guard let tech = technician else { throw ServerClientError.transport(String(localized: "Add a technician first (step 5).")) }
        let created = try await api.createWorkOrder(CreateWorkOrderRequest(
            title: Self.firstTaskTitle,
            description: Self.firstTaskDescription,
            assigneeId: tech.personId,
            siteId: mainSite?.id,
            priority: .medium
        ))
        app.prefs.setupTaskId = created.workOrderId
        await refresh(force: true)
        return firstTask
    }

    /// Step "Backup": a snapshot through the app's usual action.
    func backupNow() async {
        await app.backupNow()
        await refresh(force: true)
    }

    /// Finish: `org.setup_completed_at = now`; the web checklist and the menu read the same field.
    func finish() async throws {
        let api = try client()
        let updated = try await api.updatePlant(PlantPatch(setupCompletedAt: Int64(Date().timeIntervalSince1970 * 1000)))
        plant = updated
        facts.apply(plant: updated)
        await refresh(force: true)
    }

    /// "Run the setup again" from the menu once it was finished.
    func reopen() async throws {
        let api = try client()
        let updated = try await api.updatePlant(PlantPatch(clearSetupCompleted: true))
        plant = updated
        facts.apply(plant: updated)
        await refresh(force: true)
    }
}
