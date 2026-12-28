//! The Builder Index account: the username reports are filed under and the API key that
//! authorizes them.
//!
//! The username sits in `config.json` beside the on/off switch. The key lives only in the
//! macOS login Keychain: it is never written to a file or a log, and never handed back to the
//! page, which only learns whether one is saved.
//!
//! Reporting may go ahead only when all four hold, checked in this order: the switch is on, the
//! person consented, a username is set, and a key is saved. Consent is recorded at the moment
//! the person completes that set themselves (turning the switch on with both saved, or saving
//! them while it is on), so a switch ticked before the account fields existed counts for
//! nothing on its own. Turning the switch off clears the consent; "Turn off and forget" also
//! deletes the key and the username.

use crate::store::Config;

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "is.yoke.app.builder-index";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "api-key";

/// Longest username accepted; the server files rows under it in a URL path.
const MAX_USERNAME: usize = 64;
/// Longest key accepted; anything longer is a paste of something else.
const MAX_KEY: usize = 512;

/// Where the API key is kept. The Keychain in the app; `tests::Fake` in tests, so no test
/// ever touches the person's Keychain.
pub trait Keys {
    /// Whether a key is saved, without reading it.
    fn exists(&self) -> Result<bool, String>;
    /// The saved key, for the reporter's request header only.
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, key: &str) -> Result<(), String>;
    /// Delete the key; there being none is not an error.
    fn delete(&self) -> Result<(), String>;
}

pub struct Keychain;

#[cfg(target_os = "macos")]
impl Keys for Keychain {
    fn exists(&self) -> Result<bool, String> {
        crate::keychain::exists(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
            .map_err(|code| format!("The Keychain couldn't be read ({code})."))
    }
    fn get(&self) -> Result<Option<String>, String> {
        match crate::keychain::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(Some(b)) => String::from_utf8(b)
                .map(Some)
                .map_err(|_| "The saved Builder Index key isn't text.".into()),
            Ok(None) => Ok(None),
            Err(code) => Err(format!("The Keychain couldn't be read ({code}).")),
        }
    }
    fn set(&self, key: &str) -> Result<(), String> {
        crate::keychain::set(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, key.as_bytes())
            .map_err(|code| format!("The key couldn't be saved in the Keychain ({code})."))
    }
    fn delete(&self) -> Result<(), String> {
        crate::keychain::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
            .map_err(|code| format!("The key couldn't be deleted from the Keychain ({code})."))
    }
}

#[cfg(not(target_os = "macos"))]
impl Keys for Keychain {
    fn exists(&self) -> Result<bool, String> {
        Ok(false)
    }
    fn get(&self) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str) -> Result<(), String> {
        Err("Builder Index keys need the macOS Keychain.".into())
    }
    fn delete(&self) -> Result<(), String> {
        Ok(())
    }
}

/// The username as it will be saved: trimmed, letters, digits, `-`, `_` and `.` only.
pub fn check_username(username: &str) -> Result<String, String> {
    let u = username.trim();
    if u.is_empty() {
        return Err("Enter your Builder Index username.".into());
    }
    if u.chars().count() > MAX_USERNAME
        || !u
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(format!(
            "A Builder Index username is up to {MAX_USERNAME} letters, digits, dashes, underscores or dots."
        ));
    }
    Ok(u.to_string())
}

/// The key as it will be saved: trimmed, and fit to send as a request header (visible ASCII,
/// no spaces). The message never repeats the key.
pub fn check_key(key: &str) -> Result<String, String> {
    let k = key.trim();
    if k.is_empty() {
        return Err("Enter your Builder Index API key.".into());
    }
    if k.len() > MAX_KEY || !k.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(
            "That doesn't look like a Builder Index API key: check what you pasted.".into(),
        );
    }
    Ok(k.to_string())
}

/// Why reporting may not go ahead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Skip {
    Off,
    NoConsent,
    NoUsername,
    NoKey,
}

impl Skip {
    pub fn as_str(self) -> &'static str {
        match self {
            Skip::Off => "The Builder Index report is off.",
            Skip::NoConsent => "Turn the switch off and on again to start reporting.",
            Skip::NoUsername => "Add your Builder Index username to start reporting.",
            Skip::NoKey => "Add your Builder Index API key to start reporting.",
        }
    }
}

/// The whole gate, in order: the switch first, so a Mac that never opted in says so instead of
/// asking for an account it will never use.
pub fn gate(on: bool, consented: bool, has_username: bool, has_key: bool) -> Result<(), Skip> {
    if !on {
        return Err(Skip::Off);
    }
    if !consented {
        return Err(Skip::NoConsent);
    }
    if !has_username {
        return Err(Skip::NoUsername);
    }
    if !has_key {
        return Err(Skip::NoKey);
    }
    Ok(())
}

fn has_username(config: &Config) -> bool {
    config
        .builder_index_username
        .as_deref()
        .is_some_and(|u| !u.trim().is_empty())
}

