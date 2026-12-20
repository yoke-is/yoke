//! Each signed-in Claude account's monthly spend cap: the `extra_usage` that Claude Code's
//! `/usage` screen reads from `GET api.anthropic.com/api/oauth/usage` with the account's own
//! sign-in. Status-line readings ([`crate::accounts`]) carry only the 5-hour and weekly windows, so
//! without this a spend cap shows nowhere until it stops every agent on the account.
//!
//! The access token comes from the login Keychain through `/usr/bin/security`, which Claude Code
//! (and Yoke, for an account signed in from Add agent) filed it with, so reading it never prompts.
//! It lives only in this call: never logged, stored, shown or put in an error. An expired token
//! isn't refreshed, since a refresh would rotate the refresh token out from under Claude Code; the
//! reading is unknown until Claude Code refreshes it. Each account is asked at most once every
//! [`POLL_SECS`], whether the last ask worked or not, and never while global Stop is on.

use crate::accounts::{Account, AccountView};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// The fewest seconds between two asks for one account.
pub const POLL_SECS: i64 = 5 * 60;
/// A reading older than this is unknown rather than shown as current.
const STALE_SECS: i64 = 3 * POLL_SECS;
const URL: &str = "https://api.anthropic.com/api/oauth/usage";

/// An account's monthly spend as the banner and Settings show it.
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct Spend {
    /// Share of the monthly cap used, 0–100; `None` when the last ask failed or said something
    /// Yoke doesn't recognize.
    pub used_percent: Option<f64>,
    /// Unix seconds of the ask the reading came from.
    pub as_of: i64,
}

/// What one ask found.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Reading {
    /// A cap is on, and this share of it is used.
    Used(f64),
    /// The account has no monthly spend cap, so there is nothing to warn about.
    NoCap,
    Unknown,
}

/// The `extra_usage` of a `/api/oauth/usage` reply: credits over the limit when both are there.
/// Any other shape is unknown, including a bare `utilization`, which isn't known to be a percent.
pub fn parse(v: &Value) -> Reading {
    let x = &v["extra_usage"];
    match x["is_enabled"].as_bool() {
        Some(false) => return Reading::NoCap,
        Some(true) => {}
        None => return Reading::Unknown,
    }
    match (x["used_credits"].as_f64(), x["monthly_limit"].as_f64()) {
        (Some(used), Some(limit)) if limit > 0.0 && used >= 0.0 => {
            Reading::Used(used / limit * 100.0)
        }
        _ => Reading::Unknown,
    }
}

/// Claude Code's Keychain service for a login folder: its own login's when `dir` is empty, else
/// suffixed with the first 8 hex digits of the SHA-256 of the folder exactly as Claude Code was
/// given it.
pub fn claude_service(dir: &str) -> String {
    use sha2::{Digest, Sha256};
    if dir.is_empty() {
        return "Claude Code-credentials".into();
    }
    let hex: String = Sha256::digest(dir.as_bytes())
        .iter()
        .take(4)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("Claude Code-credentials-{hex}")
}

/// The access token in Claude Code's credentials JSON, when it hasn't expired at `now_ms`.
pub fn live_token(creds: &str, now_ms: i64) -> Option<String> {
    let v: Value = serde_json::from_str(creds).ok()?;
    let o = &v["claudeAiOauth"];
    let expires = o["expiresAt"].as_i64()?;
    (expires > now_ms)
        .then(|| o["accessToken"].as_str().map(str::to_string))
        .flatten()
}

fn keychain(service: &str, account: Option<&str>) -> Option<String> {
    let mut c = Command::new("/usr/bin/security");
    c.args(["find-generic-password", "-s", service]);
    if let Some(a) = account {
        c.args(["-a", a]);
    }
    let out = c.arg("-w").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8(out.stdout).ok()?;
    let s = s.trim_end_matches('\n');
    (!s.is_empty()).then(|| s.to_string())
}

