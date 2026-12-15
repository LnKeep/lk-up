// swift-tools-version: 6.0
// LKUpPushKit: the Foundation-only Swift of the iPhone's notification work that needs neither UIKit,
// Capacitor nor NetworkExtension (contracts §180.1 (b)). The `App` target (and, from part 5a, the
// `LKUpPush` extension) compile these files by file reference: no package in the Xcode project, nothing
// new for Xcode Cloud to resolve. `swift test` runs the Swift Testing suite on this Mac, no simulator.
// Swift 5 language mode, as the `App` target.
import PackageDescription

let package = Package(
    name: "LKUpPushKit",
    platforms: [.macOS(.v14), .iOS(.v15)],
    products: [.library(name: "LKUpPushKit", targets: ["LKUpPushKit"])],
    targets: [
        .target(name: "LKUpPushKit", swiftSettings: [.swiftLanguageMode(.v5)]),
        .testTarget(
            name: "LKUpPushKitTests",
            dependencies: ["LKUpPushKit"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
