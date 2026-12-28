// Shows a sign-in page in ASWebAuthenticationSession, Apple's sheet for OAuth: it shares the
// Safari sign-in cookies and returns the redirect to the app, at its own scheme or at an https
// address it is entitled to claim, never to a web page.
import AuthenticationServices
import Tauri
import UIKit

class AuthenticateArgs: Decodable {
  let url: String
  /// The whole address the sign-in ends on, without its query.
  let callback: String
}

class OpenArgs: Decodable {
  let url: String
}

class WebAuthPlugin: Plugin, ASWebAuthenticationPresentationContextProviding {
  /// Held until it finishes: the session stops if nothing keeps it alive.
  private var session: ASWebAuthenticationSession?

  /// Apple's https callback came with iOS 17.4.
  @objc public func takesHttps(_ invoke: Invoke) {
    if #available(iOS 17.4, *) {
      invoke.resolve(["supported": true])
    } else {
      invoke.resolve(["supported": false])
    }
  }

  /// Opens an https address in the person's browser.
  @objc public func openInBrowser(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(OpenArgs.self)
    guard let url = URL(string: args.url), url.scheme == "https" else {
      invoke.reject("the address isn't an https URL")
      return
    }
    DispatchQueue.main.async {
      UIApplication.shared.open(url, options: [:]) { opened in
        if opened {
          invoke.resolve([:])
        } else {
          invoke.reject("the browser didn't open")
        }
      }
    }
  }

  @objc public func authenticate(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(AuthenticateArgs.self)
    guard let url = URL(string: args.url), let callback = URL(string: args.callback) else {
      invoke.reject("the sign-in address isn't a URL")
      return
    }
    DispatchQueue.main.async {
      if self.session != nil {
        invoke.reject("a sign-in sheet is already open", code: "busy")
        return
      }
      let done: (URL?, Error?) -> Void = { [weak self] redirect, error in
        // Only one sheet is ever open (checked above), so this one is the session.
        self?.session = nil
        if let redirect = redirect {
          invoke.resolve(["url": redirect.absoluteString])
        } else if let e = error as? ASWebAuthenticationSessionError, e.code == .canceledLogin {
          invoke.reject("the sign-in sheet was closed", code: "cancelled")
        } else {
          invoke.reject(error?.localizedDescription ?? "the sign-in sheet closed without an answer")
        }
      }
      let session: ASWebAuthenticationSession
      if callback.scheme == "https" {
        guard #available(iOS 17.4, *), let host = callback.host else {
          invoke.reject("this iOS can't end a sign-in on an https address")
          return
        }
        session = ASWebAuthenticationSession(
          url: url, callback: .https(host: host, path: callback.path), completionHandler: done)
      } else {
        session = ASWebAuthenticationSession(
          url: url, callbackURLScheme: callback.scheme, completionHandler: done)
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
