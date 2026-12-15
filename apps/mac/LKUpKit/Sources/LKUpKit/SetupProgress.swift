import Foundation

/// The steps of the first-run setup assistant (plan 5.3, 5.5), in the order the window shows them.
/// Every step's state is derived from what the server and this Mac report, never from a flag the
/// app remembers, so a half-done setup is picked up where it stopped after a restart or on
/// another admin Mac.
public enum SetupStep: Int, CaseIterable, Sendable, Identifiable {
    /// Install the server binary, register the LaunchAgent, start, pair as the admin station.
    case server
    /// `security add-trusted-cert`: Safari and Chrome on this Mac trust the CA.
    case certificate
    /// The administrator's name, email and password (the web sign-in).
    case admin
    /// The organization and the site are named.
    case plant
    /// A manager and a technician exist.
    case people
    /// The technician's phone is paired (a live phone node bound to a technician).
    case phones
    /// The first work order, assigned to the technician, was finished on the phone.
    case firstTask
    /// A snapshot exists and the setup is marked complete.
    case backup

    public var id: Int { rawValue }

    public var next: SetupStep? { SetupStep(rawValue: rawValue + 1) }
    public var previous: SetupStep? { SetupStep(rawValue: rawValue - 1) }
}

/// What the server and this Mac report, gathered by the app on every refresh.
public struct SetupFacts: Equatable, Sendable {
    public var serverRunning = false
    /// `security verify-cert` of the CA; nil while not checked yet.
    public var trustedInBrowsers: Bool?
    public var adminHasPassword = false
    public var adminEmail: String?
    public var orgName: String?
    public var siteName: String?
    public var hasManager = false
    public var hasTechnician = false
    /// A technician has a live phone node.
    public var technicianPhoneConnected = false
    /// The first task's status, nil while it does not exist.
    public var firstTaskStatus: WorkOrderStatus?
    public var hasSnapshot = false
    /// `org.setup_completed_at`: either wizard finished.
    public var setupCompletedAt: Int64?

    public init() {}

    /// The names the server seeds on its first run; the plant step is done once they changed.
    public static let seedOrgName = "LineKeeper Up"
    public static let seedSiteName = "Main site"
}

public enum SetupStepState: Equatable, Sendable {
    case done
    case todo
}

/// The evaluated checklist: which steps are done, how many, where to resume.
public struct SetupProgress: Equatable, Sendable {
    public var states: [SetupStep: SetupStepState]

    public static func evaluate(_ f: SetupFacts) -> SetupProgress {
        func done(_ flag: Bool) -> SetupStepState { flag ? .done : .todo }
        let email = f.adminEmail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let org = f.orgName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return SetupProgress(states: [
            .server: done(f.serverRunning),
            .certificate: done(f.trustedInBrowsers == true),
            .admin: done(f.adminHasPassword && !email.isEmpty),
            .plant: done(!org.isEmpty && org != SetupFacts.seedOrgName),
            .people: done(f.hasManager && f.hasTechnician),
            .phones: done(f.technicianPhoneConnected),
            .firstTask: done(f.firstTaskStatus?.isFinished == true),
            .backup: done(f.hasSnapshot && f.setupCompletedAt != nil),
        ])
    }

    public subscript(step: SetupStep) -> SetupStepState { states[step] ?? .todo }

    public var doneCount: Int { SetupStep.allCases.filter { self[$0] == .done }.count }
    public var total: Int { SetupStep.allCases.count }

    /// The first step that is not done, in window order; nil when everything is.
    public var firstIncomplete: SetupStep? { SetupStep.allCases.first { self[$0] != .done } }

    /// Every step done.
    public var isComplete: Bool { firstIncomplete == nil }
}

extension SetupFacts {
    /// Derives the people-related facts from `GET /api/admin/people` and this app's own person.
    public mutating func apply(people: [AdminPerson], adminPersonId: String?) {
        let admin = people.first { $0.personId == adminPersonId }
        adminHasPassword = admin?.hasPassword ?? false
        adminEmail = admin?.email
        hasManager = people.contains { $0.role == .manager }
        hasTechnician = people.contains { $0.role == .technician }
        technicianPhoneConnected = people.contains { $0.role == .technician && $0.hasPhone }
    }

    public mutating func apply(plant: PlantInfo) {
        orgName = plant.org.name
        siteName = plant.mainSite?.name
        setupCompletedAt = plant.org.setupCompletedAt
    }
}
