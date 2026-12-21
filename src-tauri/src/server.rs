//! The server a person chose in Settings instead of yoke.is: its address and the sign-in it
//! announced, as the person confirmed them, in `server.json`. Each change is a line in
//! `server-changes.jsonl`, and Undo puts back the choice before the last one.

use crate::store::{read_json, write_json};
use serde::{Deserialize, Serialize};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// A server and the sign-in (Clerk issuer and the Mac's client id) the person confirmed for it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub address: String,
    pub issuer: String,
    pub client_id: String,
}

/// One line of `server-changes.jsonl`: `None` is yoke.is.
#[derive(Serialize, Deserialize)]
struct Change {
    at: u64,
    from: Option<Choice>,
    to: Option<Choice>,
}

pub const NOT_SECURE: &str =
    "Use an address that starts with https:// (http:// works only for localhost or 127.0.0.1).";

/// Whether `s` is an https address, or an http one on this Mac.
fn secure(s: &str) -> bool {
    tauri::Url::parse(s.trim()).is_ok_and(|u| match (u.scheme(), u.host_str()) {
        ("https", Some(_)) => true,
        ("http", Some(host)) => host == "localhost" || host == "127.0.0.1",
        _ => false,
    })
}

/// A server address as Yoke keeps it: scheme, host and port, from a secure address with no
/// path, query or user name in it.
pub fn address(s: &str) -> Result<String, String> {
    let u = tauri::Url::parse(s.trim()).map_err(|_| NOT_SECURE.to_string())?;
    let bare = u.username().is_empty()
        && u.password().is_none()
        && u.path() == "/"
        && u.query().is_none()
        && u.fragment().is_none();
    if !secure(s) || !bare {
        return Err(NOT_SECURE.into());
    }
    let a = u.origin().ascii_serialization();
    if crate::relay::KNOWN_RELAYS.contains(&a.as_str()) {
        return Err("That's Yoke's own server: choose Use yoke.is instead.".into());
    }
    Ok(a)
}

/// What `address`'s health answer says its sign-in is.
fn announced_in(
    address: &str,
    health: &serde_json::Value,
    yokes_issuer: impl Fn(&str) -> bool,
) -> Result<Choice, String> {
    let sign_in = &health["sign_in"];
    let (true, Some(issuer), Some(client_id)) = (
        health["service"] == "yoke-relay",
        sign_in["issuer"].as_str(),
        sign_in["client_id"].as_str(),
    ) else {
        return Err(format!(
            "{address} doesn't say how to sign in to it, so Yoke can't use it."
        ));
    };
    let c = Choice {
        address: address.into(),
        issuer: issuer.trim_end_matches('/').into(),
        client_id: client_id.into(),
    };
    check(&c, yokes_issuer)?;
    Ok(c)
}

/// Whether `c` is a choice Yoke may use, by the rules a server is set up with: a secure bare
/// address, a secure issuer that isn't Yoke's own and a client id. Every choice is checked
/// with it: one being set up, one read back from `server.json` and one Undo puts back.
fn check(c: &Choice, yokes_issuer: impl Fn(&str) -> bool) -> Result<(), String> {
    let address = &c.address;
    if self::address(address).as_ref() != Ok(address) {
        return Err(NOT_SECURE.into());
    }
    if !secure(&c.issuer) || c.client_id.is_empty() {
        return Err(format!(
            "{address} doesn't say how to sign in to it, so Yoke can't use it."
        ));
    }
    if yokes_issuer(&c.issuer) {
        return Err(format!(
            "{address} asks for Yoke's own sign-in, which Yoke sends only to yoke.is."
        ));
    }
    Ok(())
}

/// Asks the server at `s` (`GET /api/health`) how to sign in to it.
pub fn announced(s: &str) -> Result<Choice, String> {
    let address = address(s)?;
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .redirects(0)
        .build();
    let health = agent
        .get(&format!("{address}/api/health"))
        .call()
        .ok()
        .and_then(|r| r.into_json::<serde_json::Value>().ok())
        .ok_or_else(|| {
            format!("Yoke couldn't reach {address}. Check the address, then try again.")
        })?;
    announced_in(&address, &health, crate::auth::yokes_issuer)
}

fn file(dir: &Path) -> PathBuf {
    dir.join("server.json")
}

/// The saved choice in `dir`, or why it can't be used: one that can't be read, or that fails
/// the checks a server is set up with, is never used.
pub fn saved_in(dir: &Path) -> Result<Option<Choice>, String> {
    let c = read_json::<Choice>(&file(dir))
        .map_err(|_| "Yoke's saved server setting can't be read".to_string())?;
    match c {
        Some(c) => check(&c, crate::auth::yokes_issuer)
            .map(|_| Some(c))
            .map_err(|e| format!("Yoke's saved server setting can't be used ({e})")),
        None => Ok(None),
    }
}

