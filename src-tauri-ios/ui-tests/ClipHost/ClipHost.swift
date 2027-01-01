// An app with one button: the phone's video picker (src-tauri-ios/plugins/clip), without a paired
// Mac to send to. Built only for the simulator test in ClipPickerTests.swift, never shipped.
import ClipCore
import ClipPicker
import UIKit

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
    private let store = ClipStore(dir: FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("clips"))
    private lazy var picker = ClipPicker(recordings: Recordings(folder: store.dir))
    private let said = UILabel()
    private let picture = UIImageView()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        let add = UIButton(type: .system, primaryAction: UIAction(title: "Add a video") { [weak self] _ in self?.add() })
        said.numberOfLines = 0
        said.textAlignment = .center
        said.textColor = .black
        said.accessibilityIdentifier = "said"
        picture.contentMode = .scaleAspectFit
        let all = UIStackView(arrangedSubviews: [add, picture, said])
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

    private func add() {
        said.text = "Picking"
        picker.pick(over: self) { result in
            Task { @MainActor in
                do {
                    let clip = try await self.store.add(try result.get())
                    self.picture.image = clip.poster.flatMap(UIImage.init(data:))
                    self.said.text = "Ready: \(String(format: "%.1f", clip.seconds)) seconds, \(clip.size) bytes"
                } catch {
                    self.said.text = "Failed: \(error)"
                }
            }
        }
    }
}
