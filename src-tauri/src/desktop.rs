//! "Open in Grok" and "Open in Codex": the desktop app, with a message in its composer through
//! the app's documented deep link. Yoke builds each link itself from the app and the text; the
//! window never hands it a URL. Neither link sends anything: the text waits in the composer.

use crate::bridge::BridgeError;
use crate::exec::{self, Spec};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum App {
    /// Grok Bot.app (SpaceXAI and Cursor): `grokbot://app/v1/prompt?text=…` (docs.grok.com/grok-bot/deep-links).
    Grok,
    /// OpenAI's Codex.app: `codex://new?prompt=…` (learn.chatgpt.com/docs/reference/commands).
    Codex,
}

impl App {
    /// The name `open -a` finds it by, and the one the user sees.
    pub fn name(self) -> &'static str {
        match self {
            App::Grok => "Grok Bot",
            App::Codex => "Codex",
        }
    }

    /// The longest text its link carries: Grok Bot documents 1,000 characters; Codex no limit,
    /// so a long message goes by the clipboard rather than a huge URL. For wide characters the
    /// encoded link's cap, `MAX_LINK`, can apply first.
    fn max_chars(self) -> usize {
        match self {
            App::Grok => 1_000,
            App::Codex => 8_000,
        }
    }

    /// The deep link that opens it with `text` in the composer, or none when the text is too
    /// long: by characters, the app's limit; by the encoded link, `MAX_LINK` (wide characters
    /// encode to up to 12 bytes each).
    pub fn link(self, text: &str) -> Option<String> {
        let text = text.trim();
        if text.is_empty() || text.chars().count() > self.max_chars() {
            return None;
        }
        let link = match self {
            App::Grok => format!("grokbot://app/v1/prompt?text={}", encode(text)),
            App::Codex => format!("codex://new?prompt={}", encode(text)),
        };
        (link.len() <= MAX_LINK).then_some(link)
    }
}

/// The longest link handed to `open`; past it the text goes by the clipboard.
const MAX_LINK: usize = 32 * 1024;

/// What happened: the text is in the app's composer, or the app opened without it (the window
/// then puts the text on the clipboard).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Opened {
    pub prefilled: bool,
}

/// Percent-encode everything but RFC 3986's unreserved characters.
fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Open `app` with `text` (if any) in its composer. `open` runs `/usr/bin/open` with the given
/// arguments and says whether it succeeded. The link, text included, is briefly in `open`'s
/// arguments, which other local processes can list: fine for a chat message the user chose to
/// send to an app, not a channel for secrets.
pub fn open_in(
    app: App,
    text: Option<&str>,
    open: impl Fn(&[String]) -> Result<bool, String>,
) -> Result<Opened, BridgeError> {
    let missing = || {
        BridgeError::Invalid(format!(
            "Yoke couldn't open {}. Is it installed on this Mac? Install it and sign in once, then try again",
            app.name()
        ))
    };
    if let Some(link) = text.and_then(|t| app.link(t)) {
        return match open(&[link]) {
            Ok(true) => Ok(Opened { prefilled: true }),
            Ok(false) => Err(missing()),
            Err(e) => Err(BridgeError::Failed(format!("open: {e}"))),
        };
    }
    match open(&["-a".to_string(), app.name().to_string()]) {
        Ok(true) => Ok(Opened { prefilled: false }),
        Ok(false) => Err(missing()),
        Err(e) => Err(BridgeError::Failed(format!("open: {e}"))),
    }
}

/// Show the file at `path` selected in a Finder window, with `open` as in `open_in`. Only a
/// file that is on this Mac now: an attachment sent from another Mac has its path there.
pub fn reveal(
    path: &Path,
    open: impl Fn(&[String]) -> Result<bool, String>,
) -> Result<(), BridgeError> {
    if !path.is_absolute() || !path.is_file() {
        return Err(BridgeError::Refused("That file isn't on this Mac".into()));
    }
    match open(&["-R".to_string(), path.to_string_lossy().into_owned()]) {
        Ok(true) => Ok(()),
        Ok(false) => Err(BridgeError::Refused(
            "Finder couldn't show that file".into(),
        )),
        Err(e) => Err(BridgeError::Failed(format!("open: {e}"))),
    }
}

