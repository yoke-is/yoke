// A page in this Mac's own WebKit (WKWebView, as the Mac app shows it), driven over stdin and
// stdout by a check: Playwright's WebKit scrolls on the page's own thread, so a frozen page there
// can't be scrolled, while macOS goes on scrolling one here. Nothing is shown: the window is
// off every screen, see-through and takes no input, and the process never becomes an app.
//
// One JSON object a line. In: {"id":1,"js":"..."} runs a script and answers with its value;
// {"id":2,"glide":[px,...]} sends a trackpad scroll, one step each 25 ms (px > 0 scrolls up);
// with "across":true the steps go sideways (px > 0 scrolls left).
// {"id":3,"pid":true} answers with the process id of the page's own web process.
// {"id":4,"front":true} tells the page its window is the one in front, or with false that another
// app's is; the Mac's own front window stays as it is. {"id":5,"keys":"..."} types into the page,
// {"id":6,"compose":"..."} has an input method compose those words, {"id":7,"commit":true} ends
// that, {"id":8,"shot":"PATH"} saves a picture of the page, and {"id":9,"drag":MS} presses the mouse at
// 640, 430, moves it round there for that long, lets go, and answers with how many moves it sent.
// Out: {"id":1,"value":...} or {"id":1,"error":"..."}, and {"said":...} for what the page posts to
// webkit.messageHandlers.check. Closing stdin ends it.
import AppKit
import WebKit

let size = NSSize(width: 1280, height: 860)
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

func out(_ o: [String: Any]) {
  guard let line = try? JSONSerialization.data(withJSONObject: o, options: [.fragmentsAllowed]) else { return }
  FileHandle.standardOutput.write(line + Data("\n".utf8))
}

final class Said: NSObject, WKScriptMessageHandler {
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { out(["said": "\(m.body)"]) }
}

/** A window that says it is in front when a check tells it to: it never is on the Mac. */
final class Front: NSWindow {
  var front = false
  override var isKeyWindow: Bool { front }
  override var isMainWindow: Bool { front }
}

let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
config.userContentController.add(Said(), name: "check")
let inject = try! String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8)
config.userContentController.addUserScript(WKUserScript(source: inject, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let window = Front(contentRect: NSRect(origin: NSPoint(x: -20000, y: -20000), size: size), styleMask: .borderless, backing: .buffered, defer: false)
let web = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: config)
// WebKit stops drawing a page in a window nobody can see; this one is drawn all the same.
let occlusion = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
if web.responds(to: occlusion) {
  typealias Set = @convention(c) (AnyObject, Selector, Bool) -> Void
  unsafeBitCast(web.method(for: occlusion), to: Set.self)(web, occlusion, false)
}
window.contentView = web
window.alphaValue = 0
window.ignoresMouseEvents = true
window.orderBack(nil)

/** One mouse event, `i` steps into the drag. */
func mouse(_ type: NSEvent.EventType, _ i: Int) -> NSEvent {
  let at = NSPoint(x: 640 + 250 * sin(Double(i) / 18), y: size.height - 430 + 150 * sin(Double(i) / 14))
  return NSEvent.mouseEvent(with: type, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
}

/** One trackpad step over the thread. `phase`: 1 began, 2 changed, 4 ended. */
func wheel(_ px: Int32, _ phase: Int64, across: Bool) {
  let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: across ? 0 : px, wheel2: across ? px : 0, wheel3: 0)!
  e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
  e.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
  // An event made here belongs to no window: its place on the screen, counted from the bottom, is
  // read as its place in the page's window.
  e.location = CGPoint(x: 560, y: (NSScreen.screens.first?.frame.height ?? 0) - 400)
  if let event = NSEvent(cgEvent: e) { web.scrollWheel(with: event) }
}

@MainActor func pause(_ ms: UInt64) async { try? await Task.sleep(nanoseconds: ms * 1_000_000) }

@MainActor func run(_ order: [String: Any]) async {
  let id = order["id"] ?? 0
  if let js = order["js"] as? String {
    do { out(["id": id, "value": try await web.evaluateJavaScript(js) as Any? ?? NSNull()]) } catch { out(["id": id, "error": "\(error)"]) }
  } else if let glide = order["glide"] as? [Int] {
    let across = order["across"] as? Bool ?? false
    wheel(0, 1, across: across)
    for px in glide {
      wheel(Int32(px), 2, across: across)
      try? await Task.sleep(nanoseconds: 25_000_000)
    }
    wheel(0, 4, across: across)
    out(["id": id, "value": glide.reduce(0, +)])
  } else if let ms = order["drag"] as? Int {
    web.mouseDown(with: mouse(.leftMouseDown, 0))
    let from = Date()
    var i = 0
    while Date().timeIntervalSince(from) * 1000 < Double(ms) {
      i += 1
      web.mouseDragged(with: mouse(.leftMouseDragged, i))
      try? await Task.sleep(nanoseconds: 8_000_000)
    }
    web.mouseUp(with: mouse(.leftMouseUp, i))
    out(["id": id, "value": i])
  } else if let front = order["front"] as? Bool {
    window.front = front
    if front { window.makeFirstResponder(web) }
    for name in front ? [NSWindow.didBecomeKeyNotification, NSWindow.didBecomeMainNotification] : [NSWindow.didResignKeyNotification, NSWindow.didResignMainNotification] {
      NotificationCenter.default.post(name: name, object: window)
    }
    await pause(400)
    out(["id": id, "value": front])
  } else if let keys = order["keys"] as? String {
    for key in keys.map(String.init) {
      for type in [NSEvent.EventType.keyDown, .keyUp] {
        guard let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: 0) else { continue }
        if type == .keyDown { web.keyDown(with: e) } else { web.keyUp(with: e) }
      }
      await pause(40)
    }
    await pause(300)
    out(["id": id, "value": keys])
  } else if order["compose"] != nil || order["commit"] != nil {
    guard let input = web as? NSTextInputClient else { return out(["id": id, "error": "WebKit takes no input method here"]) }
    if let words = order["compose"] as? String {
      input.setMarkedText(words, selectedRange: NSRange(location: words.utf16.count, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
    } else { input.unmarkText() }
    await pause(300)
    out(["id": id, "value": true])
  } else if let path = order["shot"] as? String {
    do {
      let picture = try await web.takeSnapshot(configuration: nil)
      guard let tiff = picture.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return out(["id": id, "error": "The picture couldn't be made"]) }
      try png.write(to: URL(fileURLWithPath: path))
      out(["id": id, "value": path])
    } catch { out(["id": id, "error": "\(error)"]) }
  } else if order["pid"] != nil {
    // Not in WebKit's public headers, so a later macOS may not have it.
    let known = web.responds(to: NSSelectorFromString("_webProcessIdentifier"))
    if known, let pid = web.value(forKey: "_webProcessIdentifier") as? Int, pid > 0 { out(["id": id, "value": pid]) } else { out(["id": id, "error": "WebKit doesn't say which process the page runs in"]) }
  }
}

Thread.detachNewThread {
  while let line = readLine() {
    guard let order = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { continue }
    DispatchQueue.main.async { Task { @MainActor in await run(order) } }
  }
  exit(0)
}
web.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
app.run()
