// A video for the chat. The page gets its name, size, length and first picture; the app's own Rust
// code reads the file (`clips` in src-tauri-ios/src/lib.rs names the same folder).
import ClipCore
import ClipPicker
import Tauri
import UIKit

class DropArgs: Decodable {
    let file: String
}

class ClipPlugin: Plugin {
    private let store: ClipStore
    private var picker: ClipPicker?

    override init() {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        store = ClipStore(dir: caches.appendingPathComponent(Bundle.main.bundleIdentifier!).appendingPathComponent("clips"))
        super.init()
        store.empty()
    }

    @objc public func pick(_ invoke: Invoke) {
        Task { @MainActor in
            guard let screen = self.manager.viewController else { return invoke.reject("There is no screen to show it on.", code: "failed") }
            let picker = self.picker ?? ClipPicker()
            self.picker = picker
            picker.pick(over: screen) { result in
                Task { @MainActor in
                    do {
                        let source = try result.get()
                        defer { try? FileManager.default.removeItem(at: source) }
                        let clip = try await self.store.add(source)
                        var answer: JsonObject = ["file": clip.file, "size": clip.size, "seconds": clip.seconds]
                        if let poster = clip.poster { answer["poster"] = "data:image/jpeg;base64," + poster.base64EncodedString() }
                        invoke.resolve(answer)
                    } catch PickError.cancelled {
                        invoke.reject("nothing was picked", code: "cancelled")
                    } catch PickError.camera {
                        invoke.reject("Yoke can't use the camera. Turn it on for Yoke in iOS Settings.", code: "camera")
                    } catch {
                        invoke.reject((error as? ClipError)?.message ?? ClipError.unreadable.message, code: "failed")
                    }
                }
            }
        }
    }

    @objc public func drop(_ invoke: Invoke) throws {
        store.drop(try invoke.parseArgs(DropArgs.self).file)
        invoke.resolve()
    }
}

@_cdecl("init_plugin_yoke_clip")
func initPlugin() -> Plugin { ClipPlugin() }
