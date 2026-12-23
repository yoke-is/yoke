import XCTest
@testable import VoiceCore

final class TranscriptTests: XCTestCase {
    private func text(_ reports: [(String, Bool)]) -> String {
        var t = Transcript()
        for (heard, ends) in reports { t.take(heard, ends: ends) }
        return t.text
    }

    func testANewerReadingReplacesTheOlder() {
        XCTAssertEqual(text([("Ship", false), ("Sheep it", false), ("Ship it", false)]), "Ship it")
    }
    func testAStretchAfterAPauseIsAddedWhenIOSStartsOver() {
        XCTAssertEqual(text([("Ship it", false), ("Ship it", true), ("then", false), ("then tell Ann", true)]), "Ship it then tell Ann")
    }
    func testAStretchIsNotRepeatedWhenIOSReportsEverything() {
        XCTAssertEqual(text([("Ship it", true), ("Ship it then", false), ("Ship it then tell Ann", true)]), "Ship it then tell Ann")
    }
    func testAnEmptyClosingReportKeepsTheWords() {
        XCTAssertEqual(text([("Ship it", false), ("", true)]), "Ship it")
    }
    func testWordsThatOnlyBeginAlikeAreNew() {
        XCTAssertEqual(text([("Ship it", true), ("Ship items", false)]), "Ship it Ship items")
    }
}
