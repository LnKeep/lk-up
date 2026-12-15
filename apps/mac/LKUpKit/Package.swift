// swift-tools-version: 6.0
// LKUpKit: the UI-free model of the LineKeeper Up macOS app (plan 5.3). The SwiftUI shell in
// ../LineKeeperUp depends on it; `swift test` runs the Swift Testing suite without Xcode's app build.
import PackageDescription

let package = Package(
    name: "LKUpKit",
    platforms: [.macOS(.v14)],
    products: [.library(name: "LKUpKit", targets: ["LKUpKit"])],
    targets: [
        .target(name: "LKUpKit", swiftSettings: [.swiftLanguageMode(.v6)]),
        .testTarget(
            name: "LKUpKitTests",
            dependencies: ["LKUpKit"],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