/// The saved choice in `dir`; none means yoke.is, as does one `saved_in` refuses, which
/// Settings names (`problem`).
pub fn chosen_in(dir: &Path) -> Option<Choice> {
    saved_in(dir).unwrap_or_else(|e| {
        eprintln!("yoke: {e}; using yoke.is");
        None
    })
}

/// What Settings says when the saved choice can't be used.
pub fn problem(dir: &Path) -> Option<String> {
    saved_in(dir)
        .err()
        .map(|e| format!("{e}, so Yoke is using yoke.is. Choose your server again."))
}

/// The server chosen in Settings, if any. Tests never read the app's own folder: a test
/// chooses one for its own thread (`CHOSEN_HERE`).
pub fn chosen() -> Option<Choice> {
    #[cfg(test)]
    return CHOSEN_HERE.with(|c| c.borrow().clone());
    #[cfg(not(test))]
    chosen_in(&crate::store::Store::default_dir())
}

#[cfg(test)]
thread_local! {
    pub static CHOSEN_HERE: std::cell::RefCell<Option<Choice>> = const { std::cell::RefCell::new(None) };
}

/// The chosen server, unless `YOKE_RELAY` names the one to use.
pub fn active() -> Option<Choice> {
    std::env::var_os("YOKE_RELAY")
        .is_none()
        .then(chosen)
        .flatten()
}

/// Saves `to` (`None` for yoke.is) and logs the change; gives back what was chosen before.
pub fn choose(dir: &Path, to: Option<Choice>, at: u64) -> std::io::Result<Option<Choice>> {
    if let Some(c) = &to {
        check(c, crate::auth::yokes_issuer).map_err(std::io::Error::other)?;
    }
    let from = chosen_in(dir);
    save(dir, to.as_ref())?;
    // A change that can't be logged is taken back, so the log, and Undo, match what is saved.
    let change = Change {
        at,
        from: from.clone(),
        to,
    };
    if let Err(e) = log(dir, &change) {
        let _ = save(dir, from.as_ref());
        return Err(e);
    }
    Ok(from)
}

fn save(dir: &Path, choice: Option<&Choice>) -> std::io::Result<()> {
    match choice {
        Some(c) => write_json(&file(dir), c),
        None => match std::fs::remove_file(file(dir)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        },
    }
}

fn log(dir: &Path, change: &Change) -> std::io::Result<()> {
    let line = serde_json::to_string(change).map_err(std::io::Error::other)?;
    std::fs::create_dir_all(dir)?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("server-changes.jsonl"))
        .and_then(|mut f| writeln!(f, "{line}"))
}

