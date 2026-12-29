import AVFoundation
import Foundation

/// A voice note's sound, written as it is recorded, in a file small enough to send: 30 minutes is
/// about 11 MB. Whatever the microphone gives, it is kept as one channel at 44.1 kHz: the encoder
/// refuses many others, as a headset's or an interface's can be.
public final class NoteFile {
    /// Its name in the folder it was made in.
    public let name: String
    public let url: URL
    private let rate: Double
    private let converter: AVAudioConverter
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
            AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 48_000,
        ]
        let file = try AVAudioFile(forWriting: url, settings: settings)
        guard let converter = AVAudioConverter(from: format, to: file.processingFormat) else { throw CocoaError(.featureUnsupported) }
        // Two are mixed. Of more, the first: nothing says what the others hear.
        if format.channelCount == 2 { converter.downmix = true } else if format.channelCount > 2 { converter.channelMap = [0] }
        self.converter = converter
        self.file = file
    }

    /// False when it couldn't be written, as with a full phone.
    public func add(_ sound: AVAudioPCMBuffer) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let file = file else { return true }
        guard write(sound, to: file) else { return false }
        frames += Int64(sound.frameLength)
        return true
    }

    /// `sound` as the file keeps it; nil for what the converter still holds at the end.
    private func write(_ sound: AVAudioPCMBuffer?, to file: AVAudioFile) -> Bool {
        let length = Double(sound?.frameLength ?? 0) * file.processingFormat.sampleRate / rate
        guard let out = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(length) + 1024) else { return false }
        var left = sound
        while true {
            let status = converter.convert(to: out, error: nil) { _, state in
                state.pointee = left != nil ? .haveData : sound == nil ? .endOfStream : .noDataNow
                defer { left = nil }
                return left
            }
            if status == .error { return false }
            if out.frameLength > 0 {
                do { try file.write(from: out) } catch { return false }
            }
            // A full buffer: there may be more.
            if status != .haveData { return true }
        }
    }

    /// Finishes the file: its length in seconds, and its size. The same again however often it is asked.
    public func close() -> (seconds: Double, size: Int) {
        lock.lock()
        defer { lock.unlock() }
        // The last of it is written when nothing holds the file any more.
        autoreleasepool {
            if let file = file, frames > 0 { _ = write(nil, to: file) }
            file = nil
        }
        // Asked of the disk each time: a URL remembers the size it saw first.
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int
        return (Double(frames) / rate, size ?? 0)
    }

    public func delete() {
        _ = close()
        try? FileManager.default.removeItem(at: url)
    }
}
