//! The Mac's pairing link, read from its QR code:
//! `yoke://pair/<room>#k=<room key>&r=<relay>`. The key is in the fragment, so
//! it never reaches the relay; the phone keeps it in the Keychain.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};

/// What pairing keeps: the control room, its key and its relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Paired {
    pub room: String,
    pub key: String,
    pub relay: String,
}

const PREFIX: &str = "yoke://pair/";

/// Room ids as the relay makes them: `[A-Za-z0-9_-]`, at most 64.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Only Yoke's own relays: the phone sends its sign-in there, so a code must
/// not be able to point it anywhere else.
fn valid_relay(r: &str) -> bool {
    let Some(rest) = r.strip_prefix("https://") else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or_default();
    let tail = &rest[host.len()..];
    (host == "yoke.is" || host.strip_suffix(".yoke.is").is_some_and(valid_label))
        && (tail.is_empty() || tail == "/")
}

fn valid_label(l: &str) -> bool {
    !l.is_empty()
        && l.split('.').all(|p| {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// Read a scanned code. Errors are what the phone shows.
pub fn parse(link: &str) -> Result<Paired, String> {
    let not_ours = || "That isn't a Yoke pairing code.".to_string();
    let rest = link.trim().strip_prefix(PREFIX).ok_or_else(not_ours)?;
    let (room, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    if !valid_id(room) {
        return Err(not_ours());
    }
    let (mut key, mut relay) = (None, None);
    for part in fragment.split('&') {
        match part.split_once('=') {
            Some(("k", v)) => key = Some(v),
            Some(("r", v)) => relay = Some(v),
            _ => {}
        }
    }
    let key = key
        .filter(|k| !k.is_empty())
        .ok_or("This code has no room key. Show the code on your Mac again.")?;
    if B64.decode(key).map(|b| b.len()) != Ok(32) {
        return Err("This code's room key is damaged. Show the code on your Mac again.".into());
    }
    let relay = relay.ok_or_else(not_ours)?.trim_end_matches('/');
    if !valid_relay(relay) {
        return Err("This code points at a server that isn't Yoke's.".into());
    }
    Ok(Paired {
        room: room.into(),
        key: key.into(),
        relay: relay.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    #[test]
    fn a_macs_code_gives_its_room_key_and_relay() {
        let p = parse(&format!(
            "yoke://pair/01JROOM#k={KEY}&r=https://relay-staging.yoke.is"
        ))
        .unwrap();
        assert_eq!(
            p,
            Paired {
                room: "01JROOM".into(),
                key: KEY.into(),
                relay: "https://relay-staging.yoke.is".into(),
            }
        );
        assert_eq!(
            parse(&format!("yoke://pair/r1#r=https://yoke.is/&k={KEY}"))
                .unwrap()
                .relay,
            "https://yoke.is"
        );
    }

    #[test]
    fn another_scheme_or_a_bad_room_is_not_a_pairing_code() {
        for link in [
            format!("https://pair/r1#k={KEY}&r=https://yoke.is"),
            format!("yoke://join/r1#k={KEY}&r=https://yoke.is"),
            format!("yoke://pair/#k={KEY}&r=https://yoke.is"),
            format!("yoke://pair/r 1#k={KEY}&r=https://yoke.is"),
            format!("yoke://pair/r1#k={KEY}"),
            "hello".into(),
        ] {
            assert_eq!(
                parse(&link),
                Err("That isn't a Yoke pairing code.".into()),
                "{link}"
            );
        }
    }

    #[test]
    fn a_missing_or_damaged_key_is_refused() {
        let missing = parse("yoke://pair/r1#r=https://yoke.is").unwrap_err();
        assert!(missing.contains("no room key"));
        assert!(parse("yoke://pair/r1#k=&r=https://yoke.is")
            .unwrap_err()
            .contains("no room key"));
        for key in [
            "not*base64",
            "AAEC",
            &format!("{KEY}AA"),
            &format!("{KEY}="),
        ] {
            let e = parse(&format!("yoke://pair/r1#k={key}&r=https://yoke.is")).unwrap_err();
            assert!(e.contains("damaged"), "{key}: {e}");
        }
    }

    #[test]
    fn only_yokes_relays_are_taken() {
        for r in [
            "http://relay.yoke.is",
            "https://evil.example",
            "https://yoke.is.evil.example",
            "https://evilyoke.is",
            "https://user@relay.yoke.is",
            "https://relay.yoke.is:8443",
            "https://relay.yoke.is/elsewhere",
            "https://.yoke.is",
        ] {
            let e = parse(&format!("yoke://pair/r1#k={KEY}&r={r}")).unwrap_err();
            assert!(e.contains("isn't Yoke's"), "{r}: {e}");
        }
    }
}