/// Puts back what the last change replaced, logged as a change of its own.
pub fn undo(dir: &Path, at: u64) -> std::io::Result<Option<Choice>> {
    let log = std::fs::read_to_string(dir.join("server-changes.jsonl")).unwrap_or_default();
    let last = log
        .lines()
        .filter_map(|l| serde_json::from_str::<Change>(l).ok())
        .next_back();
    let Some(last) = last else {
        return Ok(chosen_in(dir));
    };
    choose(dir, last.from.clone(), at)?;
    Ok(last.from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_secure_address_is_kept_and_only_its_origin() {
        assert_eq!(
            address(" https://My.Server/ ").unwrap(),
            "https://my.server"
        );
        assert_eq!(
            address("https://my.server:8443").unwrap(),
            "https://my.server:8443"
        );
        assert_eq!(
            address("http://localhost:8787").unwrap(),
            "http://localhost:8787"
        );
        assert_eq!(
            address("http://127.0.0.1:8787/").unwrap(),
            "http://127.0.0.1:8787"
        );
        for refused in [
            "http://my.server",
            "http://localhost.my.server",
            "http://127.0.0.2",
            "ftp://my.server",
            "https://my.server/relay",
            "https://me@my.server",
            "https://my.server/?x=1",
            "my.server",
        ] {
            assert_eq!(address(refused), Err(NOT_SECURE.into()), "{refused}");
        }
        assert!(address("https://yoke.is/").is_err());
    }

    #[test]
    fn a_servers_sign_in_is_what_its_health_names_and_must_be_secure() {
        let health = |issuer: &str| {
            json!({"service": "yoke-relay", "protocol": 2,
                   "sign_in": {"issuer": issuer, "client_id": "mac_1"}})
        };
        let yokes = |i: &str| i == "https://clerk.yoke.is";
        assert_eq!(
            announced_in(
                "https://my.server",
                &health("https://clerk.my.server/"),
                yokes
            ),
            Ok(Choice {
                address: "https://my.server".into(),
                issuer: "https://clerk.my.server".into(),
                client_id: "mac_1".into(),
            })
        );
        let refused =
            |h: serde_json::Value| announced_in("https://my.server", &h, yokes).unwrap_err();
        assert!(refused(health("http://clerk.my.server")).contains("doesn't say how to sign in"));
        assert!(refused(json!({"service": "yoke-relay"})).contains("doesn't say how to sign in"));
        let other = json!({"service": "x", "sign_in": {"issuer": "https://c.x", "client_id": "m"}});
        assert!(refused(other).contains("doesn't say how to sign in"));
        // A server can't have a Yoke sign-in's tokens sent to it by naming Yoke's issuer.
        assert!(refused(health("https://clerk.yoke.is")).contains("Yoke's own sign-in"));
    }

    fn mine(n: u8) -> Choice {
        Choice {
            address: format!("https://s{n}.example"),
            issuer: format!("https://clerk.s{n}.example"),
            client_id: "mac".into(),
        }
    }

    #[test]
    fn each_change_is_logged_and_undo_puts_back_the_one_before() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(chosen_in(d.path()), None);
        assert_eq!(choose(d.path(), Some(mine(1)), 1).unwrap(), None);
        assert_eq!(choose(d.path(), Some(mine(2)), 2).unwrap(), Some(mine(1)));
        assert_eq!(chosen_in(d.path()), Some(mine(2)));

        assert_eq!(undo(d.path(), 3).unwrap(), Some(mine(1)));
        assert_eq!(chosen_in(d.path()), Some(mine(1)));
        assert_eq!(choose(d.path(), None, 4).unwrap(), Some(mine(1)));
        assert!(!file(d.path()).exists(), "yoke.is is no file");
        assert_eq!(undo(d.path(), 5).unwrap(), Some(mine(1)));
        assert_eq!(chosen_in(d.path()), Some(mine(1)));

        let log = std::fs::read_to_string(d.path().join("server-changes.jsonl")).unwrap();
        assert_eq!(log.lines().count(), 5);
    }

    #[test]
    fn a_saved_or_restored_choice_is_checked_as_one_being_set_up_is() {
        let d = tempfile::tempdir().unwrap();
        let plain = Choice {
            address: "http://s1.example".into(),
            ..mine(1)
        };
        let open_issuer = Choice {
            issuer: "http://clerk.s1.example".into(),
            ..mine(1)
        };
        for bad in [&plain, &open_issuer] {
            write_json(&file(d.path()), bad).unwrap();
            assert_eq!(chosen_in(d.path()), None, "{bad:?} was used");
            assert!(problem(d.path()).unwrap().contains("can't be used"));
        }
        std::fs::write(file(d.path()), "{").unwrap();
        assert!(problem(d.path()).unwrap().contains("can't be read"));
        std::fs::remove_file(file(d.path())).unwrap();
        assert_eq!(problem(d.path()), None);

        assert!(choose(d.path(), Some(plain.clone()), 1).is_err());
        assert!(!file(d.path()).exists());
        // An Undo that would put back a choice that no longer passes is refused.
        choose(d.path(), Some(mine(2)), 2).unwrap();
        let change = Change {
            at: 3,
            from: Some(plain),
            to: Some(mine(2)),
        };
        log(d.path(), &change).unwrap();
        assert!(undo(d.path(), 4).is_err());
        assert_eq!(chosen_in(d.path()), Some(mine(2)));
        let yokes = |i: &str| i == "https://clerk.s1.example";
        assert!(check(&mine(1), yokes)
            .unwrap_err()
            .contains("Yoke's own sign-in"));
    }

    #[test]
    fn a_change_that_cant_be_logged_isnt_made() {
        let d = tempfile::tempdir().unwrap();
        let fresh = d.path().join("not-yet");
        assert_eq!(choose(&fresh, Some(mine(1)), 1).unwrap(), None);
        std::fs::remove_file(fresh.join("server-changes.jsonl")).unwrap();
        std::fs::create_dir(fresh.join("server-changes.jsonl")).unwrap();
        assert!(choose(&fresh, Some(mine(2)), 2).is_err());
        assert_eq!(chosen_in(&fresh), Some(mine(1)));
        assert!(choose(&fresh, None, 3).is_err());
        assert_eq!(chosen_in(&fresh), Some(mine(1)));
    }
}
