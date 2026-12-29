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
            let picker = self.picker ?? ClipPicker(recordings: Recordings(folder: self.store.dir))
            self.picker = picker
            picker.recordings.begin()
            picker.pick(over: screen) { result in
                Task { @MainActor in
                    var kept = false
                    do {
                        let source = try result.get()
                        let clip: Clip
                        do {
                            clip = try await self.ready(source)
                        } catch {
                            kept = picker.recordings.finished(with: source, ready: false)
                            throw error
                        }
                        _ = picker.recordings.finished(with: source, ready: true)
                        var answer: JsonObject = ["file": clip.file, "size": clip.size, "seconds": clip.seconds]
                        if let poster = clip.poster { answer["poster"] = "data:image/jpeg;base64," + poster.base64EncodedString() }
                        invoke.resolve(answer)
                    } catch PickError.cancelled {
                        invoke.reject("nothing was picked", code: "cancelled")
                    } catch PickError.camera {
                        invoke.reject("Yoke can't use the camera. Turn it on for Yoke in iOS Settings.", code: "camera")
                    } catch {
                        let why = (error as? ClipError ?? .unreadable).message
                        invoke.reject(kept ? why + " Your recording is kept: press Video, then Use last recording." : why, code: "failed")
                    }
                }
            }
        }
    }

    /// Asks iOS for time to finish when the person leaves the app meanwhile, and starts again once
    /// they are back when that wasn't enough.
    @MainActor
    private func ready(_ source: URL) async throws -> Clip {
        let app = UIApplication.shared
        for _ in 0..<3 {
            var task = UIBackgroundTaskIdentifier.invalid
            let end = {
                app.endBackgroundTask(task)
                task = .invalid
            }
            task = app.beginBackgroundTask(expirationHandler: end)
            defer { if task != .invalid { end() } }
            do {
                return try await store.add(source)
            } catch ClipError.interrupted {
                while app.applicationState != .active { try await Task.sleep(nanoseconds: 300_000_000) }
            }
        }
        throw ClipError.interrupted
    }

    @objc public func drop(_ invoke: Invoke) throws {
        store.drop(try invoke.parseArgs(DropArgs.self).file)
        invoke.resolve()
    }

    /// The phone left its Mac or its account: no video of theirs is kept here.
    @objc public func forget(_ invoke: Invoke) {
        Task { @MainActor in
            self.picker?.recordings.forget()
            self.store.empty()
            invoke.resolve()
        }
    }
}

@_cdecl("init_plugin_yoke_clip")
func initPlugin() -> Plugin { ClipPlugin() }