/// The account's own token: the one Yoke filed for an Add agent sign-in, else the live access
/// token of Claude Code's login in its folder.
fn token(acc: &Account, now_ms: i64) -> Option<String> {
    if acc.keychain {
        return keychain(crate::account_launch::SERVICE, Some(&acc.id));
    }
    live_token(&keychain(&claude_service(&acc.dir), None)?, now_ms)
}

/// One ask. Every failure is unknown; the error itself is dropped, so nothing can carry the token.
fn ask(token: &str) -> Reading {
    let reply = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .build()
        .get(URL)
        .set("Authorization", &format!("Bearer {token}"))
        .set("anthropic-beta", "oauth-2025-04-20")
        .set("Accept", "application/json")
        .call();
    match reply.ok().and_then(|r| r.into_json::<Value>().ok()) {
        Some(v) => parse(&v),
        None => Reading::Unknown,
    }
}

/// One ask: when, what it found, and the Claude account (`accountUuid`) the login was signed in
/// to then.
type Asked = (i64, Reading, Option<String>);

/// The last ask per account id.
#[derive(Default)]
pub struct Cache(Mutex<HashMap<String, Asked>>);

impl Cache {
    /// The account's reading at `now`, asking `fetch` only when the last ask is [`POLL_SECS`]
    /// old or there was none, and only when `may_ask`. `who` is the Claude account the login is
    /// signed in to now: a reading asked under another one (this Mac's login after `claude
    /// /login` as someone else) is that account's spend, so it is dropped.
    pub fn reading(
        &self,
        id: &str,
        who: Option<&str>,
        now: i64,
        may_ask: bool,
        fetch: impl FnOnce() -> Reading,
    ) -> Option<Spend> {
        let (due, who) = {
            let mut m = self.0.lock().unwrap_or_else(|e| e.into_inner());
            let last_who = m.get(id).and_then(|(_, _, w)| w.clone());
            if who.is_some() && last_who.is_some() && last_who.as_deref() != who {
                m.remove(id);
            }
            // An account that can't be read just now (its file mid-rewrite) is taken to be the last.
            let who = who.map(str::to_string).or(last_who);
            let due = may_ask && m.get(id).is_none_or(|(at, _, _)| now - at >= POLL_SECS);
            if due {
                // Claimed before the ask, so a second list meanwhile doesn't ask again.
                let last = m.get(id).map_or(Reading::Unknown, |(_, r, _)| *r);
                m.insert(id.to_string(), (now, last, who.clone()));
            }
            (due, who)
        };
        if due {
            let r = fetch();
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.to_string(), (now, r, who));
        }
        let m = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (at, r, _) = m.get(id)?.clone();
        let used_percent = match r {
            Reading::NoCap => return None,
            Reading::Used(p) if now - at <= STALE_SECS => Some(p),
            _ => None,
        };
        Some(Spend {
            used_percent,
            as_of: at,
        })
    }
}

fn cache() -> &'static Cache {
    static C: OnceLock<Cache> = OnceLock::new();
    C.get_or_init(Cache::default)
}

/// An account as Settings and the banner get it: its view and, for Claude, its monthly spend
/// (`None` when there is no cap or Yoke hasn't asked yet).
#[derive(Debug, Clone, Serialize)]
pub struct Listed {
    #[serde(flatten)]
    pub view: AccountView,
    pub spend: Option<Spend>,
}

/// Each account with its monthly spend, for signed-in Claude accounts; asks nothing while `stopped`.
pub fn annotate(views: Vec<AccountView>, stopped: bool) -> Vec<Listed> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let listed = views
        .into_iter()
        .map(|view| {
            let spend = (view.account.provider == "claude" && view.logged_in)
                .then(|| {
                    let acc = &view.account;
                    let who = crate::accounts::claude_account_id(acc);
                    cache().reading(&acc.id, who.as_deref(), now_ms / 1000, !stopped, || {
                        token(acc, now_ms).map_or(Reading::Unknown, |t| ask(&t))
                    })
                })
                .flatten();
            Listed { view, spend }
        })
        .collect();
    share_twins(listed)
}

