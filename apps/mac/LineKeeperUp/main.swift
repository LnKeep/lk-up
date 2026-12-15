// Entry point. `LineKeeperUp --serve` is what the background item runs (LaunchAgents/…plist): it becomes
// the bundled server and never returns. `LineKeeperUp --smoke [...]` runs the headless end-to-end check of
// LKUpKit (scripts/smoke.sh) and exits; anything else starts the app.
import AppKit
import LKUpKit

if CommandLine.arguments.contains(ServeLauncher.flag) {
    ServeLauncher.run(resourcesDirectory: Bundle.main.resourceURL)
}

// The backup background item (LaunchAgents/net.linekeeper.up.mac.backup.plist): one round of copies.
if CommandLine.arguments.contains(BackupCommand.flag) {
    exit(await BackupCommand.run())
}

if let options = SmokeOptions.parse(
    CommandLine.arguments,
    defaultBinary: Bundle.main.resourceURL.flatMap { BundledServer(resourcesDirectory: $0) }?.binary(for: .current)
) {
    let version = Bundle.main.resourceURL.flatMap { BundledServer(resourcesDirectory: $0) }?.version
    var withVersion = options
    if withVersion.expectedVersion == nil { withVersion.expectedVersion = version }
    let code = await SmokeRunner.run(withVersion) { line in
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
    exit(code)
}

LineKeeperUpApp.main()
