//! Opening a link from a reply in the default browser.

use crate::bridge::BridgeError;
use crate::exec::{self, Spec};
use std::path::Path;
use std::time::Duration;

/// An http(s) URL with nothing that could be read as an option or a second argument.
pub fn is_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://"))
        && url.len() <= 4096
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Hand an http(s) URL to macOS `open`; anything else is refused.
pub fn open(url: &str) -> Result<(), BridgeError> {
    if !is_web_url(url) {
        return Err(BridgeError::Invalid(
            "only http and https links open".into(),
        ));
    }
    run_open(url)
}

/// System Settings > Accessibility > Spoken Content, where a person downloads better Mac voices.
pub const SPOKEN_CONTENT: &str =
    "x-apple.systempreferences:com.apple.preference.universalaccess?SpokenContent";

/// Open System Settings at Spoken Content. The address is fixed; nothing from the UI reaches `open`.
pub fn open_spoken_content() -> Result<(), BridgeError> {
    run_open(SPOKEN_CONTENT)
}

/// The apps allowed to control others: Accessibility, which macOS 27.3 calls System & App
/// Protection Override.
const APP_CONTROL: &str =
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility";

/// Open System Settings at the apps allowed to control others. The address is fixed.
pub fn open_app_control() -> Result<(), BridgeError> {
    run_open(APP_CONTROL)
}

/// System Settings > General > Storage, where a person frees up space.
pub const STORAGE: &str = "x-apple.systempreferences:com.apple.settings.Storage";

/// Open System Settings at Storage, a fixed address too.
pub fn open_storage() -> Result<(), BridgeError> {
    run_open(STORAGE)
}

/// An address someone typed, fit to email an invite to: one `@`, a dot in the domain, no spaces,
/// nothing a mail client reads as another header or recipient.
pub fn is_email(s: &str) -> bool {
    let bad = |c: char| c.is_whitespace() || c.is_control() || "<>,;:\"()[]\\?&#%/".contains(c);
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    s.len() <= 254
        && !local.is_empty()
        && !s.chars().any(bad)
        && !domain.contains('@')
        && !s.starts_with('-')
        && domain
            .split('.')
            .collect::<Vec<_>>()
            .split_last()
            .is_some_and(|(tld, rest)| {
                !rest.is_empty() && !tld.is_empty() && rest.iter().all(|p| !p.is_empty())
            })
}

/// Open a file on this Mac in its default app. The caller decides which files may open.
pub fn open_file(path: &Path) -> Result<(), BridgeError> {
    run_open_args(&[path.to_string_lossy().into_owned()])
}

/// Show a file selected in a Finder window.
pub fn reveal(path: &Path) -> Result<(), BridgeError> {
    run_open_args(&["-R".into(), path.to_string_lossy().into_owned()])
}

fn run_open(target: &str) -> Result<(), BridgeError> {
    run_open_args(&[target.to_string()])
}

fn run_open_args(args: &[String]) -> Result<(), BridgeError> {
    let out = exec::run(Spec {
        program: "/usr/bin/open",
        args,
        cwd: Path::new("/"),
        path: "/usr/bin:/bin",
        stdin: None,
        timeout: Duration::from_secs(10),
    })
    .map_err(|e| BridgeError::Failed(format!("open: {e}")))?;
    if out.success() {
        Ok(())
    } else {
        Err(BridgeError::Failed(format!("open: {}", out.stderr.trim())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_web_urls_open() {
        assert!(is_web_url("https://github.com/yoke-is/yoke/pull/1"));
        assert!(is_web_url("HTTP://localhost:1420/x?y=1#z"));
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "-a Calculator",
            "/Applications/Calculator.app",
            "https://x.test/a b",
            "https://x.test/\nfile:///etc",
            "mailto:a@b.test",
            "",
        ] {
            assert!(!is_web_url(bad), "{bad:?}");
        }
    }

    #[test]
    fn an_email_address_is_one_plain_address() {
        for ok in ["a.b+tag@mail.example.co.uk", "x@y.io"] {
            assert!(is_email(ok), "{ok}");
        }
        for bad in [
            "",
            "ada",
            "ada@",
            "@example.com",
            "ada@example",
            "ada@example.",
            "ada@.com",
            "ada@@example.com",
            "ada @example.com",
            "ada@example.com,eve@example.com",
            "ada@example.com?bcc=eve@example.com",
            "ada@example.com&cc=eve",
            "ada@example.com\neve",
            "-a@example.com",
            "<ada@example.com>",
        ] {
            assert!(!is_email(bad), "{bad:?}");
        }
        assert!(!is_email(&format!("{}@example.com", "a".repeat(250))));
    }

    #[test]
    fn refuses_before_running_anything() {
        assert!(matches!(
            open("file:///etc/passwd"),
            Err(BridgeError::Invalid(_))
        ));
    }

    #[test]
    fn spoken_content_is_a_fixed_system_settings_pane() {
        assert!(SPOKEN_CONTENT
            .starts_with("x-apple.systempreferences:com.apple.preference.universalaccess?"));
        // It never goes through `open`, which takes web links only.
        assert!(!is_web_url(SPOKEN_CONTENT));
        assert!(!SPOKEN_CONTENT.starts_with('-'));
    }
}
