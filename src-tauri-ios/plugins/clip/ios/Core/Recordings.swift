// The camera's recordings until each is made ready: iOS keeps no other copy of them.
import Foundation

public final class Recordings {
    /// Emptied by its owner when the app starts.
    private let folder: URL
    private var held: Set<URL> = []
    private var failed: [URL] = []
    /// Everything was forgotten since the last pick began: what that pick records isn't kept.
    private var forgotten = false

    public init(folder: URL) { self.folder = folder }

    /// The person starts recording or choosing one.
    public func begin() { forgotten = false }

    /// None is kept any more, not even one being made ready or recorded right now.
    public func forget() {
        held.forEach { try? FileManager.default.removeItem(at: $0) }
        held = []
        failed = []
        forgotten = true
    }

    /// Takes over a recording just made, and answers where it is now.
    public func add(_ made: URL) -> URL {
        let files = FileManager.default
        let to = folder.appendingPathComponent("recording-" + UUID().uuidString).appendingPathExtension(made.pathExtension)
        try? files.createDirectory(at: folder, withIntermediateDirectories: true)
        let at = (try? files.moveItem(at: made, to: to)) != nil ? to : made
        if !forgotten { held.insert(at) }
        return at
    }

    /// The latest one that couldn't be made ready, to try again.
    public var last: URL? { failed.last { FileManager.default.fileExists(atPath: $0.path) } }

    /// The video at `url`, recorded or chosen, was made ready or couldn't be. Its file goes, unless
    /// it is a recording to try again: then this answers true. No other file is touched.
    public func finished(with url: URL, ready: Bool) -> Bool {
        failed.removeAll { $0 == url }
        if !ready, held.contains(url), FileManager.default.fileExists(atPath: url.path) {
            failed.append(url)
            return true
        }
        held.remove(url)
        try? FileManager.default.removeItem(at: url)
        return false
    }
}
