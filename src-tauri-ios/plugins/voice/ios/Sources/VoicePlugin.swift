// The phone's ears and voice for the chat. Speech becomes words on the phone itself
// (requiresOnDeviceRecognition): audio is never sent to Apple, and is kept only for a voice note,
// which the person records to send to their own Mac. Replies are read by iOS's own voice.
import AVFoundation
import Speech
import Tauri
import UIKit
import VoiceCore
import VoiceNote

class StartArgs: Decodable {
    let onHeard: Channel
}

class SpeakArgs: Decodable {
    let text: String
}

/// Everything here runs on the main queue, but for the microphone's own callback.
class VoicePlugin: Plugin, AVSpeechSynthesizerDelegate {
    /// One recording, from the mic opening to its words being handed over.
    private final class Recording {
        let engine = AVAudioEngine()
        let request = SFSpeechAudioBufferRecognitionRequest()
        let onHeard: Channel
        var task: SFSpeechRecognitionTask?
        var transcript = Transcript()
        /// Set by `stop`: takes the words once iOS has read the last of the audio.
        var finish: ((String) -> Void)?
        var over = false
        var interrupted = false
        init(onHeard: Channel) { self.onHeard = onHeard }
    }

    /// Goes up with each start, stop and cancel, so a permission answered late opens nothing.
    private var turn = 0
    private var recording: Recording?
    private let notes: NoteRecorder = {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        // The folder `clips` in src-tauri-ios/src/lib.rs names.
        return NoteRecorder(dir: caches.appendingPathComponent(Bundle.main.bundleIdentifier!).appendingPathComponent("clips"))
    }()
    private let synthesizer = AVSpeechSynthesizer()
    private var reading: (utterance: AVSpeechUtterance, invoke: Invoke)?
    private var observers: [NSObjectProtocol] = []

