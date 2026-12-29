import AVFoundation
import XCTest
@testable import ClipCore

final class ClipTests: XCTestCase {
    private var dir: URL!
    private var store: ClipStore!

    override func setUp() {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        store = ClipStore(dir: dir.appendingPathComponent("clips"))
    }

    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    private func kept() -> [String] { (try? FileManager.default.contentsOfDirectory(atPath: store.dir.path)) ?? [] }

    func testARecordingIsKeptUntilItIsReadyAndNoOtherIsTouched() throws {
        let recordings = Recordings(folder: store.dir)
        func film(_ name: String) throws -> URL {
            let url = dir.appendingPathComponent(name)
            try Data(name.utf8).write(to: url)
            return url
        }
        let there = { (url: URL) in FileManager.default.fileExists(atPath: url.path) }
        let a = recordings.add(try film("a.mov")), b = recordings.add(try film("b.mov"))
        XCTAssertNil(recordings.last)
        XCTAssertTrue(recordings.finished(with: a, ready: false))
        // B fails while A is tried again, then A does too.
        XCTAssertTrue(recordings.finished(with: b, ready: false))
        XCTAssertEqual(recordings.last, b)
        XCTAssertTrue(recordings.finished(with: a, ready: false))
        XCTAssertTrue(there(a) && there(b))
        XCTAssertEqual(recordings.last, a)
        XCTAssertFalse(recordings.finished(with: a, ready: true))
        XCTAssertFalse(there(a))
        XCTAssertEqual(recordings.last, b)
        // A chosen video is a copy: it goes either way.
        let chosen = try film("chosen.mov")
        XCTAssertFalse(recordings.finished(with: chosen, ready: false))
        XCTAssertFalse(there(chosen))
        store.empty()
        XCTAssertNil(recordings.last)
        // One that couldn't be moved is kept where it is.
        let blocked = try film("blocked")
        let left = Recordings(folder: blocked)
        let c = left.add(try film("c.mov"))
        XCTAssertTrue(left.finished(with: c, ready: false))
        XCTAssertTrue(there(c))
    }

    func testLeavingTheAppIsToldFromAVideoThatCantBeRead() {
        XCTAssertTrue(ClipStore.interrupted(NSError(domain: AVFoundationErrorDomain, code: -11847)))
        XCTAssertFalse(ClipStore.interrupted(AVError(.decodeFailed)))
        XCTAssertFalse(ClipStore.interrupted(nil))
    }

    func testAVideoIsMadeSmallerWithoutWhereItWasFilmed() async throws {
        let source = dir.appendingPathComponent("source.mov")
        try await film(source, seconds: 3, place: "+37.7749-122.4194/")
        let before = try await place(source)
        XCTAssertEqual(before, "+37.7749-122.4194/")
        let clip = try await store.add(source)
        let made = store.dir.appendingPathComponent(clip.file)
        XCTAssertEqual(kept(), [clip.file])
        XCTAssertEqual(try Data(contentsOf: made).count, clip.size)
        XCTAssertEqual(clip.seconds, 3, accuracy: 0.2)
        XCTAssertEqual(clip.poster?.prefix(2), Data([0xFF, 0xD8]))
        let after = try await place(made)
        XCTAssertNil(after)
        let size = try await AVURLAsset(url: made).loadTracks(withMediaType: .video)[0].load(.naturalSize)
        XCTAssertLessThanOrEqual(max(size.width, size.height), 960)
        store.drop("../source.mov")
        store.drop("../clips/" + clip.file)
        XCTAssertTrue(FileManager.default.fileExists(atPath: source.path) && kept() == [clip.file])
        store.drop(clip.file)
        XCTAssertEqual(kept(), [])
        // A voice note's sound is kept there too, and goes the same way.
        try Data("sound".utf8).write(to: store.dir.appendingPathComponent("note.m4a"))
        store.drop("note.m4a")
        XCTAssertEqual(kept(), [])
    }

