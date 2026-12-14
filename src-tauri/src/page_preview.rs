//! One-use, origin-scoped page wrappers. The app itself never permits arbitrary HTTP frames.
use crate::bridge::{BridgeError, Result};
use std::collections::BTreeMap;
use std::sync::Mutex;

#[derive(Default)]
pub struct Previews(Mutex<BTreeMap<String, (String, String)>>);

fn target(text: &str) -> Result<tauri::Url> {
    let invalid = || {
        BridgeError::Invalid("Use a plain http or https page address without a password.".into())
    };
    if text.len() > 4096 || text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid());
    }
    let url = tauri::Url::parse(text).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host_str().is_none_or(|host| {
            let host = host.trim_end_matches('.');
            ["tauri.localhost", "ipc.localhost", "yoke-preview.localhost"]
                .iter()
                .any(|name| host == *name || host.ends_with(&format!(".{name}")))
        })
    {
        return Err(invalid());
    }
    Ok(url)
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

impl Previews {
    pub fn open(&self, text: &str, own_origin: &str) -> Result<String> {
        let url = target(text)?;
        if url.origin().ascii_serialization() == own_origin {
            return Err(BridgeError::Invalid(
                "Open Yoke's own address externally.".into(),
            ));
        }
        let policy = format!("default-src 'none'; frame-src {}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'", url.origin().ascii_serialization());
        let html = format!("<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"referrer\" content=\"no-referrer\"><style>html,body,iframe{{margin:0;width:100%;height:100%;border:0}}</style></head><body><iframe title=\"Page preview\" sandbox=\"allow-scripts allow-forms\" referrerpolicy=\"no-referrer\" allow=\"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'\" src=\"{}\"></iframe></body></html>", escape(url.as_str()));
        let token = ulid::Ulid::new().to_string();
        let mut pending = self.0.lock().unwrap_or_else(|error| error.into_inner());
        while pending.len() >= 128 {
            pending.pop_first();
        }
        pending.insert(token.clone(), (html, policy));
        Ok(token)
    }

    pub fn take(&self, token: &str) -> Option<(String, String)> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(token)
    }

    pub fn clear(&self) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
    }
}

/// A text-only export carries the reference, never a supplied encoded snapshot.
pub fn text_summary(payload: &str) -> String {
    if payload.len() > 6 * 1024 * 1024 {
        return "[Page preview unavailable]".into();
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) else {
        return "[Page preview unavailable]".into();
    };
    let Some(url) = value
        .get("url")
        .and_then(|url| url.as_str())
        .and_then(|url| target(url).ok())
    else {
        return "[Page preview unavailable]".into();
    };
    let title: String = value
        .get("title")
        .and_then(|title| title.as_str())
        .unwrap_or("Page")
        .chars()
        .filter(|c| !c.is_control())
        .take(300)
        .collect();
    format!("{title}: {url}")
}

pub fn frame_url(token: &str) -> String {
    if cfg!(any(target_os = "windows", target_os = "android")) {
        format!("http://yoke-preview.localhost/{token}")
    } else {
        format!("yoke-preview://localhost/{token}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_wrapper_permits_only_the_requested_origin_and_has_no_host_scripts() {
        let previews = Previews::default();
        let token = previews
            .open(
                "https://example.test:8443/page?choice=A&note=%22hello%22",
                "tauri://localhost",
            )
            .unwrap();
        let (html, policy) = previews.take(&token).unwrap();
        assert!(policy.contains("frame-src https://example.test:8443;"));
        assert!(!policy.contains("frame-src http: https:"));
        assert!(html.contains("sandbox=\"allow-scripts allow-forms\""));
        assert!(!html.contains("allow-same-origin"));
        assert!(!html.contains("<script"));
        assert!(html.contains("&amp;note="));
        assert!(previews.take(&token).is_none());
    }
    #[test]
    fn unsafe_addresses_and_stale_tokens_cannot_open_pages() {
        let previews = Previews::default();
        for url in [
            "javascript:alert(1)",
            "file:///tmp/a",
            "https://a:b@example.test/",
            "http://tauri.localhost/",
            "http://tauri.localhost./",
            "http://tauri.localhost../",
            "http://ipc.localhost../",
            "http://yoke-preview.localhost../",
            "http://ipc.localhost./",
            "http://yoke-preview.localhost./",
            "http://ipc.localhost/",
            "http://yoke-preview.localhost/token",
        ] {
            assert!(previews.open(url, "tauri://localhost").is_err());
        }
        let token = previews
            .open("http://localhost:3000/", "tauri://localhost")
            .unwrap();
        assert!(previews
            .open("http://localhost:1420/page", "http://localhost:1420")
            .is_err());
        previews.clear();
        assert!(previews.take(&token).is_none());
    }
}
