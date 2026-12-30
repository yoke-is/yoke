import AVFoundation
import Speech
import UIKit
import VoiceCore

/// A voice note that is done.
public struct KeptNote {
    /// Its name in the recorder's folder.
    public let file: String
    public let size: Int
    public let seconds: Double
    /// What the phone heard; empty when it couldn't make words of it.
    public let text: String
    /// The mic was taken away before the note was asked for.
    public let interrupted: Bool
    /// The phone had no room for the rest of it.
    public let full: Bool
}

/// Records one voice note at a time: its sound to a file, and its words, made on the phone itself.
/// Main queue only, but for the microphone's own callback.
public final class NoteRecorder {
    private final class Note {
        let engine: AVAudioEngine
        let file: NoteFile
        let heard: (String) -> Void
        let ended: () -> Void
        /// Nil when the phone can't make words, or the person doesn't let it: the sound is kept all the same.
        let recognizer: SFSpeechRecognizer?
        let ear = Ear()
        var task: SFSpeechRecognitionTask?
        var words = NoteWords()
        var finish: ((KeptNote?) -> Void)?
        /// The mic is closed.
        var over = false
        var interrupted = false
        var full = false
        init(engine: AVAudioEngine, file: NoteFile, recognizer: SFSpeechRecognizer?, heard: @escaping (String) -> Void, ended: @escaping () -> Void) {
            self.engine = engine
            self.file = file
            self.recognizer = recognizer
            self.heard = heard
            self.ended = ended
        }
    }

    /// Where a note's sound goes to become words. It changes while the microphone's thread writes to it.
    private final class Ear {
        private let lock = NSLock()
        private var request: SFSpeechAudioBufferRecognitionRequest?
        var now: SFSpeechAudioBufferRecognitionRequest? {
            get { lock.lock(); defer { lock.unlock() }; return request }
            set { lock.lock(); defer { lock.unlock() }; request = newValue }
        }
    }

    private struct NoMicrophone: LocalizedError {
        var errorDescription: String? { "no microphone" }
    }

    private let dir: URL
    private var note: Note?
    /// The mic closed: the sound can go back to whatever was playing.
    public var closed: () -> Void = {}

    public init(dir: URL) { self.dir = dir }

    /// The mic is open.
    public var isOpen: Bool { note.map { !$0.over } ?? false }

    /// `words`: the person lets iOS turn speech into words. `ended`: the note stopped by itself, and
    /// waits for `keep`.
    public func start(words: Bool, heard: @escaping (String) -> Void, ended: @escaping () -> Void) throws {
        discard()
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.duckOthers, .defaultToSpeaker, .allowBluetooth])
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        let engine = AVAudioEngine()
        let format = engine.inputNode.outputFormat(forBus: 0)
        // installTap stops the app on a format like this, as with no microphone at all.
        guard format.sampleRate > 0, format.channelCount > 0 else { throw NoMicrophone() }
        let recognizer = words ? SFSpeechRecognizer().flatMap { $0.supportsOnDeviceRecognition ? $0 : nil } : nil
        let n = Note(engine: engine, file: try NoteFile(in: dir, format: format), recognizer: recognizer, heard: heard, ended: ended)
        note = n
        hear(n)
        let (file, ear) = (n.file, n.ear)
        engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self, weak n] sound, _ in
            ear.now?.append(sound)
            if file.add(sound) { return }
            DispatchQueue.main.async {
                guard let self = self, let n = n, self.note === n, !n.over else { return }
                n.full = true
                self.cutShort()
            }
        }
        engine.prepare()
        do { try engine.start() } catch {
            discard()
            throw error
        }
        // The phone would lock itself in the middle of a long note, which ends it.
        UIApplication.shared.isIdleTimerDisabled = true
    }

    /// Closes the mic and answers with the note; nil when there is none, or nothing in it.
    public func keep(_ done: @escaping (KeptNote?) -> Void) {
        guard let n = note, n.finish == nil else { return done(nil) }
        n.finish = done
        close(n)
        guard n.ear.now != nil else { return settle(n) }
        // iOS can take the last words and never say it is done.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.settle(n) }
    }

    /// Closes the mic and deletes what it recorded.
    public func discard() {
        guard let n = note else { return }
        note = nil
        close(n)
        n.task?.cancel()
        n.file.delete()
        let finish = n.finish
        n.finish = nil
        finish?(nil)
    }

    /// The mic was taken away. What was recorded stays for `keep`.
    public func cutShort() {
        guard let n = note, !n.over else { return }
        n.interrupted = true
        close(n)
        n.ended()
    }

    /// `engine` stopped, as when headphones go in or out.
    public func stopped(_ engine: AVAudioEngine) {
        if note?.engine === engine { cutShort() }
    }

    /// Turns what is said from now on into words, until iOS gives up on it; then again.
    private func hear(_ n: Note) {
        guard let recognizer = n.recognizer, !n.over else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = true
        request.addsPunctuation = true
        n.ear.now = request
        let began = Date()
        n.task = recognizer.recognitionTask(with: request) { [weak self, weak n] result, error in
            DispatchQueue.main.async {
                guard let self = self, let n = n, self.note === n, n.ear.now === request else { return }
                if let result = result {
                    let heard = result.bestTranscription
                    let from = heard.segments.first?.timestamp ?? 0
                    let to = heard.segments.last.map { $0.timestamp + $0.duration } ?? 0
                    n.words.reading.take(heard.formattedString, ends: result.isFinal || result.speechRecognitionMetadata != nil, from: from, to: to)
                    if n.finish == nil { n.heard(n.words.text) }
                }
                guard error != nil || result?.isFinal == true else { return }
                n.ear.now = nil
                n.words.next()
                if n.over { return self.settle(n) }
                // One that fails at once would otherwise be asked again without end.
                let wait: TimeInterval = Date().timeIntervalSince(began) < 1 ? 5 : 0
                DispatchQueue.main.asyncAfter(deadline: .now() + wait) { if self.note === n { self.hear(n) } }
            }
        }
    }

    private func settle(_ n: Note) {
        guard let finish = n.finish else { return }
        n.finish = nil
        if note === n { note = nil }
        n.task?.cancel()
        let made = n.file.close()
        guard made.seconds > 0, made.size > 0 else {
            n.file.delete()
            return finish(nil)
        }
        finish(KeptNote(file: n.file.name, size: made.size, seconds: made.seconds, text: n.words.text, interrupted: n.interrupted, full: n.full))
    }

    private func close(_ n: Note) {
        guard !n.over else { return }
        n.over = true
        UIApplication.shared.isIdleTimerDisabled = false
        n.engine.inputNode.removeTap(onBus: 0)
        n.engine.stop()
        n.ear.now?.endAudio()
        _ = n.file.close()
        closed()
    }
}
