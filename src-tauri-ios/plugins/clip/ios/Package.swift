// swift-tools-version:5.7
import PackageDescription
let package = Package(
    name: "tauri-plugin-yoke-clip",
    platforms: [.iOS(.v16), .macOS(.v12)],
    products: [.library(name: "tauri-plugin-yoke-clip", type: .static, targets: ["tauri-plugin-yoke-clip"]), .library(name: "ClipCore", targets: ["ClipCore"]), .library(name: "ClipPicker", targets: ["ClipPicker"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "ClipCore", path: "Core"),
        .target(name: "ClipPicker", dependencies: ["ClipCore"], path: "Picker"),
        .target(name: "tauri-plugin-yoke-clip", dependencies: [.byName(name: "Tauri"), "ClipCore", "ClipPicker"], path: "Sources"),
        .testTarget(name: "ClipCoreTests", dependencies: ["ClipCore"], path: "Tests")
    ]
)