/// `/usr/bin/open` with `args`: whether it opened.
pub fn system_open(args: &[String]) -> Result<bool, String> {
    exec::run(Spec {
        program: "/usr/bin/open",
        args,
        cwd: Path::new("/"),
        path: "/usr/bin:/bin",
        stdin: None,
        timeout: Duration::from_secs(10),
    })
    .map(|o| o.success())
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    type Calls = RefCell<Vec<Vec<String>>>;

    /// An `open` that records its arguments and answers `ok`.
    fn opener(calls: &Calls, ok: bool) -> impl Fn(&[String]) -> Result<bool, String> + '_ {
        move |a| {
            calls.borrow_mut().push(a.to_vec());
            Ok(ok)
        }
    }

    #[test]
    fn builds_each_apps_documented_link_with_the_text_encoded() {
        assert_eq!(
            App::Grok.link("Is this risky? 50% & more\n→ yes").unwrap(),
            "grokbot://app/v1/prompt?text=Is%20this%20risky%3F%2050%25%20%26%20more%0A%E2%86%92%20yes"
        );
        assert_eq!(
            App::Codex.link(" fix #12 ").unwrap(),
            "codex://new?prompt=fix%20%2312"
        );
        assert_eq!(App::Grok.link("   "), None);
        assert!(App::Grok.link(&"é".repeat(1_000)).is_some());
        assert_eq!(App::Grok.link(&"é".repeat(1_001)), None);
        assert_eq!(App::Codex.link(&"x".repeat(8_001)), None);
        // 8,000 characters, but 96 KB once encoded: past the link cap.
        assert_eq!(App::Codex.link(&"😀".repeat(8_000)), None);
    }

    #[test]
    fn opens_the_link_when_the_text_fits() {
        let calls = Calls::default();
        let r = open_in(App::Codex, Some("hello"), opener(&calls, true)).unwrap();
        assert_eq!(r, Opened { prefilled: true });
        assert_eq!(
            calls.into_inner(),
            vec![vec!["codex://new?prompt=hello".to_string()]]
        );
    }

    #[test]
    fn opens_the_app_alone_for_no_text_or_too_much() {
        for text in [None, Some("x".repeat(1_001))] {
            let calls = Calls::default();
            let r = open_in(App::Grok, text.as_deref(), opener(&calls, true)).unwrap();
            assert_eq!(r, Opened { prefilled: false });
            assert_eq!(
                calls.into_inner(),
                vec![vec!["-a".to_string(), "Grok Bot".to_string()]]
            );
        }
    }

    #[test]
    fn says_so_when_the_app_isnt_there() {
        let calls = Calls::default();
        let e = open_in(App::Codex, Some("hi"), opener(&calls, false)).unwrap_err();
        assert!(
            e.to_string()
                .contains("couldn't open Codex. Is it installed on this Mac?"),
            "{e}"
        );
        let e = open_in(App::Grok, None, |_| Err("timed out".into())).unwrap_err();
        assert!(e.to_string().contains("open: timed out"), "{e}");
    }

    #[test]
    fn reveals_only_a_file_that_is_on_this_mac() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("Screenshot 1.png");
        std::fs::write(&file, b"png").unwrap();
        let calls = Calls::default();
        reveal(&file, opener(&calls, true)).unwrap();
        assert_eq!(
            calls.into_inner(),
            vec![vec!["-R".to_string(), file.to_string_lossy().into_owned()]]
        );
        // Gone, a folder, or a path that isn't absolute: refused, and Finder isn't asked.
        for p in [
            d.path().join("gone.png"),
            d.path().to_path_buf(),
            "Screenshot 1.png".into(),
        ] {
            let calls = Calls::default();
            let e = reveal(&p, opener(&calls, true)).unwrap_err();
            assert!(matches!(e, BridgeError::Refused(_)), "{p:?}: {e}");
            assert!(calls.into_inner().is_empty(), "{p:?}");
        }
        let e = reveal(&file, opener(&Calls::default(), false)).unwrap_err();
        assert!(matches!(e, BridgeError::Refused(_)), "{e}");
    }
}
