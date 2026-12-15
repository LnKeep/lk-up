import Foundation
import Testing
@testable import LKUpKit

@Suite struct SetupProgressTests {
    private func person(_ id: String, _ role: Role?, email: String? = nil, password: Bool = false, phone: Bool = false, revoked: Bool = false) -> AdminPerson {
        AdminPerson(
            personId: id,
            name: id,
            email: email,
            role: role,
            siteIds: ["01S"],
            createdAt: 1,
            hasPassword: password,
            nodes: phone ? [AdminNode(nodeId: "N\(id)", kind: "phone", label: "iPhone", createdAt: 2, lastSeenAt: 3, revokedAt: revoked ? 4 : nil)] : []
        )
    }

    @Test func freshServerHasOnlyTheServerStepDone() {
        var facts = SetupFacts()
        facts.serverRunning = true
        facts.apply(people: [person("A", .admin)], adminPersonId: "A")
        facts.apply(plant: PlantInfo(org: PlantOrg(id: "O", name: SetupFacts.seedOrgName), sites: [PlantSite(id: "S", name: SetupFacts.seedSiteName, timezone: "UTC", locale: "en-US", currency: "USD")]))
        let progress = SetupProgress.evaluate(facts)
        #expect(progress[.server] == .done)
        #expect(progress.doneCount == 1)
        #expect(progress.total == 8)
        #expect(progress.firstIncomplete == .certificate)
        #expect(!progress.isComplete)
    }

    @Test func everyStepDoneWhenTheFactsSaySo() {
        var facts = SetupFacts()
        facts.serverRunning = true
        facts.trustedInBrowsers = true
        facts.apply(
            people: [
                person("A", .admin, email: "ann@plant.example", password: true),
                person("M", .manager, email: "max@plant.example"),
                person("T", .technician, phone: true),
            ],
            adminPersonId: "A"
        )
        facts.apply(plant: PlantInfo(org: PlantOrg(id: "O", name: "Acme Plastics", setupCompletedAt: 5), sites: []))
        facts.firstTaskStatus = .done
        facts.hasSnapshot = true
        let progress = SetupProgress.evaluate(facts)
        #expect(progress.isComplete)
        #expect(progress.doneCount == 8)
        #expect(progress.firstIncomplete == nil)
    }

    @Test func partialFactsLeaveTheRightStepsOpen() {
        var facts = SetupFacts()
        facts.serverRunning = true
        facts.trustedInBrowsers = false
        // A password without an email is not a usable web login.
        facts.apply(people: [person("A", .admin, password: true), person("T", .technician, phone: true, revoked: true)], adminPersonId: "A")
        facts.apply(plant: PlantInfo(org: PlantOrg(id: "O", name: "  "), sites: []))
        facts.firstTaskStatus = .inProgress
        facts.hasSnapshot = true
        let progress = SetupProgress.evaluate(facts)
        #expect(progress[.certificate] == .todo)
        #expect(progress[.admin] == .todo)
        #expect(progress[.plant] == .todo)
        #expect(progress[.people] == .todo)
        #expect(progress[.phones] == .todo, "a revoked phone does not count")
        #expect(progress[.firstTask] == .todo)
        #expect(progress[.backup] == .todo, "a snapshot alone is not the finished setup")
        #expect(progress.firstIncomplete == .certificate)
    }

    @Test func stepsHaveAStableOrderAndNeighbours() {
        #expect(SetupStep.allCases.map(\.rawValue) == Array(0..<8))
        #expect(SetupStep.server.previous == nil)
        #expect(SetupStep.server.next == .certificate)
        #expect(SetupStep.backup.next == nil)
    }
}
