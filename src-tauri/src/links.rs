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

fn run_open(target: &str) -> Result<(), BridgeError> {
    let args = [target.to_string()];
    let out = exec::run(Spec {
        program: "/usr/bin/open",
        args: &args,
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
