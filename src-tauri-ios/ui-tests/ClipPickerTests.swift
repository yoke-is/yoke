import XCTest

/// Cancels iOS's own video picker, then chooses the one video in the simulator's photo library.
/// ClipHost leaves what the app would send in its Documents.
final class ClipPickerTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() {
        continueAfterFailure = false
    }

    private func shot(_ name: String) {
        Thread.sleep(forTimeInterval: 2)
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    private func says(_ words: String, within seconds: TimeInterval) {
        let said = app.staticTexts["said"]
        let match = expectation(for: NSPredicate(format: "label BEGINSWITH %@", words), evaluatedWith: said)
        if XCTWaiter().wait(for: [match], timeout: seconds) != .completed {
            shot("clip-failed")
            XCTFail("expected \"\(words)\", the app says \"\(said.exists ? said.label : "nothing")\"\n\(app.debugDescription)")
        }
    }

    func testAVideoFromThePhotoLibraryIsMadeReadyToSend() {
        app.launch()
        app.buttons["Add a video"].tap()
        let cancel = app.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 60), app.debugDescription)
        cancel.tap()
        says("Failed: cancelled", within: 30)
        app.buttons["Add a video"].tap()
        let video = app.scrollViews.images.matching(NSPredicate(format: "label CONTAINS[c] 'video'")).firstMatch
        XCTAssertTrue(video.waitForExistence(timeout: 60), app.debugDescription)
        shot("clip-library")
        video.tap()
        let choose = app.buttons["Choose"].firstMatch
        XCTAssertTrue(choose.waitForExistence(timeout: 60), app.debugDescription)
        shot("clip-trim")
        choose.tap()
        says("Ready: ", within: 120)
        shot("clip-ready")
    }
}
