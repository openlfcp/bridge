// swift-tools-version:6.0
// LFCP Bridge.app — the shell (A§1, A§2.3, PLAN §E-004): status item, the host's supervisor, the
// stdio JSON-lines channel to the host (docs/reference/app-ipc-v1.md), the lfcp-bridge:// handler.
// The .app bundle itself is assembled by scripts/app/build-dev-app.sh (E-005: the release one).
//
//   swift test                                     the core: IPC, supervisor, menu model, URL handoff
//   swift build -c release                         the shell executable (LFCPBridge)
//   swift build -c release -Xswiftc -DLFCP_TEST_HOOKS   with the L5 smoke's hooks (never released)
import PackageDescription

let package = Package(
  name: "lfcp-bridge-app",
  platforms: [.macOS(.v15)],
  dependencies: [
    // Updates (A§2.3, E-056): Sparkle 2, a prebuilt universal framework; pinned exactly.
    .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1")
  ],
  targets: [
    // Foundation and Security (the code checks of the write gate): everything the tests reach,
    // with a fake host.
    .target(name: "BridgeShellCore", path: "Sources/BridgeShellCore"),
    // AppKit, ServiceManagement, Sparkle: the status item, SMAppService, updates, the app delegate.
    // Sparkle.framework lives in Contents/Frameworks (scripts/app/embed-sparkle.sh).
    .executableTarget(
      name: "LFCPBridge",
      dependencies: [
        "BridgeShellCore", .product(name: "Sparkle", package: "Sparkle"),
      ],
      path: "Sources/LFCPBridge",
      linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]),
    .testTarget(
      name: "BridgeShellCoreTests", dependencies: ["BridgeShellCore"],
      path: "Tests/BridgeShellCoreTests"),
  ],
  swiftLanguageModes: [.v5]
)
