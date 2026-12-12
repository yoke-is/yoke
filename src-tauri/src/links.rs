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
    let args = [url.to_string()];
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
}
