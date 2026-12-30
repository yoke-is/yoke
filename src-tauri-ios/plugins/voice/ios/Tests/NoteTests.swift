import AVFoundation
import XCTest
@testable import VoiceCore

final class NoteTests: XCTestCase {
    private var dir: URL!
    override func setUp() { dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString) }
    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    /// `seconds` of a tone, in pieces as the microphone hands them over.
    private func record(_ seconds: Int, rate: Double, channels: UInt32 = 1) throws -> NoteFile {
        let layout = AVAudioChannelLayout(layoutTag: channels == 1 ? kAudioChannelLayoutTag_Mono : channels == 2 ? kAudioChannelLayoutTag_Stereo : kAudioChannelLayoutTag_DiscreteInOrder | channels)!
        let format = AVAudioFormat(standardFormatWithSampleRate: rate, channelLayout: layout)
        let note = try NoteFile(in: dir, format: format)
        for piece in 0..<(seconds * 10) {
            let sound = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate / 10))!
            sound.frameLength = sound.frameCapacity
            for i in 0..<Int(sound.frameLength) {
                for c in 0..<Int(channels) { sound.floatChannelData![c][i] = sin(Float(piece * Int(sound.frameLength) + i) * 440 * 2 * .pi / Float(rate)) / 2 }
            }
            XCTAssertTrue(note.add(sound))
        }
        return note
    }

    func testANoteIsAShortFileThatPlaysWhateverTheMicrophone() throws {
        for (rate, channels) in [(48_000.0, 1), (48_000, 2), (48_000, 4), (44_100, 2), (96_000, 1), (24_000, 2), (16_000, 1), (8_000, 1)] as [(Double, UInt32)] {
            let note = try record(5, rate: rate, channels: channels)
            let made = note.close()
            XCTAssertEqual(made.seconds, 5, accuracy: 0.01)
            // A header of some 60 KB, then 6 KB a second: 30 minutes is far under the 20 MB the Mac takes.
            XCTAssertGreaterThan(made.size, 5_000)
            XCTAssertLessThan(made.size, 110_000)
            let played = try AVAudioFile(forReading: note.url)
            XCTAssertEqual(Double(played.length) / played.processingFormat.sampleRate, 5, accuracy: 0.05, "\(rate) \(channels)")
            let heard = AVAudioPCMBuffer(pcmFormat: played.processingFormat, frameCapacity: AVAudioFrameCount(played.length))!
            try played.read(into: heard)
            let sound = UnsafeBufferPointer(start: heard.floatChannelData![0], count: Int(heard.frameLength))
            XCTAssertEqual(sound.map(abs).max()!, 0.5, accuracy: 0.1, "\(rate) \(channels)")
            // 440 Hz still: it plays no faster and no slower.
            let crossings = zip(sound, sound.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
            XCTAssertEqual(Double(crossings), 2_200, accuracy: 25, "\(rate) \(channels)")
            XCTAssertTrue(note.name.hasSuffix(".m4a"))
        }
    }

    func testClosedItTakesNoMoreAndDeletedItIsGone() throws {
        let note = try record(1, rate: 48_000)
        let made = note.close()
        let more = AVAudioPCMBuffer(pcmFormat: AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!, frameCapacity: 480)!
        more.frameLength = 480
        XCTAssertTrue(note.add(more))
        XCTAssertEqual(note.close().seconds, made.seconds)
        XCTAssertEqual(note.close().size, made.size)
        note.delete()
        XCTAssertFalse(FileManager.default.fileExists(atPath: note.url.path))
    }

    func testWordsGoOnAfterIOSGivesUpOnAReading() {
        var words = NoteWords()
        words.reading.take("The gate sticks", ends: true, from: 0.5, to: 2)
        words.next()
        XCTAssertEqual(words.text, "The gate sticks")
        words.next()
        words.reading.take("The gate needs oil", ends: false, from: 0.2, to: 1.5)
        XCTAssertEqual(words.text, "The gate sticks The gate needs oil")
    }
}
