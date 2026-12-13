// swift-tools-version:5.5

import PackageDescription

let package = Package(
    name: "tauri-plugin-yoke-web-auth",
    platforms: [
        .iOS(.v15),
    ],
    products: [
        .library(
            name: "tauri-plugin-yoke-web-auth",
            type: .static,
            targets: ["tauri-plugin-yoke-web-auth"]),
    ],
    dependencies: [
        .package(name: "Tauri", path: "../.tauri/tauri-api")
    ],
    targets: [
        .target(
            name: "tauri-plugin-yoke-web-auth",
            dependencies: [
                .byName(name: "Tauri")
            ],
            path: "Sources")
    ]
)
