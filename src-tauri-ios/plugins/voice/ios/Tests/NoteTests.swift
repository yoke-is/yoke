import AVFoundation
import XCTest
@testable import VoiceCore

final class NoteTests: XCTestCase {
    private var dir: URL!
    override func setUp() { dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString) }
    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    /// `seconds` of a tone, in pieces as the microphone hands them over.
    private func record(_ seconds: Int, rate: Double) throws -> NoteFile {
        let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
        let note = try NoteFile(in: dir, format: format)
        for piece in 0..<(seconds * 10) {
            let sound = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate / 10))!
            sound.frameLength = sound.frameCapacity
            for i in 0..<Int(sound.frameLength) {
                sound.floatChannelData![0][i] = sin(Float(piece * Int(sound.frameLength) + i) * 440 * 2 * .pi / Float(rate)) / 2
            }
            XCTAssertTrue(note.add(sound))
        }
        return note
    }

    func testANoteIsAShortFileThatPlays() throws {
        for rate in [48_000.0, 44_100, 24_000, 16_000] {
            let note = try record(5, rate: rate)
            let made = note.close()
            XCTAssertEqual(made.seconds, 5, accuracy: 0.01)
            // A header of some 60 KB, then 6 KB a second: 30 minutes is far under the 20 MB the Mac takes.
            XCTAssertGreaterThan(made.size, 5_000)
            XCTAssertLessThan(made.size, 110_000)
            let played = try AVAudioFile(forReading: note.url)
            XCTAssertEqual(Double(played.length) / played.processingFormat.sampleRate, 5, accuracy: 0.2)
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