    override init() {
        super.init()
        synthesizer.delegate = self
        notes.closed = { [weak self] in self?.release() }
        let center = NotificationCenter.default
        // A phone call, or the app leaving the screen: the mic closes at once.
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            if raw == AVAudioSession.InterruptionType.began.rawValue { self?.interrupted() }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.interrupted()
        })
        // Headphones in or out: the engine stopped, and the mic's format may be another.
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            guard let self = self, let engine = note.object as? AVAudioEngine else { return }
            if let r = self.recording, engine === r.engine { self.ended(r) }
            self.notes.stopped(engine)
        })
    }
    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    // MARK: Listening

    @objc public func start(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(StartArgs.self)
        DispatchQueue.main.async {
            // The page asks for one thing at a time: a note still here is from a page that is gone.
            self.notes.discard()
            self.drop()
            self.hushNow()
            self.turn += 1
            let mine = self.turn
            self.permitted { code in
                guard mine == self.turn else { return invoke.reject("the recording was given up", code: "cancelled") }
                if let code = code { return invoke.reject("listening isn't allowed", code: code) }
                do {
                    try self.listen(args.onHeard)
                    invoke.resolve()
                } catch {
                    self.drop()
                    let why = error as? Unavailable
                    invoke.reject(why?.message ?? error.localizedDescription, code: why?.code ?? "failed")
                }
            }
        }
    }

    @objc public func stop(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.turn += 1
            guard let r = self.recording else { return invoke.resolve(["text": "", "interrupted": false]) }
            r.finish = { [unowned r] text in invoke.resolve(["text": text, "interrupted": r.interrupted]) }
            self.closeMic(r)
            if r.over { return self.settle(r) }
            r.request.endAudio()
            // iOS can take the last words and never say it is done.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.settle(r) }
        }
    }

    @objc public func cancel(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.turn += 1
            self.drop()
            invoke.resolve()
        }
    }

    private struct Unavailable: Error {
        let code: String
        let message: String
    }

    /// Asks for the microphone and speech recognition; answers nil, or why not.
    private func permitted(_ done: @escaping (String?) -> Void) {
        AVAudioSession.sharedInstance().requestRecordPermission { mic in
            guard mic else { return DispatchQueue.main.async { done("mic_denied") } }
            SFSpeechRecognizer.requestAuthorization { status in
                DispatchQueue.main.async { done(status == .authorized ? nil : "speech_denied") }
            }
        }
    }

    private func listen(_ onHeard: Channel) throws {
        guard let recognizer = SFSpeechRecognizer(), recognizer.supportsOnDeviceRecognition else {
            throw Unavailable(code: "unsupported", message: "no speech recognition on this phone for its language")
        }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker, .allowBluetooth])
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        let r = Recording(onHeard: onHeard)
        recording = r
        r.request.shouldReportPartialResults = true
        r.request.requiresOnDeviceRecognition = true
        r.request.addsPunctuation = true
        let input = r.engine.inputNode
        let format = input.outputFormat(forBus: 0)
        // installTap stops the app on a format like this, as with no microphone at all.
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw Unavailable(code: "failed", message: "no microphone")
        }
        let request = r.request
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
        r.engine.prepare()
        try r.engine.start()
        r.task = recognizer.recognitionTask(with: r.request) { [weak self, weak r] result, error in
            DispatchQueue.main.async {
                guard let self = self, let r = r, self.recording === r else { return }
                if let result = result {
                    let heard = result.bestTranscription
                    let from = heard.segments.first?.timestamp ?? 0
                    let to = heard.segments.last.map { $0.timestamp + $0.duration } ?? 0
                    r.transcript.take(heard.formattedString, ends: result.isFinal || result.speechRecognitionMetadata != nil, from: from, to: to)
                    if r.finish == nil { r.onHeard.send(["kind": "words", "text": r.transcript.text] as JsonObject) }
                }
                if error != nil || result?.isFinal == true { self.ended(r) }
            }
        }
    }

    /// iOS is done with the recording: hand over its words, or say it ended by itself. Its words
    /// stay for a `stop` that is still to come.
    private func ended(_ r: Recording, interrupted: Bool = false) {
        guard !r.over else { return }
        r.over = true
        r.interrupted = interrupted
        closeMic(r)
        release()
        if r.finish != nil { settle(r) } else { r.onHeard.send(["kind": "ended", "interrupted": interrupted]) }
    }

    private func settle(_ r: Recording) {
        guard let finish = r.finish else { return }
        r.finish = nil
        let text = r.transcript.text
        if recording === r { drop() }
        finish(text)
    }

    private func closeMic(_ r: Recording) {
        r.engine.inputNode.removeTap(onBus: 0)
        r.engine.stop()
    }

    /// Close the mic and forget the recording. A `stop` that waits for its words gets what there is.
    private func drop() {
        guard let r = recording else { return }
        recording = nil
        r.over = true
        closeMic(r)
        r.task?.cancel()
        let finish = r.finish
        r.finish = nil
        finish?(r.transcript.text)
        release()
    }

    private func interrupted() {
        turn += 1
        if let r = recording { ended(r, interrupted: true) }
        notes.cutShort()
        if let r = reading {
            reading = nil
            synthesizer.stopSpeaking(at: .immediate)
            r.invoke.reject("the reading was cut off", code: "interrupted")
            release()
        }
    }

    /// Give the sound back to whatever was playing.
    private func release() {
        guard recording?.over ?? true, !notes.isOpen, reading == nil else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: Voice notes

    @objc public func note(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(StartArgs.self)
        DispatchQueue.main.async {
            self.notes.discard()
            self.drop()
            self.hushNow()
            self.turn += 1
            let mine = self.turn
            self.permitted { code in
                guard mine == self.turn else { return invoke.reject("the note was given up", code: "cancelled") }
                if code == "mic_denied" { return invoke.reject("recording isn't allowed", code: code) }
                do {
                    try self.notes.start(words: code == nil, heard: { args.onHeard.send(["kind": "words", "text": $0] as JsonObject) }, ended: {
                        args.onHeard.send(["kind": "ended", "interrupted": true])
                    })
                    invoke.resolve()
                } catch {
                    self.release()
                    invoke.reject(error.localizedDescription, code: "failed")
                }
            }
        }
    }

    /// Closes the mic and answers with the note: its file, for `send_clip`, and its words.
    @objc public func keep(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.notes.keep { note in
                guard let note = note else { return invoke.reject("nothing was recorded", code: "empty") }
                invoke.resolve(["file": note.file, "size": note.size, "seconds": note.seconds, "text": note.text, "interrupted": note.interrupted, "full": note.full])
            }
        }
    }

    /// Closes the mic and deletes what it recorded, including a start still asking for permission.
    @objc public func discard(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.turn += 1
            self.notes.discard()
            self.release()
            invoke.resolve()
        }
    }

    // MARK: Reading aloud

    @objc public func speak(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(SpeakArgs.self)
        DispatchQueue.main.async {
            self.notes.discard()
            self.drop()
            self.hushNow()
            do {
                // Playback, so a reply is heard with the phone's silent switch on: Speak was asked for.
                try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                try AVAudioSession.sharedInstance().setActive(true)
            } catch {
                return invoke.reject(error.localizedDescription, code: "failed")
            }
            let utterance = AVSpeechUtterance(string: args.text)
            self.reading = (utterance, invoke)
            self.synthesizer.speak(utterance)
        }
    }

    @objc public func hush(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.hushNow()
            invoke.resolve()
        }
    }

    private func hushNow() {
        guard let r = reading else { return }
        reading = nil
        synthesizer.stopSpeaking(at: .immediate)
        r.invoke.resolve()
        release()
    }

    private func read(_ utterance: AVSpeechUtterance) {
        DispatchQueue.main.async {
            guard let r = self.reading, r.utterance === utterance else { return }
            self.reading = nil
            r.invoke.resolve()
            self.release()
        }
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { read(utterance) }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { read(utterance) }
}

@_cdecl("init_plugin_yoke_voice")
public func initPlugin() -> Plugin { VoicePlugin() }
