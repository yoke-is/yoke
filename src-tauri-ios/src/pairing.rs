//! The Mac's pairing link, read from its QR code:
//! `yoke://pair/<room>#k=<room key>&r=<relay>`. The key is in the fragment, so
//! it never reaches the relay; the phone keeps it in the Keychain.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};

/// What pairing keeps: the control room, its key and its relay.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Paired {
    pub room: String,
    pub key: String,
    pub relay: String,
    /// The Mac's name, when its code carried one (older Macs' didn't).
    #[serde(default)]
    pub mac: Option<String>,
}

/// Never prints the key.
impl std::fmt::Debug for Paired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Paired")
            .field("room", &self.room)
            .field("relay", &self.relay)
            .field("mac", &self.mac)
            .finish_non_exhaustive()
    }
}

/// The relays the phone sends its sign-in to: the same ones the Mac trusts.
const RELAYS: [&str; 2] = ["https://yoke.is", "https://relay-staging.yoke.is"];

const PREFIX: &str = "yoke://pair/";
/// The longest Mac name kept, in characters.
const NAME_MAX: usize = 64;

/// A character that shows the rest of a name other than as written: controls,
/// line separators, and bidi overrides and isolates, which reorder it. Joiners
/// and direction marks stay: emoji and Persian, Arabic or Hebrew names use them.
fn hidden(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// The Mac's name from its percent-encoded form: UTF-8, no control
/// characters, at most `NAME_MAX` characters. Anything else is no name.
fn mac_name(v: &str) -> Option<String> {
    let (b, mut bytes) = (v.as_bytes(), Vec::new());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = b.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            bytes.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            bytes.push(b[i]);
            i += 1;
        }
    }
    let name = String::from_utf8(bytes).ok()?;
    let name = name.trim();
    let seen = |c: char| {
        !c.is_whitespace() && !matches!(c, '\u{200B}'..='\u{200F}' | '\u{2060}' | '\u{FEFF}')
    };
    (name.chars().any(seen) && !name.chars().any(hidden) && name.chars().count() <= NAME_MAX)
        .then(|| name.to_string())
}

/// Room ids as the relay makes them: `[A-Za-z0-9_-]`, at most 64.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// One of Yoke's own relays, as it is kept: the phone sends its sign-in
/// there, so a code must not be able to point it anywhere else.
fn known_relay(r: &str) -> Option<&'static str> {
    let r = r.to_ascii_lowercase();
    let r = r.strip_suffix('/').unwrap_or(&r);
    RELAYS.into_iter().find(|k| *k == r)
}

/// Read a scanned code. Errors are what the phone shows.
pub fn parse(link: &str) -> Result<Paired, String> {
    let not_ours = || "That isn't a Yoke pairing code.".to_string();
    let rest = link.trim().strip_prefix(PREFIX).ok_or_else(not_ours)?;
    let (room, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    if !valid_id(room) {
        return Err(not_ours());
    }
    let (mut key, mut relay, mut mac) = (None, None, None);
    for part in fragment.split('&') {
        match part.split_once('=') {
            Some(("k", v)) => key = Some(v),
            Some(("r", v)) => relay = Some(v),
            Some(("n", v)) => mac = mac_name(v),
            _ => {}
        }
    }
    let key = key
        .filter(|k| !k.is_empty())
        .ok_or("This code has no pairing key. Show the code on your Mac again.")?;
    if B64.decode(key).map(|b| b.len()) != Ok(32) {
        return Err("This code's pairing key is damaged. Show the code on your Mac again.".into());
    }
    let relay = known_relay(relay.ok_or_else(not_ours)?)
        .ok_or("This code points at a server that isn't Yoke's.")?;
    Ok(Paired {
        room: room.into(),
        key: key.into(),
        relay: relay.into(),
        mac,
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
                mac: None,
            }
        );
        assert_eq!(
            parse(&format!("yoke://pair/r1#r=https://Yoke.is/&k={KEY}"))
                .unwrap()
                .relay,
            "https://yoke.is"
        );
        assert!(
            !format!("{p:?}").contains(KEY),
            "Debug never prints the key"
        );
    }

    #[test]
    fn the_macs_name_is_read_as_the_mac_wrote_it() {
        let link = |n: &str| format!("yoke://pair/r1#k={KEY}&r=https://yoke.is&n={n}");
        // As the Mac's pair_link encodes "Dan\u{2019}s MacBook & Co #2=~".
        let p = parse(&link("Dan%E2%80%99s%20MacBook%20%26%20Co%20%232%3D~")).unwrap();
        assert_eq!(p.mac.as_deref(), Some("Dan\u{2019}s MacBook & Co #2=~"));
        assert!(format!("{p:?}").contains("MacBook"));
        // A ZWJ emoji and a Persian name with a ZWNJ are names like any other.
        for (ok, name) in [
            (
                "%F0%9F%91%A9%E2%80%8D%F0%9F%92%BB%20Mac",
                "\u{1F469}\u{200D}\u{1F4BB} Mac",
            ),
            (
                "%D9%85%DB%8C%E2%80%8C%D8%B1%D9%88%D9%85",
                "\u{645}\u{6CC}\u{200C}\u{631}\u{648}\u{645}",
            ),
        ] {
            assert_eq!(parse(&link(ok)).unwrap().mac.as_deref(), Some(name), "{ok}");
        }
        let long = "a".repeat(NAME_MAX + 1);
        for bad in [
            "",
            "%20",
            "%E2%80",
            "%ZZ",
            "%4",
            "%+A",
            "a%0Ab",
            "a%E2%80%AEb",
            "a%E2%81%A6b",
            "a%E2%80%A8b",
            "a%E2%80%A9b",
            "a%E2%80%AAb",
            "a%E2%81%A9b",
            "%E2%80%8B",
            "%E2%80%8D%E2%80%8D",
            &long,
        ] {
            assert_eq!(parse(&link(bad)).unwrap().mac, None, "{bad:?}");
        }
        assert_eq!(
            parse(&link(&long[1..])).unwrap().mac.map(|m| m.len()),
            Some(NAME_MAX)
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
        assert!(missing.contains("no pairing key"));
        assert!(parse("yoke://pair/r1#k=&r=https://yoke.is")
            .unwrap_err()
            .contains("no pairing key"));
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
            "https://preview.relay-staging.yoke.is",
            "https://other.yoke.is",
            "https://yoke.is//",
        ] {
            let e = parse(&format!("yoke://pair/r1#k={KEY}&r={r}")).unwrap_err();
            assert!(e.contains("isn't Yoke's"), "{r}: {e}");
        }
    }
}
