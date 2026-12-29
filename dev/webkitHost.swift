// A page in this Mac's own WebKit (WKWebView, as the Mac app shows it), driven over stdin and
// stdout by a check: Playwright's WebKit scrolls on the page's own thread, so a frozen page there
// can't be scrolled, while macOS goes on scrolling one here. Nothing is shown: the window is
// off every screen, see-through and takes no input, and the process never becomes an app.
//
// One JSON object a line. In: {"id":1,"js":"..."} runs a script and answers with its value;
// {"id":2,"glide":[px,...]} sends a trackpad scroll, one step each 25 ms (px > 0 scrolls up).
// {"id":3,"pid":true} answers with the process id of the page's own web process.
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

let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
config.userContentController.add(Said(), name: "check")
let inject = try! String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8)
config.userContentController.addUserScript(WKUserScript(source: inject, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -20000, y: -20000), size: size), styleMask: .borderless, backing: .buffered, defer: false)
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

/** One trackpad step over the thread. `phase`: 1 began, 2 changed, 4 ended. */
func wheel(_ px: Int32, _ phase: Int64) {
  let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: px, wheel2: 0, wheel3: 0)!
  e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
  e.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
  // An event made here belongs to no window: its place on the screen, counted from the bottom, is
  // read as its place in the page's window.
  e.location = CGPoint(x: 560, y: (NSScreen.screens.first?.frame.height ?? 0) - 400)
  if let event = NSEvent(cgEvent: e) { web.scrollWheel(with: event) }
}

@MainActor func run(_ order: [String: Any]) async {
  let id = order["id"] ?? 0
  if let js = order["js"] as? String {
    do { out(["id": id, "value": try await web.evaluateJavaScript(js) as Any? ?? NSNull()]) } catch { out(["id": id, "error": "\(error)"]) }
  } else if let glide = order["glide"] as? [Int] {
    wheel(0, 1)
    for px in glide {
      wheel(Int32(px), 2)
      try? await Task.sleep(nanoseconds: 25_000_000)
    }
    wheel(0, 4)
    out(["id": id, "value": glide.reduce(0, +)])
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
