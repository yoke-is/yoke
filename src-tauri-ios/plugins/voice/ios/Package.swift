// swift-tools-version:5.7
import PackageDescription
let package = Package(
    name: "tauri-plugin-yoke-voice",
    platforms: [.iOS(.v16), .macOS(.v12)],
    products: [.library(name: "tauri-plugin-yoke-voice", type: .static, targets: ["tauri-plugin-yoke-voice"]), .library(name: "VoiceCore", targets: ["VoiceCore"]), .library(name: "VoiceNote", targets: ["VoiceNote"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "VoiceCore", path: "Core"),
        .target(name: "VoiceNote", dependencies: ["VoiceCore"], path: "Recorder"),
        .target(name: "tauri-plugin-yoke-voice", dependencies: [.byName(name: "Tauri"), "VoiceCore", "VoiceNote"], path: "Sources"),
        .testTarget(name: "VoiceCoreTests", dependencies: ["VoiceCore"], path: "Tests")
    ]
)
