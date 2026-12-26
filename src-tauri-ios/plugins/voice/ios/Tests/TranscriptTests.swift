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
    func testAStretchThatBeginsWithTheEarlierWordsIsKeptOnceIOSPlacesIt() {
        var t = Transcript()
        t.take("Yes", ends: true, from: 0.4, to: 0.9)
        t.take("Yes please", ends: false)
        t.take("Yes please", ends: true, from: 2.1, to: 2.9)
        XCTAssertEqual(t.text, "Yes Yes please")
        var all = Transcript()
        all.take("Yes", ends: true, from: 0.4, to: 0.9)
        all.take("Yes please", ends: true, from: 0.4, to: 2.9)
        XCTAssertEqual(all.text, "Yes please")
    }
    func testAnEmptyClosingReportKeepsTheWords() {
        XCTAssertEqual(text([("Ship it", false), ("", true)]), "Ship it")
    }
    func testWordsThatOnlyBeginAlikeAreNew() {
        XCTAssertEqual(text([("Ship it", true), ("Ship items", false)]), "Ship it Ship items")
    }
}
