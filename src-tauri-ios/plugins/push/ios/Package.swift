// swift-tools-version:5.7
import PackageDescription
let package = Package(
    name: "tauri-plugin-yoke-push",
    platforms: [.iOS(.v16), .macOS(.v12)],
    products: [.library(name: "tauri-plugin-yoke-push", type: .static, targets: ["tauri-plugin-yoke-push"]), .library(name: "PushRegistrationCore", targets: ["PushRegistrationCore"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "PushRegistrationCore", path: "Core"),
        .target(name: "tauri-plugin-yoke-push", dependencies: [.byName(name: "Tauri"), "PushRegistrationCore"], path: "Sources"),
        .testTarget(name: "PushRegistrationCoreTests", dependencies: ["PushRegistrationCore"], path: "Tests")
    ]
)
