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

/// Name suffixes that only resolve on a local or intranet resolver. Kept in step with
/// pageMediaLogic.ts.
const LOCAL_SUFFIXES: [&str; 6] = [
    ".localhost",
    ".local",
    ".lan",
    ".internal",
    ".home",
    ".home.arpa",
];

fn private_v4(a: std::net::Ipv4Addr) -> bool {
    let [first, second, ..] = a.octets();
    a.is_loopback()
        || a.is_private()
        || a.is_link_local()
        || first == 0
        || (first == 100 && (64..128).contains(&second))
}

/// A page only the host's own Mac or network can reach: loopback, private, link-local and
/// carrier-grade NAT addresses, local-only name suffixes, and single-label intranet names.
/// This reads the address as written: a public name whose DNS points at a private address still
/// passes. A redirect to another origin is stopped by the wrapper's frame-src instead.
fn host_only(url: &tauri::Url) -> bool {
    let Some(host) = url.host_str() else {
        return true;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(a)) => private_v4(a),
        Ok(std::net::IpAddr::V6(a)) => {
            let first = a.segments()[0];
            a.is_loopback()
                || a.is_unspecified()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || a.to_ipv4_mapped().is_some()
        }
        Err(_) => {
            let name = host.trim_end_matches('.').to_ascii_lowercase();
            !name.contains('.')
                || LOCAL_SUFFIXES
                    .iter()
                    .any(|suffix| name.ends_with(suffix) || name == suffix[1..])
        }
    }
}

/// An http(s) page whose address doesn't name this Mac or its network, by `host_only`'s reading
/// of the address as written.
pub fn public_page(text: &str) -> bool {
    target(text).is_ok_and(|url| !host_only(&url))
}

pub fn local_page(text: &str) -> bool {
    target(text).is_ok_and(|url| host_only(&url))
}

/// A guest's window runs on the guest's own Mac, so a page on the host's machine or intranet
/// would load from the guest's network instead: refused for a guest, allowed for the host.
pub fn viewer_may_open(guest: bool, text: &str) -> Result<()> {
    if guest && host_only(&target(text)?) {
        return Err(BridgeError::Invalid(
            "This page's address is on the owner's own Mac or network. Only the owner can load it."
                .into(),
        ));
    }
    Ok(())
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

    pub fn response(&self, token: &str, stopped: bool) -> tauri::http::Response<Vec<u8>> {
        let page = if stopped { None } else { self.take(token) };
        match page {
            Some((html, policy)) => tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", policy)
                .header("Cache-Control", "no-store")
                .header("X-Content-Type-Options", "nosniff")
                .body(html.into_bytes())
                .expect("static response headers"),
            None => tauri::http::Response::builder()
                .status(404)
                .header("Content-Type", "text/plain")
                .header("Content-Security-Policy", "default-src 'none'")
                .body(b"Preview expired or stopped. Load the page again.".to_vec())
                .expect("static response headers"),
        }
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
    fn recorded(response: &tauri::http::Response<Vec<u8>>) -> serde_json::Value {
        let headers: BTreeMap<_, _> = response
            .headers()
            .iter()
            .map(|(name, value)| (name.as_str(), value.to_str().unwrap()))
            .collect();
        serde_json::json!({
            "status": response.status().as_u16(),
            "headers": headers,
            "body": String::from_utf8(response.body().clone()).unwrap(),
        })
    }

    /// Set YOKE_PREVIEW_FIXTURE to record these exact responses for dev/previewWrapper.check.mjs,
    /// which serves them to a real browser in order.
    #[test]
    fn protocol_response_is_scoped_single_use_and_refused_while_stopped() {
        let fixture_path = std::env::var("YOKE_PREVIEW_FIXTURE").ok();
        // A run that fails below must not leave an earlier recording for the browser check to replay.
        if let Some(path) = &fixture_path {
            let _ = std::fs::remove_file(path);
        }
        let previews = Previews::default();
        let url = std::env::var("YOKE_PREVIEW_TEST_URL")
            .unwrap_or_else(|_| "https://example.test/page".into());
        let token = previews.open(&url, "tauri://localhost").unwrap();
        let first = previews.response(&token, false);
        assert_eq!(first.status(), 200);
        assert_eq!(first.headers()["cache-control"], "no-store");
        assert_eq!(first.headers()["x-content-type-options"], "nosniff");
        let origin = tauri::Url::parse(&url)
            .unwrap()
            .origin()
            .ascii_serialization();
        assert!(first.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .starts_with(&format!("default-src 'none'; frame-src {origin};")));
        assert!(
            String::from_utf8_lossy(first.body()).contains("sandbox=\"allow-scripts allow-forms\"")
        );
        let repeat = previews.response(&token, false);
        assert_eq!(repeat.status(), 404);
        assert_eq!(
            repeat.headers()["content-security-policy"],
            "default-src 'none'"
        );
        let unused = previews.open(&url, "tauri://localhost").unwrap();
        let stopped = previews.response(&unused, true);
        // Stopped and repeated tokens get the same 404 on purpose: a page can't tell why it was refused.
        assert_eq!(stopped.status(), 404);
        if let Some(path) = fixture_path {
            let fixture = serde_json::json!({
                "url": url,
                "responses": [recorded(&first), recorded(&repeat)],
                "stopped": recorded(&stopped),
            });
            std::fs::write(path, serde_json::to_vec(&fixture).unwrap()).unwrap();
        }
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

    #[test]
    fn a_guest_cannot_open_the_hosts_local_or_intranet_pages() {
        for url in [
            "http://localhost:3000/",
            "http://app.localhost/",
            "http://box.local/",
            "http://router.lan/",
            "http://build.internal:8080/",
            "http://host.docker.internal/",
            "http://nas.home/",
            "http://printer.home.arpa/",
            "http://home.arpa/",
            "http://intranet/",
            "http://wiki./",
            "http://127.0.0.1/",
            "http://10.1.2.3/",
            "http://172.16.0.1/",
            "http://192.168.1.20/",
            "http://169.254.1.1/",
            "http://0.0.0.0:8000/",
            "http://100.64.0.1/",
            "http://100.127.255.254:3000/",
            "http://[::1]/",
            "http://[fd00::1]/",
            "http://[fe80::1]/",
            "http://[::ffff:10.0.0.1]/",
        ] {
            assert!(
                viewer_may_open(true, url).is_err(),
                "{url} should be host-only"
            );
            assert!(viewer_may_open(false, url).is_ok(), "the host loads {url}");
        }
    }

    #[test]
    fn a_guest_may_open_public_pages() {
        for url in [
            "https://example.com/",
            "https://lan.example.com/",
            "https://10.example.com/",
            "https://100.64.example.com/",
            "https://internal.example/",
            "http://100.128.0.1/",
            "http://100.63.255.255/",
            "http://8.8.8.8/",
            "http://[2001:db8::1]/",
        ] {
            assert!(
                viewer_may_open(true, url).is_ok(),
                "{url} should be loadable"
            );
        }
    }
}
