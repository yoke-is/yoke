import Tauri
import ObjectiveC
import UIKit
import UserNotifications
import PushRegistrationCore

class PushPlugin: Plugin {
    private let registration = Registration()
    private var observers: [NSObjectProtocol] = []
    override init() {
        super.init()
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: DelegateHooks.registered, object: nil, queue: .main) { [weak self] note in
            if let data = note.object as? Data { self?.registration.received(data) }
        })
        observers.append(center.addObserver(forName: DelegateHooks.failed, object: nil, queue: .main) { [weak self] _ in
            self?.registration.failed()
        })
    }
    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    @objc public func register(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard let delegate = UIApplication.shared.delegate,
                  let delegateClass = object_getClass(delegate),
                  DelegateHooks.install(on: delegateClass) else {
                invoke.reject("APNs delegate callbacks are unavailable")
                return
            }
            // Set together with the matching signing entitlement for a production build.
            guard let env = Bundle.main.object(forInfoDictionaryKey: "YokeAPNsEnvironment") as? String,
                  ["sandbox", "production"].contains(env) else {
                invoke.reject("The push environment is not configured")
                return
            }
            let turn = self.registration.begin(permission: { reply in
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
                    DispatchQueue.main.async { reply(error != nil ? .failed : (granted ? .granted : .denied)) }
                }
            }, register: { turn in
                UIApplication.shared.registerForRemoteNotifications()
                DispatchQueue.main.asyncAfter(deadline: .now() + 30) { self.registration.expire(turn) }
            }, complete: { outcome in
                switch outcome {
                case .token(let token): invoke.resolve(["token": token, "name": UIDevice.current.name, "env": env])
                case .denied: invoke.reject("Notification permission was not granted", code: "denied")
                case .failed: invoke.reject("APNs registration did not finish", code: "registration_failed")
                }
            })
            guard turn != nil else { invoke.reject("Registration is already running", code: "busy"); return }
        }
    }
}
@_cdecl("init_plugin_yoke_push")
public func initPlugin() -> Plugin { PushPlugin() }
