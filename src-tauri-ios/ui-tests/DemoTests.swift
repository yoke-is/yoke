import XCTest

/// On a fresh install: the demo opens in one tap, shows its projects, question and chat, and
/// leaving it returns to pairing. Each step leaves a screenshot.
final class DemoTests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "is.yoke.ios")

    override func setUp() {
        continueAfterFailure = false
    }

    private func button(_ label: String) -> XCUIElement {
        app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
    }

    private func tap(_ label: String) {
        let found = button(label)
        XCTAssertTrue(found.waitForExistence(timeout: 30), "no \(label) button")
        found.tap()
    }

    private func shot(_ name: String) {
        // A button exists a moment before the page that holds it is painted.
        Thread.sleep(forTimeInterval: 2)
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    func testDemoIsOneTapFromTheFirstScreen() {
        app.launch()
        XCTAssertTrue(button("Try a demo").waitForExistence(timeout: 60), "the first screen offers no demo")
        shot("demo-first-screen")
        tap("Try a demo")
        XCTAssertTrue(button("Bakery website").waitForExistence(timeout: 30), "the demo lists no projects")
        shot("demo-projects")
        tap("Waiting")
        XCTAssertTrue(button("Should the order form").waitForExistence(timeout: 30), "the demo has no question")
        shot("demo-waiting")
        tap("Should the order form")
        XCTAssertTrue(button("Back").waitForExistence(timeout: 30), "the question opens no chat")
        shot("demo-chat")
        tap("Leave demo")
        XCTAssertTrue(button("Try a demo").waitForExistence(timeout: 30), "leaving doesn't return to pairing")
    }
}
