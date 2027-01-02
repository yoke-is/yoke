//! The latest released Yoke app, for putting on another of the person's Macs (`worker.rs`). It is
//! downloaded and checked here as an update to this app is (`updater.rs`): signed with the release
//! key in `tauri.conf.json`, for the version it says it is, and, when this copy is itself signed,
//! by the same Developer ID team and notarized. The other Mac then downloads the same file and
//! keeps it only if its SHA-256 is the one checked here.

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AppRelease {
    pub version: String,
    pub url: String,
    pub sha256: String,
}

/// Where a release's files are; the feed can't send a Mac anywhere else.
const RELEASES: &str = "https://github.com/yoke-is/yoke/releases/download/";

pub(crate) fn latest() -> Result<AppRelease, String> {
    let conf: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).map_err(|e| e.to_string())?;
    let updater = &conf["plugins"]["updater"];
    let of = |v: &serde_json::Value| v.as_str().map(str::to_string);
    let (Some(key), Some(feed)) = (of(&updater["pubkey"]), of(&updater["endpoints"][0])) else {
        return Err("this build names no release key".into());
    };
    let team = crate::updater::own_team();
    checked(&feed, &key, &crate::setup::get, &|bytes| match &team {
        Some(team) => crate::updater::vet(bytes, team),
        None => Ok(()),
    })
}

fn checked(
    feed: &str,
    key: &str,
    get: &dyn Fn(&str) -> Result<Vec<u8>, String>,
    vet: &dyn Fn(&[u8]) -> Result<(), String>,
) -> Result<AppRelease, String> {
    let manifest: serde_json::Value =
        serde_json::from_slice(&get(feed)?).map_err(|e| e.to_string())?;
    let app = &manifest["platforms"]["darwin-aarch64"];
    let (Some(version), Some(url), Some(signature)) = (
        manifest["version"].as_str(),
        app["url"].as_str(),
        app["signature"].as_str(),
    ) else {
        return Err("the release feed names no app".into());
    };
    if !url.starts_with(RELEASES) || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("the release feed points somewhere else".into());
    }
    let text = |b64: &str| {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| e.to_string())?;
        String::from_utf8(bytes).map_err(|e| e.to_string())
    };
    let key = PublicKey::decode(&text(key)?).map_err(|e| e.to_string())?;
    let signature = Signature::decode(&text(signature)?).map_err(|e| e.to_string())?;
    let bytes = get(url)?;
    key.verify(&bytes, &signature, false)
        .map_err(|_| "the app isn't signed by Yoke's release key")?;
    // The signature covers its comment, so an old release can't be passed off as the latest.
    let signed_for = signature
        .trusted_comment()
        .split('\t')
        .find_map(|part| part.strip_prefix("version:"));
    if signed_for != Some(version) {
        return Err("the app's signature is for another version".into());
    }
    vet(&bytes)?;
    Ok(AppRelease {
        version: version.into(),
        url: url.into(),
        sha256: format!("{:x}", Sha256::digest(&bytes)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // A throwaway key's signature of `fake` for version 1.2.3, made with `tauri signer`.
    const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IERFMzZCMTMwOTI1Nzc0NzQKUldSMGRGZVNNTEUyM3IwOWt1Wk42cDhzNit6UkRVWmsvM1g4SjZqN0REazBqdFZ3aTUxRVpvaWMK";
    const SIGNATURE: &str = "untrusted comment: signature from tauri secret key\nRUR0dFeSMLE23rgPWBnxuC3xSs0geXA97NntQiW4buUq9XXVitGH15w9WJo02rDQFFeDfn75MRF28TzuUEvDaq+d77vWZn2P0gI=\ntrusted comment: timestamp:1797940155\tfile:yoke.tar.gz\tversion:1.2.3\nAPyudAJs6v2Jdot1MsEInTa8fNcY8wsaqZPPlhYZw8Pk0cl7UMrerrFSwAfaj+ajyr316tbstU3YEBQiiPX/Bg==\n";
    const URL: &str = "https://github.com/yoke-is/yoke/releases/download/v1.2.3/yoke.tar.gz";

    fn release(version: &str, url: &str, bytes: &[u8]) -> Result<AppRelease, String> {
        let signature = base64::engine::general_purpose::STANDARD.encode(SIGNATURE);
        let feed = serde_json::json!({"version": version, "platforms": {"darwin-aarch64": {"signature": signature, "url": url}}});
        let get = |at: &str| {
            Ok(if at == "feed" {
                feed.to_string().into_bytes()
            } else {
                bytes.to_vec()
            })
        };
        checked("feed", KEY, &get, &|_| Ok(()))
    }

    #[test]
    fn a_release_signed_for_its_version_is_named_by_its_checksum() {
        assert_eq!(
            release("1.2.3", URL, b"fake").unwrap(),
            AppRelease {
                version: "1.2.3".into(),
                url: URL.into(),
                sha256: "b5d54c39e66671c9731b9f471e585d8262cd4f54963f0c93082d8dcf334d4c78".into(),
            }
        );
    }

    #[test]
    fn another_file_version_or_address_is_refused() {
        let why = |r: Result<AppRelease, String>| r.unwrap_err();
        assert!(why(release("1.2.3", URL, b"fakes")).contains("release key"));
        assert!(why(release("1.2.4", URL, b"fake")).contains("another version"));
        for url in [
            "https://example.com/yoke.tar.gz",
            "https://github.com/yoke-is/yoke/releases/download/v1 x",
        ] {
            assert!(why(release("1.2.3", url, b"fake")).contains("somewhere else"));
        }
    }

    /// Reads the public release; run it by hand after changing how one is checked.
    #[test]
    #[ignore = "downloads the latest release from GitHub"]
    fn the_latest_real_release_passes() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &conf["plugins"]["updater"];
        let release = checked(
            updater["endpoints"][0].as_str().unwrap(),
            updater["pubkey"].as_str().unwrap(),
            &crate::setup::get,
            &|bytes| crate::updater::vet(bytes, "M7GJV3YJ26"),
        );
        println!("{:?}", release.unwrap());
    }

    #[test]
    fn an_app_the_mac_would_refuse_is_refused_here() {
        let signature = base64::engine::general_purpose::STANDARD.encode(SIGNATURE);
        let feed = serde_json::json!({"version": "1.2.3", "platforms": {"darwin-aarch64": {"signature": signature, "url": URL}}}).to_string();
        let get = |at: &str| {
            Ok(if at == "feed" {
                feed.clone().into_bytes()
            } else {
                b"fake".to_vec()
            })
        };
        let said = checked("feed", KEY, &get, &|_| Err("not notarized".into()));
        assert_eq!(said, Err("not notarized".into()));
    }
}
