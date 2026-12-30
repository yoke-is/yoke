import XCTest

/// Records with the simulator's microphone. NoteHost leaves what the app would send in its Documents.
final class NoteRecorderTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() {
        continueAfterFailure = false
    }

    private func shot(_ name: String) {
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    @discardableResult
    private func says(_ words: String) -> String {
        let said = app.staticTexts["said"]
        let match = expectation(for: NSPredicate(format: "label BEGINSWITH %@", words), evaluatedWith: said)
        if XCTWaiter().wait(for: [match], timeout: 60) != .completed {
            shot("note-failed")
            XCTFail("expected \"\(words)\", the app says \"\(said.exists ? said.label : "nothing")\"\n\(app.debugDescription)")
        }
        return said.label
    }

    private func seconds(_ ready: String) -> Double {
        Double(ready.dropFirst("Ready: ".count).prefix { $0 != " " }) ?? 0
    }

    func testANoteIsRecordedAndOneCutShortIsKept() {
        app.launch()
        app.buttons["Record"].tap()
        says("Recording")
        Thread.sleep(forTimeInterval: 5)
        app.buttons["Take the microphone away"].tap()
        says("Cut short")
        app.buttons["Stop"].tap()
        let cut = says("Ready: ")
        XCTAssertTrue(cut.hasSuffix("cut short"), cut)
        XCTAssertGreaterThan(seconds(cut), 3, cut)
        app.buttons["Record"].tap()
        says("Recording")
        Thread.sleep(forTimeInterval: 8)
        app.buttons["Stop"].tap()
        let whole = says("Ready: ")
        XCTAssertFalse(whole.hasSuffix("cut short"), whole)
        XCTAssertGreaterThan(seconds(whole), 6, whole)
        shot("note-ready")
    }
}