/// Whether reporting may go ahead now. The Keychain is asked last, and only when everything
/// else already holds, so a Mac that never opted in never reaches it. A Keychain that can't be
/// read counts as no key.
pub fn ready(config: &Config, keys: &dyn Keys) -> Result<(), Skip> {
    gate(
        config.builder_index,
        config.builder_index_consented_at.is_some(),
        has_username(config),
        true,
    )?;
    gate(true, true, true, keys.exists().unwrap_or(false))
}

/// The disclosure Settings shows now: each report covers the last 7 days, and the first one
/// stored for this Mac the last 180. Consent given under it is recorded with this number.
pub const CONSENT_TERMS: u32 = 1;

/// Record consent when the switch is on and both account fields are set, the moment the
/// person's own action completes that set. Returns whether it changed `config`.
pub fn record_consent(config: &mut Config, has_key: bool, now: i64) -> bool {
    if config.builder_index
        && has_username(config)
        && has_key
        && config.builder_index_consented_at.is_none()
    {
        config.builder_index_consented_at = Some(now);
        config.builder_index_consent_terms = Some(CONSENT_TERMS);
        return true;
    }
    false
}

/// Save `username` (already checked) and record consent if this save completes the set. A
/// different username dates its consent from this save, never from the one before.
pub fn save_username(config: &mut Config, username: String, has_key: bool, now: i64) {
    if config.builder_index_username.as_deref() != Some(username.as_str()) {
        config.builder_index_consented_at = None;
        config.builder_index_consent_terms = None;
        config.builder_index_client_id = None;
    }
    config.builder_index_username = Some(username);
    record_consent(config, has_key, now);
}

