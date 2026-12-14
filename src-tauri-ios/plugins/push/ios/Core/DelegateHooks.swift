import Foundation
import ObjectiveC

/// Tao creates the app delegate at runtime. Add the two missing APNs callbacks without
/// replacing another delegate's implementation or installing a second app delegate.
public enum DelegateHooks {
    public static let registered = Notification.Name("is.yoke.push.registered")
    public static let failed = Notification.Name("is.yoke.push.failed")
    private static var installed = Set<ObjectIdentifier>()
    public static func install(on delegate: AnyClass) -> Bool {
        let key = ObjectIdentifier(delegate)
        if installed.contains(key) { return true }
        let success = NSSelectorFromString("application:didRegisterForRemoteNotificationsWithDeviceToken:")
        let failure = NSSelectorFromString("application:didFailToRegisterForRemoteNotificationsWithError:")
        guard class_getInstanceMethod(delegate, success) == nil,
              class_getInstanceMethod(delegate, failure) == nil else { return false }
        let got: @convention(block) (AnyObject, AnyObject?, NSData) -> Void = { _, _, data in
            NotificationCenter.default.post(name: registered, object: data as Data)
        }
        let lost: @convention(block) (AnyObject, AnyObject?, NSError) -> Void = { _, _, _ in
            NotificationCenter.default.post(name: failed, object: nil)
        }
        guard class_addMethod(delegate, success, imp_implementationWithBlock(got), "v@:@@"),
              class_addMethod(delegate, failure, imp_implementationWithBlock(lost), "v@:@@") else { return false }
        installed.insert(key)
        return true
    }
}
