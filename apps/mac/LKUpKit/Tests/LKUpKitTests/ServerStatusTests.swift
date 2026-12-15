import Foundation
import Testing
@testable import LKUpKit

@Suite struct ServerStatusTests {
    let health = try! HealthResponse.parse(Fixtures.healthJSON)

    @Test func healthyAnswersAreRunningUnlessTheInstanceDiffers() {
        #expect(ServerState.classify(job: nil, probe: .health(health), expectedInstanceId: nil, installed: true, errorLogTail: []) == .running(health))
        #expect(ServerState.classify(job: nil, probe: .health(health), expectedInstanceId: Fixtures.instanceId, installed: true, errorLogTail: []) == .running(health))
        #expect(
            ServerState.classify(job: nil, probe: .health(health), expectedInstanceId: "01OTHER", installed: true, errorLogTail: [])
                == .portBusy(.anotherInstance(instanceId: Fixtures.instanceId)))
    }

    @Test func unreachableDependsOnLaunchdAndTheLog() {
        #expect(ServerState.classify(job: nil, probe: .unreachable, expectedInstanceId: nil, installed: false, errorLogTail: []) == .notInstalled)
        #expect(ServerState.classify(job: nil, probe: .unreachable, expectedInstanceId: nil, installed: true, errorLogTail: []) == .stopped)
        #expect(ServerState.classify(job: LaunchdJobInfo(pid: 12), probe: .unreachable, expectedInstanceId: nil, installed: true, errorLogTail: []) == .starting)
        #expect(
            ServerState.classify(job: LaunchdJobInfo(lastExitCode: 1), probe: .unreachable, expectedInstanceId: nil, installed: true, errorLogTail: ["error: Failed to start server. Is port 8420 in use?", "EADDRINUSE"])
                == .portBusy(.otherProgram))
        #expect(
            ServerState.classify(job: LaunchdJobInfo(lastExitCode: 1), probe: .unreachable, expectedInstanceId: nil, installed: true, errorLogTail: ["[lkup] fatal: ConfigError"])
                == .failing(lastExitCode: 1, hint: "[lkup] fatal: ConfigError"))
        #expect(ServerState.classify(job: nil, probe: .otherService, expectedInstanceId: nil, installed: true, errorLogTail: []) == .portBusy(.otherProgram))
        // A foreign instance is never "running", even before our own data dir has an instance id.
        #expect(
            ServerState.classify(job: nil, probe: .foreignHealth(health), expectedInstanceId: nil, installed: false, errorLogTail: [])
                == .portBusy(.anotherInstance(instanceId: Fixtures.instanceId)))
        #expect(LogTail.mentionsPortInUse(["error: Failed to start server. Is port 8420 in use?"]))
    }

    @Test func logTailReadsTheEndOfAFile() throws {
        let dir = try Fixtures.tempDir()
        let log = dir.appendingPathComponent("server.err.log")
        try (1...100).map { "line \($0)" }.joined(separator: "\n").write(to: log, atomically: true, encoding: .utf8)
        #expect(LogTail.lastLines(of: log, count: 3) == ["line 98", "line 99", "line 100"])
        #expect(LogTail.lastLines(of: dir.appendingPathComponent("missing")).isEmpty)
        #expect(LogTail.mentionsPortInUse(["error: listen EADDRINUSE: address already in use"]))
        #expect(!LogTail.mentionsPortInUse(["[lkup] listening on https://0.0.0.0:8420"]))
    }
}