/// What Settings shows: the username, and whether a key is saved, never the key itself. The
/// Keychain is asked only once the person has started (the switch on or a username saved).
pub fn view(config: &Config, keys: &dyn Keys) -> (Option<String>, bool, Option<&'static str>) {
    let asked = if config.builder_index || has_username(config) {
        keys.exists()
    } else {
        Ok(false)
    };
    let Ok(has_key) = asked else {
        let waiting = config
            .builder_index
            .then_some("Yoke couldn't read the Keychain to check your Builder Index API key.");
        return (config.builder_index_username.clone(), false, waiting);
    };
    let waiting = match gate(
        config.builder_index,
        config.builder_index_consented_at.is_some(),
        has_username(config),
        has_key,
    ) {
        Ok(()) | Err(Skip::Off) => None,
        Err(skip) => Some(skip.as_str()),
    };
    (config.builder_index_username.clone(), has_key, waiting)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::Mutex;

    /// A key store in memory. `broken` makes every call fail, like a locked Keychain.
    #[derive(Default)]
    pub struct Fake {
        pub key: Mutex<Option<String>>,
        pub broken: bool,
    }

    impl Keys for Fake {
        fn exists(&self) -> Result<bool, String> {
            if self.broken {
                return Err("The Keychain couldn't be read (-25308).".into());
            }
            Ok(self.key.lock().unwrap().is_some())
        }
        fn get(&self) -> Result<Option<String>, String> {
            if self.broken {
                return Err("The Keychain couldn't be read (-25308).".into());
            }
            Ok(self.key.lock().unwrap().clone())
        }
        fn set(&self, key: &str) -> Result<(), String> {
            if self.broken {
                return Err("The key couldn't be saved in the Keychain (-25308).".into());
            }
            *self.key.lock().unwrap() = Some(key.to_string());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            if self.broken {
                return Err("The key couldn't be deleted from the Keychain (-25308).".into());
            }
            *self.key.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn the_gate_needs_all_four_and_names_the_first_missing() {
        assert_eq!(gate(true, true, true, true), Ok(()));
        for on in [false, true] {
            for consented in [false, true] {
                for username in [false, true] {
                    for key in [false, true] {
                        let got = gate(on, consented, username, key);
                        let want = if !on {
                            Err(Skip::Off)
                        } else if !consented {
                            Err(Skip::NoConsent)
                        } else if !username {
                            Err(Skip::NoUsername)
                        } else if !key {
                            Err(Skip::NoKey)
                        } else {
                            Ok(())
                        };
                        assert_eq!(got, want, "{on} {consented} {username} {key}");
                    }
                }
            }
        }
    }

    #[test]
    fn ready_reads_the_config_and_asks_the_keychain_last() {
        let keys = Fake::default();
        let mut c = Config::default();
        assert_eq!(ready(&c, &keys), Err(Skip::Off));
        c.builder_index = true;
        assert_eq!(ready(&c, &keys), Err(Skip::NoConsent));
        c.builder_index_consented_at = Some(1);
        assert_eq!(ready(&c, &keys), Err(Skip::NoUsername));
        c.builder_index_username = Some("   ".into());
        assert_eq!(
            ready(&c, &keys),
            Err(Skip::NoUsername),
            "blank isn't a username"
        );
        c.builder_index_username = Some("ada".into());
        assert_eq!(ready(&c, &keys), Err(Skip::NoKey));
        keys.set("bi_fake_key").unwrap();
        assert_eq!(ready(&c, &keys), Ok(()));

        // A Keychain that can't be read is no key, and is never reached while the switch is off.
        let broken = Fake {
            broken: true,
            ..Fake::default()
        };
        assert_eq!(ready(&c, &broken), Err(Skip::NoKey));
        c.builder_index = false;
        assert_eq!(ready(&c, &broken), Err(Skip::Off));
    }

    #[test]
    fn consent_is_recorded_only_once_the_switch_and_both_fields_are_set() {
        let mut c = Config::default();
        assert!(!record_consent(&mut c, true, 5), "switch off");
        c.builder_index = true;
        assert!(!record_consent(&mut c, true, 5), "no username");
        c.builder_index_username = Some("ada".into());
        assert!(!record_consent(&mut c, false, 5), "no key");
        assert!(record_consent(&mut c, true, 5));
        assert_eq!(c.builder_index_consented_at, Some(5));
        assert_eq!(
            c.builder_index_consent_terms,
            Some(1),
            "under the 180-day wording"
        );
        assert!(!record_consent(&mut c, true, 9), "kept, not moved");
        assert_eq!(c.builder_index_consented_at, Some(5));
        // Consent saved before the wording was recorded isn't moved onto it.
        c.builder_index_consent_terms = None;
        assert!(!record_consent(&mut c, true, 9));
        assert_eq!(c.builder_index_consent_terms, None);
    }

    #[test]
    fn a_new_username_dates_its_consent_from_its_own_save() {
        let mut c = Config {
            builder_index: true,
            ..Config::default()
        };
        save_username(&mut c, "ada".into(), true, 5);
        assert_eq!(c.builder_index_consented_at, Some(5));
        save_username(&mut c, "ada".into(), true, 9);
        assert_eq!(c.builder_index_consented_at, Some(5), "same username: kept");
        c.builder_index_client_id = Some("pinned-for-ada".into());
        save_username(&mut c, "ada".into(), true, 10);
        assert_eq!(
            c.builder_index_client_id.as_deref(),
            Some("pinned-for-ada"),
            "same username keeps its id"
        );
        save_username(&mut c, "lin".into(), true, 12);
        assert_eq!(c.builder_index_username.as_deref(), Some("lin"));
        assert_eq!(c.builder_index_consented_at, Some(12));
        assert_eq!(
            c.builder_index_client_id, None,
            "a new username gets a new id"
        );
        // Switch off: a new username carries no consent at all.
        c.builder_index = false;
        save_username(&mut c, "grace".into(), true, 20);
        assert_eq!(c.builder_index_consented_at, None);
        assert_eq!(c.builder_index_consent_terms, None);
    }

    #[test]
    fn usernames_and_keys_are_checked_without_echoing_the_key() {
        assert_eq!(
            check_username("  ada-l.ovelace_1 ").unwrap(),
            "ada-l.ovelace_1"
        );
        assert!(check_username("   ").is_err());
        assert!(check_username("ada lovelace").is_err());
        assert!(check_username("ada/../x").is_err());
        assert!(check_username(&"a".repeat(MAX_USERNAME + 1)).is_err());
        assert!(check_username(&"a".repeat(MAX_USERNAME)).is_ok());

        assert_eq!(check_key("  bi_fake_key\n").unwrap(), "bi_fake_key");
        assert!(check_key("").is_err());
        for bad in ["bi_fake key", "bi_fake\u{e9}", "bi_fake\r\nX-Evil: 1"] {
            let e = check_key(bad).unwrap_err();
            assert!(!e.contains("bi_fake"), "the message repeats the key: {e}");
        }
        assert!(check_key(&"k".repeat(MAX_KEY + 1)).is_err());
    }

    #[test]
    fn the_view_shows_the_username_and_whether_a_key_is_saved_never_the_key() {
        let keys = Fake::default();
        keys.set("bi_fake_secret").unwrap();
        let c = Config {
            builder_index: true,
            builder_index_username: Some("ada".into()),
            ..Config::default()
        };
        let (username, has_key, waiting) = view(&c, &keys);
        assert_eq!(username.as_deref(), Some("ada"));
        assert!(has_key);
        assert_eq!(waiting, Some(Skip::NoConsent.as_str()));
        assert_eq!(view(&Config::default(), &keys).2, None, "off says nothing");
    }

    #[test]
    fn the_view_says_when_the_keychain_cant_be_read_and_leaves_it_alone_until_started() {
        let broken = Fake {
            broken: true,
            ..Fake::default()
        };
        // Never started: the Keychain isn't asked, so neither a broken one nor a leftover key shows.
        assert_eq!(view(&Config::default(), &broken), (None, false, None));
        let leftover = Fake::default();
        leftover.set("bi_fake_leftover").unwrap();
        assert_eq!(view(&Config::default(), &leftover), (None, false, None));
        let c = Config {
            builder_index: true,
            builder_index_consented_at: Some(1),
            builder_index_username: Some("ada".into()),
            ..Config::default()
        };
        assert_eq!(
            view(&c, &broken).2,
            Some("Yoke couldn't read the Keychain to check your Builder Index API key.")
        );
    }
}
