// Shows a sign-in page in ASWebAuthenticationSession, Apple's sheet for OAuth: it shares the
// Safari sign-in cookies and returns the redirect to the app's own scheme, never to a web page.
import AuthenticationServices
import Tauri
import UIKit

class AuthenticateArgs: Decodable {
  let url: String
  let callbackScheme: String
}

class WebAuthPlugin: Plugin, ASWebAuthenticationPresentationContextProviding {
  /// Held until it finishes: the session stops if nothing keeps it alive.
  private var session: ASWebAuthenticationSession?

  @objc public func authenticate(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(AuthenticateArgs.self)
    guard let url = URL(string: args.url) else {
      invoke.reject("the sign-in address isn't a URL")
      return
    }
    DispatchQueue.main.async {
      if self.session != nil {
        invoke.reject("a sign-in sheet is already open", code: "busy")
        return
      }
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: args.callbackScheme) {
        [weak self] callback, error in
        // Only one sheet is ever open (checked above), so this one is the session.
        self?.session = nil
        if let callback = callback {
          invoke.resolve(["url": callback.absoluteString])
        } else if let e = error as? ASWebAuthenticationSessionError, e.code == .canceledLogin {
          invoke.reject("the sign-in sheet was closed", code: "cancelled")
        } else {
          invoke.reject(error?.localizedDescription ?? "the sign-in sheet closed without an answer")
        }
      }
      session.presentationContextProvider = self
      self.session = session
      if !session.start() {
        self.session = nil
        invoke.reject("couldn't open the sign-in sheet")
      }
    }
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    let windows = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
    return windows.first { $0.isKeyWindow } ?? windows.first ?? ASPresentationAnchor()
  }
}

@_cdecl("init_plugin_web_auth")
public func initPlugin() -> Plugin {
  return WebAuthPlugin()
}
