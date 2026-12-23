import Foundation


/// The words of one recording. On the phone itself, iOS ends a stretch of speech at each pause.
/// Some versions then report only what came after it, others everything so far: either way
/// nothing said is lost or repeated.
public struct Transcript {
    /// Stretches iOS has finished with.
    private var done = ""
    /// The stretch it is still working on.
    private var current = ""

    public init() {}

    public var text: String { Transcript.join(done, current) }

    /// `heard`: iOS's newest reading. `ends`: it closes a stretch.
    public mutating func take(_ heard: String, ends: Bool) {
        let words = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        // Nothing in a closing report: what was read before it stands.
        if !words.isEmpty { current = rest(of: words) }
        if ends {
            done = text
            current = ""
        }
    }

    /// `words` without the finished stretches, for a version that repeats them.
    private func rest(of words: String) -> String {
        guard !done.isEmpty, words.lowercased().hasPrefix(done.lowercased()) else { return words }
        let after = words.dropFirst(done.count)
        // "ship it" isn't the start of "ship items".
        guard after.first.map({ !$0.isLetter && !$0.isNumber }) ?? true else { return words }
        return after.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func join(_ a: String, _ b: String) -> String {
        a.isEmpty ? b : b.isEmpty ? a : a + " " + b
    }
}
