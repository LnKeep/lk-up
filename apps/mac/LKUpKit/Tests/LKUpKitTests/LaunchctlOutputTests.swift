import Foundation
import Testing
@testable import LKUpKit

@Suite struct LaunchctlOutputTests {
    static let running = """
        gui/501/net.linekeeper.up.server = {
        	active count = 1
        	path = /Users/o/Library/LaunchAgents/net.linekeeper.up.server.plist
        	type = LaunchAgent
        	state = running

        	program = /Users/o/Library/Application Support/lkup/bin/lkup-server
        	arguments = {
        		/Users/o/Library/Application Support/lkup/bin/lkup-server
        	}

        	pid = 4242
        	runs = 3
        	last exit code = 1
        }
        """

    @Test func parsesARunningJob() throws {
        let info = try #require(LaunchdJobInfo.parse(Self.running))
        #expect(info.state == "running")
        #expect(info.pid == 4242)
        #expect(info.runs == 3)
        #expect(info.lastExitCode == 1)
        #expect(info.isRunning)
    }

    @Test func parsesAnExitedJobAndAMissingOne() throws {
        let exited = try #require(LaunchdJobInfo.parse("gui/501/x = {\n\tstate = not running\n\truns = 5\n\tlast exit code = (never exited)\n}"))
        #expect(exited.pid == nil)
        #expect(exited.isRunning == false)
        #expect(exited.lastExitCode == nil)
        #expect(exited.runs == 5)
        #expect(LaunchdJobInfo.parse("Could not find service \"net.linekeeper.up.server\" in domain for user gui: 501") == nil)
        #expect(LaunchdJobInfo.parse("") == nil)
    }
}
