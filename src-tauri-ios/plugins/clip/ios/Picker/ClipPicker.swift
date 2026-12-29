// iOS's own camera and photo library, for one video of up to two minutes. The library picker hands
// over only what the person chooses, so it asks for no access to the rest.
#if canImport(UIKit)
import AVFoundation
import ClipCore
import UIKit
import UniformTypeIdentifiers

public enum PickError: Error {
    case cancelled
    /// The person turned the camera off for Yoke.
    case camera
}

@MainActor
public final class ClipPicker: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private var done: ((Result<URL, Error>) -> Void)?
    /// The last recording that couldn't be made ready: iOS keeps no other copy of it.
    private var recording: URL?
    private let folder: URL
    private static let recorded = "recording-"

    /// `folder` holds a recording until it is made ready; its owner empties it when the app starts.
    public init(folder: URL) {
        self.folder = folder
        super.init()
    }

    /// Asks whether to record or choose, where there is a camera, and answers once.
    public func pick(over screen: UIViewController, _ done: @escaping (Result<URL, Error>) -> Void) {
        finish(.failure(PickError.cancelled))
        self.done = done
        if let recording, !FileManager.default.fileExists(atPath: recording.path) { self.recording = nil }
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else { return open(.photoLibrary, over: screen) }
        let ask = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
        if let recording {
            ask.addAction(UIAlertAction(title: "Use last recording", style: .default) { _ in self.finish(.success(recording)) })
        }
        ask.addAction(UIAlertAction(title: "Record video", style: .default) { _ in self.open(.camera, over: screen) })
        ask.addAction(UIAlertAction(title: "Choose video", style: .default) { _ in self.open(.photoLibrary, over: screen) })
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in self.finish(.failure(PickError.cancelled)) })
        // An iPad shows it as a popover, which needs a place to point at.
        if let pop = ask.popoverPresentationController {
            pop.sourceView = screen.view
            pop.sourceRect = CGRect(x: screen.view.bounds.midX, y: screen.view.bounds.maxY - 60, width: 1, height: 1)
            pop.permittedArrowDirections = []
        }
        screen.present(ask, animated: true)
    }

    /// The video at `url` was made ready, or couldn't be. True when it is kept to try again.
    public func finished(with url: URL, ready: Bool) -> Bool {
        let recorded = url.lastPathComponent.hasPrefix(Self.recorded)
        if ready || !recorded {
            if url == recording { recording = nil }
            try? FileManager.default.removeItem(at: url)
            return false
        }
        if let recording, recording != url { try? FileManager.default.removeItem(at: recording) }
        recording = url
        return true
    }

    private func open(_ source: UIImagePickerController.SourceType, over screen: UIViewController) {
        if source == .camera, [.denied, .restricted].contains(AVCaptureDevice.authorizationStatus(for: .video)) {
            return finish(.failure(PickError.camera))
        }
        let picker = UIImagePickerController()
        picker.sourceType = source
        picker.mediaTypes = [UTType.movie.identifier]
        picker.videoMaximumDuration = ClipStore.longest
        picker.videoQuality = .typeHigh
        // `ClipStore` makes it small, once: iOS hands it over as it is.
        picker.videoExportPreset = AVAssetExportPresetPassthrough
        // Lets the person trim a longer one down.
        picker.allowsEditing = true
        picker.delegate = self
        screen.present(picker, animated: true)
        picker.presentationController?.delegate = self
    }

    private func finish(_ result: Result<URL, Error>) {
        let tell = done
        done = nil
        tell?(result)
    }

    public func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        var url = info[.mediaURL] as? URL
        if let from = url, picker.sourceType == .camera {
            let files = FileManager.default
            // A name of its own: one for another project may still be being made ready.
            let to = folder.appendingPathComponent(Self.recorded + UUID().uuidString).appendingPathExtension(from.pathExtension)
            try? files.createDirectory(at: folder, withIntermediateDirectories: true)
            if (try? files.moveItem(at: from, to: to)) != nil { url = to }
        }
        picker.dismiss(animated: true)
        finish(url.map(Result.success) ?? .failure(ClipError.unreadable))
    }

    public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true)
        finish(.failure(PickError.cancelled))
    }

    /// Swiped away.
    public func presentationControllerDidDismiss(_ controller: UIPresentationController) {
        finish(.failure(PickError.cancelled))
    }
}
#endif