/// This Mac's own Claude login and the saved account it is signed in to are one login, so one
/// cap: both get the saved account's reading, whose token always belongs to that login. The Mac's
/// own cached one can be from the login it had before, and none can't tell "no cap" from "not read".
fn share_twins(mut listed: Vec<Listed>) -> Vec<Listed> {
    let mac = listed.iter().position(|l| l.view.same_login_as.is_some());
    let saved = listed.iter().position(|l| l.view.mac_login);
    // Only once the saved account was read: a signed-out one isn't asked, and the Mac's login,
    // which then has its own card, keeps its own reading.
    if let (Some(m), Some(s)) = (mac, saved) {
        if listed[s].view.logged_in {
            listed[m].spend = listed[s].spend;
        }
    }
    listed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn this_macs_login_and_its_saved_account_share_the_saved_accounts_cap() {
        let view = |id: &str, mac: bool, saved: bool| {
            let mut v: AccountView = serde_json::from_value(json!({
                "id": id, "provider": "claude", "label": id, "dir": if mac { "" } else { "/a" },
                "expected_email": null,
            }))
            .map(|account| AccountView {
                account,
                logged_in: true,
                email: None,
                warning: None,
                meter: None,
                tap: false,
                pending: false,
                duplicate_of: None,
                same_login_as: None,
                mac_login: false,
                sign_in: None,
                token_ends: None,
            })
            .unwrap();
            v.same_login_as = mac.then(|| "personal".to_string());
            v.mac_login = saved;
            v
        };
        let at = |p: Option<f64>| {
            Some(Spend {
                used_percent: p,
                as_of: 1,
            })
        };
        let listed = |mac_spend, saved_spend| {
            share_twins(vec![
                Listed {
                    view: view("claude-default", true, false),
                    spend: mac_spend,
                },
                Listed {
                    view: view("personal", false, true),
                    spend: saved_spend,
                },
                Listed {
                    view: view("team", false, false),
                    spend: at(Some(10.0)),
                },
            ])
        };
        // The saved account's own reading, even a lower one or none: the Mac's cached reading
        // can be from the login it had before.
        for (mac, saved, want) in [
            (at(None), at(Some(95.0)), Some(95.0)),
            (at(Some(95.0)), at(Some(10.0)), Some(10.0)),
            (at(Some(95.0)), None, None),
            (at(Some(95.0)), at(None), None),
        ] {
            let l = listed(mac, saved);
            assert_eq!(l[0].spend.and_then(|s| s.used_percent), want);
            assert_eq!(l[1].spend.and_then(|s| s.used_percent), want);
            assert_eq!(
                l[2].spend.and_then(|s| s.used_percent),
                Some(10.0),
                "others keep theirs"
            );
        }
        // A signed-out saved account wasn't asked: the Mac's working login keeps its own reading.
        let mut l = vec![
            Listed {
                view: view("claude-default", true, false),
                spend: at(Some(95.0)),
            },
            Listed {
                view: view("personal", false, true),
                spend: None,
            },
        ];
        l[1].view.logged_in = false;
        let l = share_twins(l);
        assert_eq!(l[0].spend.and_then(|s| s.used_percent), Some(95.0));
    }

    #[test]
    fn reads_the_cap_from_credits_only_and_anything_else_is_unknown() {
        let v = json!({"extra_usage": {"is_enabled": true, "monthly_limit": 20000, "used_credits": 17000, "utilization": 1.0}});
        assert_eq!(parse(&v), Reading::Used(85.0));
        // Whether `utilization` is a percent or a 0-1 fraction is unconfirmed: a full cap could read as 1%.
        for u in [92.5, 1.0] {
            let v = json!({"extra_usage": {"is_enabled": true, "monthly_limit": null, "used_credits": null, "utilization": u}});
            assert_eq!(parse(&v), Reading::Unknown);
        }
        assert_eq!(
            parse(&json!({"extra_usage": {"is_enabled": false}})),
            Reading::NoCap
        );
        assert_eq!(
            parse(&json!({"extra_usage": {"is_enabled": true}})),
            Reading::Unknown
        );
        assert_eq!(
            parse(&json!({"five_hour": {"utilization": 3}})),
            Reading::Unknown
        );
        assert_eq!(
            parse(&json!({"error": {"type": "authentication_error"}})),
            Reading::Unknown
        );
    }

    #[test]
    fn names_claude_codes_keychain_item_by_the_folder_as_given() {
        assert_eq!(claude_service(""), "Claude Code-credentials");
        assert_eq!(
            claude_service("/tmp/acc"),
            "Claude Code-credentials-93d486db"
        );
        assert_ne!(claude_service("/tmp/acc"), claude_service("/tmp/acc/"));
    }

    #[test]
    fn uses_only_an_access_token_that_has_not_expired() {
        let creds = |exp: i64| {
            json!({"claudeAiOauth": {"accessToken": "at", "refreshToken": "rt", "expiresAt": exp}})
                .to_string()
        };
        assert_eq!(live_token(&creds(2_000), 1_000).as_deref(), Some("at"));
        assert_eq!(live_token(&creds(1_000), 1_000), None);
        assert_eq!(live_token("not json", 0), None);
    }

    #[test]
    fn asks_each_account_at_most_every_five_minutes_even_after_a_failure() {
        let c = Cache::default();
        let mut asks = 0;
        let mut fetch = |r: Reading| {
            asks += 1;
            r
        };
        assert_eq!(
            c.reading("a", None, 1_000, true, || fetch(Reading::Unknown)),
            Some(Spend {
                used_percent: None,
                as_of: 1_000
            })
        );
        assert_eq!(
            c.reading("a", None, 1_000 + POLL_SECS - 1, true, || fetch(
                Reading::Used(50.0)
            ))
            .unwrap()
            .used_percent,
            None
        );
        assert_eq!(
            c.reading("a", None, 1_000 + POLL_SECS, true, || fetch(Reading::Used(
                81.0
            )))
            .unwrap()
            .used_percent,
            Some(81.0)
        );
        assert_eq!(
            c.reading("b", None, 1_000, true, || fetch(Reading::NoCap)),
            None
        );
        assert_eq!(asks, 3);
    }

    #[test]
    fn a_reading_asked_under_another_claude_account_is_dropped() {
        let c = Cache::default();
        c.reading("claude-default", Some("acct-old"), 0, true, || {
            Reading::Used(95.0)
        });
        // The Mac signed in to another account: while stopped, nothing is asked and the old
        // account's spend isn't shown as this one's.
        assert_eq!(
            c.reading(
                "claude-default",
                Some("acct-new"),
                10,
                false,
                || unreachable!()
            ),
            None
        );
        // Asked again at once under the new account, though the old ask isn't five minutes old.
        let mut asked = false;
        let s = c.reading("claude-default", Some("acct-new"), 20, true, || {
            asked = true;
            Reading::Used(5.0)
        });
        assert!(asked);
        assert_eq!(s.unwrap().used_percent, Some(5.0));
        // Back on the old account: its earlier reading is gone too, so it is asked again.
        let s = c.reading("claude-default", Some("acct-old"), 30, true, || {
            Reading::Used(96.0)
        });
        assert_eq!(s.unwrap().used_percent, Some(96.0));
        // An account that can't be read for a moment is no switch: nothing is asked or dropped.
        for _ in 0..2 {
            for who in [None, Some("acct-old")] {
                let s = c.reading("claude-default", who, 40, true, || unreachable!());
                assert_eq!(s.unwrap().used_percent, Some(96.0));
            }
        }
    }

    #[test]
    fn asks_nothing_while_stopped_and_an_old_reading_goes_unknown() {
        let c = Cache::default();
        assert_eq!(c.reading("a", None, 0, false, || unreachable!()), None);
        c.reading("a", None, 0, true, || Reading::Used(90.0));
        assert_eq!(
            c.reading("a", None, STALE_SECS, false, || unreachable!())
                .unwrap()
                .used_percent,
            Some(90.0)
        );
        assert_eq!(
            c.reading("a", None, STALE_SECS + 1, false, || unreachable!())
                .unwrap()
                .used_percent,
            None
        );
    }
}
