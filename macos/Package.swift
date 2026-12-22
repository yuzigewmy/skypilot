// swift-tools-version: 6.0
import Foundation
import PackageDescription

let cltRootPath = "/Library/Developer/CommandLineTools"
let cltDeveloperPath = "\(cltRootPath)/Library/Developer"
let cltFrameworksPath = "\(cltDeveloperPath)/Frameworks"
let cltUsrLibPath = "\(cltDeveloperPath)/usr/lib"

let resolvedDeveloperDir: String = {
    if let envDir = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !envDir.isEmpty {
        return envDir
    }
    if let linkedDir = try? FileManager.default.destinationOfSymbolicLink(
        atPath: "/var/db/xcode_select_link"
    ), !linkedDir.isEmpty {
        return linkedDir
    }
    let defaultXcodeDir = "/Applications/Xcode.app/Contents/Developer"
    if FileManager.default.fileExists(atPath: defaultXcodeDir) {
        return defaultXcodeDir
    }
    return cltRootPath
}()

let normalizedDeveloperDir = resolvedDeveloperDir.hasSuffix("/")
    ? String(resolvedDeveloperDir.dropLast())
    : resolvedDeveloperDir

let useCLTTestingFramework = normalizedDeveloperDir == cltRootPath
    && FileManager.default.fileExists(atPath: "\(cltFrameworksPath)/Testing.framework")

let testSwiftSettings: [SwiftSetting] = useCLTTestingFramework
    ? [.unsafeFlags(["-F", cltFrameworksPath])]
    : []

let testBundleRpathLinkerSettings: [LinkerSetting] = useCLTTestingFramework
    ? [
        .unsafeFlags([
            "-F", cltFrameworksPath,
            "-Xlinker", "-rpath", "-Xlinker", cltFrameworksPath,
            "-Xlinker", "-rpath", "-Xlinker", cltUsrLibPath
        ])
    ]
    : []

let package = Package(
    name: "SkyPilot",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(name: "SkyPilotProtocol", targets: ["SkyPilotProtocol"]),
        .library(name: "SkyPilotCapture", targets: ["SkyPilotCapture"]),
        .library(name: "SkyPilotControl", targets: ["SkyPilotControl"]),
        .library(name: "SkyPilotOverlay", targets: ["SkyPilotOverlay"]),
        .executable(name: "SkyPilotHelper", targets: ["SkyPilotHelper"]),
        .executable(name: "SkyPilotApp", targets: ["SkyPilotApp"])
    ],
    targets: [
        .target(
            name: "SkyPilotProtocol"
        ),
        .target(
            name: "SkyPilotCapture",
            dependencies: ["SkyPilotProtocol"]
        ),
        .target(
            name: "SkyPilotControl",
            dependencies: ["SkyPilotProtocol"]
        ),
        .target(
            name: "SkyPilotOverlay",
            dependencies: ["SkyPilotProtocol"]
        ),
        .target(name: "SkyPilotShortcut"),
        .executableTarget(
            name: "SkyPilotHelper",
            dependencies: ["SkyPilotShortcut"]
        ),
        .executableTarget(
            name: "SkyPilotApp",
            dependencies: [
                "SkyPilotShortcut",
                "SkyPilotProtocol",
                "SkyPilotCapture",
                "SkyPilotControl",
                "SkyPilotOverlay"
            ]
        ),
        .testTarget(
            name: "SkyPilotProtocolTests",
            dependencies: ["SkyPilotProtocol"],
            swiftSettings: testSwiftSettings,
            linkerSettings: testBundleRpathLinkerSettings
        ),
        .testTarget(
            name: "SkyPilotCaptureTests",
            dependencies: ["SkyPilotCapture", "SkyPilotProtocol"],
            swiftSettings: testSwiftSettings,
            linkerSettings: testBundleRpathLinkerSettings
        ),
        .testTarget(
            name: "SkyPilotControlTests",
            dependencies: ["SkyPilotControl", "SkyPilotProtocol"],
            swiftSettings: testSwiftSettings,
            linkerSettings: testBundleRpathLinkerSettings
        ),
        .testTarget(
            name: "SkyPilotOverlayTests",
            dependencies: ["SkyPilotOverlay", "SkyPilotProtocol"],
            swiftSettings: testSwiftSettings,
            linkerSettings: testBundleRpathLinkerSettings
        ),
        .testTarget(
            name: "SkyPilotAppTests",
            dependencies: [
                "SkyPilotApp",
                "SkyPilotShortcut",
                "SkyPilotProtocol",
                "SkyPilotCapture",
                "SkyPilotControl",
                "SkyPilotOverlay"
            ],
            swiftSettings: testSwiftSettings,
            linkerSettings: testBundleRpathLinkerSettings
        )
    ]
)
