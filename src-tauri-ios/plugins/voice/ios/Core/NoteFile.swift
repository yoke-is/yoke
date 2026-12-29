import AVFoundation
import Foundation

/// A voice note's sound, written as it is recorded, in a file small enough to send: 30 minutes is
/// about 11 MB.
public final class NoteFile {
    /// Its name in the folder it was made in.
    public let name: String
    public let url: URL
    private let rate: Double
    // The microphone's own thread writes; the main one closes.
    private let lock = NSLock()
    private var file: AVAudioFile?
    private var frames: Int64 = 0

    /// `format`: the microphone's.
    public init(in dir: URL, format: AVAudioFormat) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        name = UUID().uuidString.lowercased() + ".m4a"
        url = dir.appendingPathComponent(name)
        rate = format.sampleRate
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: format.sampleRate,
            AVNumberOfChannelsKey: format.channelCount,
            // A headset's or a car's microphone is slower than the phone's, and takes less.
            AVEncoderBitRateKey: format.sampleRate < 32_000 ? 24_000 : 48_000,
        ]
        file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
    }

    /// False when it couldn't be written, as with a full phone.
    public func add(_ sound: AVAudioPCMBuffer) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let file = file else { return true }
        do { try file.write(from: sound) } catch { return false }
        frames += Int64(sound.frameLength)
        return true
    }

    /// Finishes the file: its length in seconds, and its size. The same again however often it is asked.
    public func close() -> (seconds: Double, size: Int) {
        lock.lock()
        defer { lock.unlock() }
        // The last of it is written when nothing holds the file any more.
        autoreleasepool { file = nil }
        // Asked of the disk each time: a URL remembers the size it saw first.
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int
        return (Double(frames) / rate, size ?? 0)
    }

    public func delete() {
        _ = close()
        try? FileManager.default.removeItem(at: url)
    }
}
