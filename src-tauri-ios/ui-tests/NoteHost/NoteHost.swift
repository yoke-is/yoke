// An app with one button: the phone's voice note recorder (src-tauri-ios/plugins/voice), without a
// paired Mac to send to. Built only for the simulator test in NoteRecorderTests.swift, never shipped.
import UIKit
import VoiceNote

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = Screen()
        window?.makeKeyAndVisible()
        return true
    }
}

final class Screen: UIViewController {
    private let recorder = NoteRecorder(dir: FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("notes"))
    private let said = UILabel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        said.numberOfLines = 0
        said.textAlignment = .center
        said.textColor = .black
        said.accessibilityIdentifier = "said"
        let all = UIStackView(arrangedSubviews: [
            UIButton(type: .system, primaryAction: UIAction(title: "Record") { [weak self] _ in self?.record() }),
            UIButton(type: .system, primaryAction: UIAction(title: "Take the microphone away") { [weak self] _ in self?.recorder.cutShort() }),
            UIButton(type: .system, primaryAction: UIAction(title: "Stop") { [weak self] _ in self?.stop() }),
            said,
        ])
        all.axis = .vertical
        all.spacing = 24
        all.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(all)
        NSLayoutConstraint.activate([
            all.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            all.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            all.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
    }

    private func record() {
        do {
            try recorder.start(words: false, heard: { _ in }, ended: { [weak self] in self?.said.text = "Cut short" })
            said.text = "Recording"
        } catch {
            said.text = "Failed: \(error.localizedDescription)"
        }
    }

    private func stop() {
        recorder.keep { note in
            guard let note = note else { return self.said.text = "Nothing" }
            self.said.text = "Ready: \(String(format: "%.1f", note.seconds)) seconds, \(note.size) bytes" + (note.interrupted ? ", cut short" : "")
        }
    }
}
