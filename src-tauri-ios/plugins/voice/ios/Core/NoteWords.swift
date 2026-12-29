/// The words of a voice note. iOS gives up on a recording after a long silence, so a note is heard in
/// several readings, one after another.
public struct NoteWords {
    private var done: [String] = []
    public var reading = Transcript()

    public init() {}

    public var text: String { (done + [reading.text]).filter { !$0.isEmpty }.joined(separator: " ") }

    /// iOS is finished with this reading: what comes next is a new one, timed from its own start.
    public mutating func next() {
        done.append(reading.text)
        reading = Transcript()
    }
}
