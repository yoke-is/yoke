import XCTest
@testable import PushRegistrationCore

final class RegistrationTests: XCTestCase {
    func testPermissionDenialNeverRegisters() {
        let registration = Registration()
        var result: Registration.Outcome?
        registration.begin(permission: { $0(.denied) }, register: { _ in XCTFail("registered without permission") }, complete: { result = $0 })
        XCTAssertEqual(result, .denied)
    }
    func testPermissionFailureIsNotMistakenForDenial() {
        let registration = Registration()
        var result: Registration.Outcome?
        registration.begin(permission: { $0(.failed) }, register: { _ in XCTFail("registered after permission error") }, complete: { result = $0 })
        XCTAssertEqual(result, .failed)
    }
    func testTokenPreservesAllBytesAndResolvesOnce() {
        let registration = Registration()
        var registered = false
        var outcomes: [Registration.Outcome] = []
        registration.begin(permission: { $0(.granted) }, register: { _ in registered = true }, complete: { outcomes.append($0) })
        XCTAssertTrue(registered)
        let data = Data([0, 1, 15, 255] + Array(repeating: 10, count: 29))
        registration.received(data)
        registration.failed()
        XCTAssertEqual(outcomes, [.token("00010fff" + String(repeating: "0a", count: 29))])
    }
    func testFailureAndEmptyTokenNeverProduceAToken() {
        for empty in [false, true] {
            let registration = Registration()
            var result: Registration.Outcome?
            registration.begin(permission: { $0(.granted) }, register: { _ in}, complete: { result = $0 })
            if empty { registration.received(Data()) } else { registration.failed() }
            XCTAssertEqual(result, .failed)
        }
    }
    func testSlowPermissionResponseStillRegisters() {
        let registration = Registration()
        var reply: ((Registration.Permission) -> Void)?
        var result: Registration.Outcome?
        var registered = false
        let turn = registration.begin(permission: { reply = $0 }, register: { _ in registered = true }, complete: { result = $0 })!
        registration.expire(turn)
        XCTAssertNil(result)
        reply?(.granted)
        XCTAssertTrue(registered)
        registration.received(Data(repeating: 11, count: 32))
        XCTAssertEqual(result, .token(String(repeating: "0b", count: 32)))
    }
    func testBusyAndOldTimeoutDoNotReplaceTheCurrentRequest() {
        let registration = Registration()
        var results: [Registration.Outcome] = []
        let turn = registration.begin(permission: { $0(.granted) }, register: { _ in }, complete: { results.append($0) })!
        XCTAssertNil(registration.begin(permission: { _ in XCTFail("busy") }, register: { _ in }, complete: { _ in XCTFail("busy") }))
        registration.expire(turn)
        registration.begin(permission: { $0(.granted) }, register: { _ in }, complete: { results.append($0) })
        registration.expire(turn)
        registration.received(Data(repeating: 11, count: 32))
        XCTAssertEqual(results, [.failed, .token(String(repeating: "0b", count: 32))])
    }
    func testTokenLengthBoundariesMatchTheRegistryContract() {
        for count in [31, 32, 100, 101] {
            let registration = Registration()
            var result: Registration.Outcome?
            registration.begin(permission: { $0(.granted) }, register: { _ in }, complete: { result = $0 })
            registration.received(Data(repeating: 11, count: count))
            XCTAssertEqual(result, (32...100).contains(count) ? .token(String(repeating: "0b", count: count)) : .failed)
        }
    }
    func testInjectedAppDelegateCallbackForwardsTheExactToken() {
        let delegate = FakeDelegate()
        XCTAssertTrue(DelegateHooks.install(on: FakeDelegate.self))
        XCTAssertTrue(DelegateHooks.install(on: FakeDelegate.self))
        var received: Data?
        let observer = NotificationCenter.default.addObserver(forName: DelegateHooks.registered, object: nil, queue: nil) { received = $0.object as? Data }
        defer { NotificationCenter.default.removeObserver(observer) }
        let token = Data(repeating: 12, count: 32)
        _ = delegate.perform(NSSelectorFromString("application:didRegisterForRemoteNotificationsWithDeviceToken:"), with: nil, with: token as NSData)
        XCTAssertEqual(received, token)
    }
    func testInjectedFailureCallbackDoesNotForwardErrorContents() {
        let delegate = FakeDelegate()
        XCTAssertTrue(DelegateHooks.install(on: FakeDelegate.self))
        var received = false
        let observer = NotificationCenter.default.addObserver(forName: DelegateHooks.failed, object: nil, queue: nil) { note in
            received = true
            XCTAssertNil(note.object)
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        _ = delegate.perform(NSSelectorFromString("application:didFailToRegisterForRemoteNotificationsWithError:"), with: nil, with: NSError(domain: "synthetic", code: 1, userInfo: [NSLocalizedDescriptionKey: "not forwarded"]))
        XCTAssertTrue(received)
    }
    func testExistingDelegateCallbackIsNotReplaced() {
        XCTAssertFalse(DelegateHooks.install(on: ExistingDelegate.self))
    }
}
private class FakeDelegate: NSObject {}
private class ExistingDelegate: NSObject {
    @objc func application(_ app: AnyObject?, didRegisterForRemoteNotificationsWithDeviceToken token: NSData) {}
}