    func testForgottenRecordingsGoAndOneThatFailsLaterIsNotKept() throws {
        func made(_ name: String) throws -> URL {
            let url = dir.appendingPathComponent(name)
            try Data(name.utf8).write(to: url)
            return url
        }
        let recordings = Recordings(folder: dir.appendingPathComponent("kept"))
        let failed = recordings.add(try made("failed.mov"))
        XCTAssertTrue(recordings.finished(with: failed, ready: false))
        let preparing = recordings.add(try made("preparing.mov"))
        recordings.forget()
        XCTAssertNil(recordings.last)
        XCTAssertFalse(FileManager.default.fileExists(atPath: failed.path) || FileManager.default.fileExists(atPath: preparing.path))
        XCTAssertFalse(recordings.finished(with: preparing, ready: false))
        // The camera was open meanwhile.
        let late = recordings.add(try made("late.mov"))
        XCTAssertFalse(recordings.finished(with: late, ready: false))
        XCTAssertNil(recordings.last)
        XCTAssertFalse(FileManager.default.fileExists(atPath: late.path))
        recordings.begin()
        XCTAssertTrue(recordings.finished(with: recordings.add(try made("next.mov")), ready: false))
    }

    func testOneTooBigIsTriedSmallerThenRefusedAndNothingIsLeft() async throws {
        let source = dir.appendingPathComponent("source.mov")
        try await film(source, seconds: 3)
        let best = try await store.add(source)
        store.empty()
        let smaller = try await store.add(source, largest: best.size - 1)
        XCTAssertLessThan(smaller.size, best.size)
        XCTAssertEqual(smaller.seconds, best.seconds, "never cut short")
        store.empty()
        await refused(source, .tooBig, largest: 100)
    }

    func testOneOverTwoMinutesOrNoVideoIsRefusedInWords() async throws {
        let long = dir.appendingPathComponent("long.mov")
        try await film(long, seconds: 125, rate: 1)
        await refused(long, .tooLong)
        let text = dir.appendingPathComponent("notes.mov")
        try Data("not a video".utf8).write(to: text)
        await refused(text, .unreadable)
        XCTAssertEqual(ClipError.tooLong.message, "That video is longer than two minutes. Pick a shorter one, or trim it first.")
    }

    private func refused(_ source: URL, _ why: ClipError, largest: Int = ClipStore.largest) async {
        do {
            _ = try await store.add(source, largest: largest)
            XCTFail("it was taken")
        } catch { XCTAssertEqual(error as? ClipError, why) }
        XCTAssertEqual(kept(), [])
    }

    private func place(_ url: URL) async throws -> String? {
        for item in try await AVURLAsset(url: url).load(.metadata) where item.identifier?.rawValue.lowercased().contains("location") == true {
            return try await item.load(.stringValue)
        }
        return nil
    }

    /// A 1280x720 video whose every frame differs.
    private func film(_ to: URL, seconds: Int, rate: Int32 = 30, place: String? = nil) async throws {
        let writer = try AVAssetWriter(outputURL: to, fileType: .mov)
        if let place = place {
            let item = AVMutableMetadataItem()
            item.identifier = .quickTimeMetadataLocationISO6709
            item.dataType = kCMMetadataBaseDataType_UTF8 as String
            item.value = place as NSString
            writer.metadata = [item]
        }
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 1280, AVVideoHeightKey: 720])
        let frames = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: 1280, kCVPixelBufferHeightKey as String: 720])
        writer.add(input)
        guard writer.startWriting() else { throw writer.error! }
        writer.startSession(atSourceTime: .zero)
        for n in 0..<(seconds * Int(rate)) {
            while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 5_000_000) }
            var made: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, frames.pixelBufferPool!, &made)
            let buffer = made!
            CVPixelBufferLockBaseAddress(buffer, [])
            let row = CVPixelBufferGetBytesPerRow(buffer)
            let bytes = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
            for y in 0..<720 { memset(bytes + y * row, Int32((y / 8 * 31 + n * 7) % 256), row) }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            XCTAssertTrue(frames.append(buffer, withPresentationTime: CMTime(value: Int64(n), timescale: rate)))
        }
        input.markAsFinished()
        writer.endSession(atSourceTime: CMTime(value: Int64(seconds), timescale: 1))
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error! }
    }
}
