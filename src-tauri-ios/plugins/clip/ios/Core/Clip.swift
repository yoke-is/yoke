// A video made small enough to send: H.264, no larger than the Mac takes, and without where it was
// filmed. AVFoundation only, so it can be tested without the app.
import AVFoundation
import Foundation
import ImageIO

public enum ClipError: Error, Equatable {
    case tooLong, tooBig, unreadable
    /// iOS stopped the work, as it does when the app leaves the screen: the video is fine.
    case interrupted

    public var message: String {
        switch self {
        case .tooLong: return "That video is longer than two minutes. Pick a shorter one, or trim it first."
        case .tooBig: return "That video couldn't be made small enough to send. Pick a shorter one."
        case .unreadable: return "That video couldn't be read. Try another."
        case .interrupted: return "Yoke was interrupted while getting the video ready. Try again and keep Yoke open."
        }
    }
}

public struct Clip {
    /// Its name in the store.
    public let file: String
    public let size: Int
    public let seconds: Double
    /// Its first picture, a small JPEG.
    public let poster: Data?
}

/// The videos added and not yet sent or removed.
public struct ClipStore {
    public static let longest: Double = 120
    /// The camera and the trimmer stop a moment past the length asked for.
    static let slack: Double = 1
    /// `MAX` in the phone's `files.rs`.
    public static let largest = 20 << 20
    /// Best first. Each gives a smaller file than the one before it.
    static let presets = [
        AVAssetExportPreset960x540, AVAssetExportPreset640x480,
        AVAssetExportPresetMediumQuality, AVAssetExportPresetLowQuality,
    ]

    public let dir: URL
    public init(dir: URL) { self.dir = dir }

    /// Nothing outlives the app: a video that wasn't sent is added again.
    public func empty() { try? FileManager.default.removeItem(at: dir) }

    /// `file` as `add` named it, or a voice note's (`NoteFile`); anything else is left alone.
    public func drop(_ file: String) {
        guard file == (file as NSString).lastPathComponent, file.hasSuffix(".mp4") || file.hasSuffix(".m4a") else { return }
        try? FileManager.default.removeItem(at: dir.appendingPathComponent(file))
    }

    public func add(_ source: URL, largest: Int = ClipStore.largest) async throws -> Clip {
        let asset = AVURLAsset(url: source)
        guard let seconds = try? await asset.load(.duration).seconds, seconds > 0,
              let tracks = try? await asset.loadTracks(withMediaType: .video), !tracks.isEmpty
        else { throw ClipError.unreadable }
        guard seconds <= Self.longest + Self.slack else { throw ClipError.tooLong }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = UUID().uuidString.lowercased() + ".mp4"
        let to = dir.appendingPathComponent(file)
        var read = false
        for preset in Self.presets {
            guard let export = AVAssetExportSession(asset: asset, presetName: preset) else { continue }
            export.outputURL = to
            export.outputFileType = .mp4
            export.shouldOptimizeForNetworkUse = true
            export.metadataItemFilter = .forSharing()
            // Far over by iOS's own estimate: not worth the wait.
            if preset != Self.presets.last, let guess = try? await export.estimatedOutputFileLengthInBytes, guess > Int64(largest) * 3 / 2 { continue }
            await export.export()
            guard export.status == .completed else {
                try? FileManager.default.removeItem(at: to)
                if Self.interrupted(export.error) { throw ClipError.interrupted }
                continue
            }
            read = true
            let size = (try? to.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            if size > 0, size <= largest {
                return Clip(file: file, size: size, seconds: seconds, poster: Self.poster(asset))
            }
            try? FileManager.default.removeItem(at: to)
        }
        throw read ? ClipError.tooBig : ClipError.unreadable
    }

    static func interrupted(_ error: Error?) -> Bool {
        // AVError.operationInterrupted, which only iOS names.
        (error as? AVError)?.errorCode == -11847
    }

    private static func poster(_ asset: AVAsset) -> Data? {
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 320, height: 320)
        guard let image = try? generator.copyCGImage(at: .zero, actualTime: nil) else { return nil }
        let data = NSMutableData()
        guard let to = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(to, image, [kCGImageDestinationLossyCompressionQuality: 0.6] as CFDictionary)
        return CGImageDestinationFinalize(to) ? data as Data : nil
    }
}
