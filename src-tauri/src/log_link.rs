//! Log links: the text Copy logs last put on the clipboard, behind a secret link on yoke.is that a
//! coding agent can read with a plain GET. Only the person's press of "Make a secret link" uploads,
//! and it uploads exactly the cleaned text the last copy produced; with no such text (no copy yet,
//! or the last cleaning failed) nothing is sent. yoke.is keeps the text encrypted under a key made
//! from the link, serves it as plain text marked noindex, and drops it after 7 days; Delete link
//! removes it sooner. Making one takes the person's Yoke sign-in, and yoke.is keeps which account
//! made it. The link and the token that deletes it stay on this Mac in `log-links.json`
//! (0600); each link made or deleted is a line in `log-links.jsonl`, never with the link or token.

use crate::auth::{AuthError, SIGNED_OUT};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// Where the links are made, and the start of every link it hands back.
pub const SITE: &str = "https://yoke.is";
const FILE: &str = "log-links.json";
const LOG: &str = "log-links.jsonl";
/// How long yoke.is keeps a link, as it says it does.
const KEEP_SECS: u64 = 7 * 86_400;

const NOTHING_COPIED: &str = "Copy the logs first: a link holds only what was copied.";
const UNREACHABLE: &str = "Couldn't reach yoke.is, so no link was made. Try again.";
const UNCHECKED: &str = "Couldn't check your sign-in, so no link was made. Try again.";
const NO_SIGN_IN: &str = "This copy of Yoke can't sign in, and making a link takes a Yoke account.";
const STOPPED: &str = "Everything was stopped, so no link was made.";
const NOT_ALLOWED: &str = "This Yoke account can't make log links.";
/// The limit is the account's, so the links may have been made on another Mac.
const TOO_MANY: &str =
    "Your account has as many live log links as it can have. Delete one, or wait for one to expire, then try again.";
const FULL: &str = "yoke.is has no room for more log links right now. Try again later.";
const OFF: &str = "yoke.is isn't making log links right now. You can still paste the copied logs.";
const LOCAL: &str = "Couldn't save the link on this Mac, so it was deleted again.";
const LOCAL_LIVE: &str =
    "Couldn't save the link on this Mac, and couldn't delete it from yoke.is either. No one has the link, and it stops working in 7 days.";
const UNREADABLE: &str =
    "Couldn't read this Mac's list of log links, so no link was made: the links in it could no longer be deleted.";

#[derive(Serialize, Deserialize, Clone)]
struct Saved {
    url: String,
    delete_token: String,
    expires_at: String,
    made_at: u64,
}

/// A live link, as the dialog shows it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct LinkView {
    pub url: String,
    pub expires_at: String,
}

/// How a delete ended.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Deleted {
    /// yoke.is deleted it.
    Deleted,
    /// yoke.is had nothing at that link any more (it expired, or was deleted elsewhere).
    AlreadyGone,
}

pub struct LogLinks {
    dir: PathBuf,
    site: String,
    /// The text the last copy put on the clipboard, with the number of the copy that made it;
    /// None before a copy, while one cleans, and after a failed one.
    copied: Mutex<(u64, Option<String>)>,
    saved: Mutex<()>,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// A short name for a link in the log, from which the link can't be found.
fn short(url: &str) -> String {
    let digest = Sha256::digest(url.as_bytes());
    digest[..6].iter().map(|b| format!("{b:02x}")).collect()
}

impl LogLinks {
    pub fn new(dir: PathBuf) -> Self {
        Self::at(dir, SITE)
    }

    fn at(dir: PathBuf, site: &str) -> Self {
        Self {
            dir,
            site: site.trim_end_matches('/').to_string(),
            copied: Mutex::new((0, None)),
            saved: Mutex::new(()),
        }
    }

    /// Run one Copy logs: `clean` makes the text. Until it is done no link can be made, a failed
    /// one leaves none to make, and a copy that ends after a newer one started is not kept, so a
    /// link only ever holds the text the dialog shows.
    pub fn copy(&self, clean: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
        let mine = {
            let mut c = self.copied.lock().unwrap_or_else(|e| e.into_inner());
            *c = (c.0 + 1, None);
            c.0
        };
        let text = clean()?;
        let mut c = self.copied.lock().unwrap_or_else(|e| e.into_inner());
        if c.0 == mine {
            c.1 = Some(text.clone());
        }
        Ok(text)
    }

    /// The links kept here; a file that exists but can't be read is an error, never an empty list.
    fn load(&self) -> std::io::Result<Vec<Saved>> {
        match std::fs::read(self.dir.join(FILE)) {
            Ok(b) => serde_json::from_slice(&b).map_err(std::io::Error::other),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    fn save(&self, links: &[Saved]) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let value = serde_json::to_value(links).map_err(std::io::Error::other)?;
        crate::setup::write_private(&self.dir.join(FILE), &value)
    }

    fn log(&self, action: &str, link: &Saved, undo: &str) {
        let line = serde_json::json!({
            "at": now(),
            "action": action,
            "link": short(&link.url),
            "expires_at": link.expires_at,
            "undo": undo,
        });
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join(LOG))
        {
            let _ = writeln!(f, "{line}");
        }
    }

    /// The links still live, newest first; an error when the list can't be read, so the dialog
    /// never shows "no links" over links that are live.
    pub fn list(&self) -> Result<Vec<LinkView>, String> {
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let mut links: Vec<Saved> = self
            .load()
            .map_err(|_| "Couldn't read this Mac's list of log links.".to_string())?
            .into_iter()
            .filter(|l| l.made_at + KEEP_SECS > now())
            .collect();
        links.sort_by_key(|l| std::cmp::Reverse(l.made_at));
        Ok(links
            .into_iter()
            .map(|l| LinkView {
                url: l.url,
                expires_at: l.expires_at,
            })
            .collect())
    }

    /// Upload exactly the text the last copy produced, as the person `sign_in` gives the site's
    /// token for, and keep the link and its delete token. With no sign-in, or one yoke.is refuses, the error
    /// is `auth::SIGNED_OUT`, which the window answers with the Sign in step. Renewing the sign-in
    /// can take seconds, so `may_send` is asked after it: a Stop pressed meanwhile sends nothing.
    pub fn make(
        &self,
        sign_in: impl FnOnce(&str) -> Result<String, AuthError>,
        may_send: impl Fn() -> bool,
    ) -> Result<LinkView, String> {
        let text = self
            .copied
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .1
            .clone()
            .ok_or_else(|| NOTHING_COPIED.to_string())?;
        self.load().map_err(|_| UNREADABLE.to_string())?;
        let token = sign_in(&self.site).map_err(|e| match e {
            AuthError::SignedOut => SIGNED_OUT.to_string(),
            AuthError::NotConfigured(_) => NO_SIGN_IN.to_string(),
            AuthError::NotCovered(_) => e.to_string(),
            _ => UNCHECKED.to_string(),
        })?;
        if !may_send() {
            return Err(STOPPED.into());
        }
        let answer = ureq::post(&format!("{}/api/logs", self.site))
            .timeout(std::time::Duration::from_secs(20))
            .set("authorization", &format!("Bearer {token}"))
            .send_json(serde_json::json!({ "text": text }));
        let v: serde_json::Value = match answer {
            Ok(res) => res.into_json().map_err(|_| UNREACHABLE.to_string())?,
            Err(ureq::Error::Status(code, res)) => {
                let error = res
                    .into_json::<serde_json::Value>()
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_string));
                return Err(match (code, error.as_deref()) {
                    (401, _) => SIGNED_OUT.into(),
                    (403, Some("account_not_allowed")) => NOT_ALLOWED.into(),
                    (429, Some("too_many_links")) => TOO_MANY.into(),
                    (503, Some("links_full")) => FULL.into(),
                    (503, Some("not_available_yet")) => OFF.into(),
                    (429, _) => "yoke.is is busy. Try again in a minute.".into(),
                    (413, _) => "These logs are too long for a link.".into(),
                    _ => "yoke.is didn't make the link. Try again.".into(),
                });
            }
            Err(_) => return Err(UNREACHABLE.into()),
        };
        let field = |k: &str| v[k].as_str().map(str::to_string);
        let (Some(url), Some(delete_token), Some(expires_at)) =
            (field("url"), field("delete_token"), field("expires_at"))
        else {
            return Err("yoke.is didn't make the link. Try again.".into());
        };
        let link = Saved {
            url,
            delete_token,
            expires_at,
            made_at: now(),
        };
        // Only a link on the site it was made at is kept, so Delete never sends its token elsewhere.
        if !link.url.starts_with(&format!("{}/logs/", self.site)) {
            return Err("yoke.is didn't make the link. Try again.".into());
        }
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let kept = self.load().and_then(|mut links| {
            links.push(link.clone());
            self.save(&links)
        });
        if kept.is_err() {
            // A link that can't be kept can't be deleted later, so it goes now.
            return Err(match self.delete_remote(&link) {
                Ok(_) => LOCAL.into(),
                Err(_) => LOCAL_LIVE.into(),
            });
        }
        self.log("made", &link, "Delete link");
        Ok(LinkView {
            url: link.url,
            expires_at: link.expires_at,
        })
    }

    fn delete_remote(&self, link: &Saved) -> Result<Deleted, String> {
        match ureq::delete(&link.url)
            .timeout(std::time::Duration::from_secs(20))
            .set("authorization", &format!("Bearer {}", link.delete_token))
            .call()
        {
            Ok(_) => Ok(Deleted::Deleted),
            Err(ureq::Error::Status(404, _)) => Ok(Deleted::AlreadyGone),
            Err(_) => Err("Couldn't reach yoke.is, so the link still works. Try again.".into()),
        }
    }

    /// Delete the link at `url` on yoke.is, then forget it here.
    pub fn delete(&self, url: &str) -> Result<Deleted, String> {
        let link = self
            .load()
            .map_err(|_| "Couldn't read this Mac's list of log links.".to_string())?
            .into_iter()
            .find(|l| l.url == url)
            .ok_or_else(|| "This Mac has no such log link.".to_string())?;
        let how = self.delete_remote(&link)?;
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(links) = self.load() {
            let left: Vec<Saved> = links.into_iter().filter(|l| l.url != url).collect();
            let _ = self.save(&left);
        }
        self.log("deleted", &link, "");
        Ok(how)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;

    fn ann(_: &str) -> Result<String, AuthError> {
        Ok("ann-token".into())
    }

    /// A stand-in for yoke.is: answers each request in turn with the next (status, body), and
    /// hands back what it was sent.
    fn site(answers: Vec<(u16, String)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        site_at("http://127.0.0.1:0", answers)
    }

    /// As `site`, at `base` (a port picked earlier, so answers can name the site's own links).
    fn site_at(
        base: &str,
        answers: Vec<(u16, String)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind(base.trim_start_matches("http://")).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        // one-shot: the test's stand-in site, ended once it answered its requests
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in answers {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = n.trim().parse().unwrap();
                    }
                    head.push_str(&line);
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                }
                let mut sent = vec![0; length];
                reader.read_exact(&mut sent).unwrap();
                seen.push(head + &String::from_utf8(sent).unwrap());
                let mut stream = stream;
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
            seen
        });
        (base, handle)
    }

    fn made(base: &str) -> String {
        format!(
            r#"{{"ok":true,"url":"{base}/logs/{}","delete_token":"{}","expires_at":"2026-12-28T00:00:00.000Z"}}"#,
            "a".repeat(48),
            "b".repeat(48)
        )
    }

    #[test]
    fn nothing_uploads_before_a_copy_or_after_a_failed_one() {
        let d = tempfile::tempdir().unwrap();
        // Nothing listens here: a request would fail as unreachable, not as nothing copied.
        let links = LogLinks::at(d.path().to_path_buf(), "http://127.0.0.1:9");
        assert_eq!(links.make(ann, || true).unwrap_err(), NOTHING_COPIED);
        links.copy(|| Ok("Yoke 1\nyoke: ok".into())).unwrap();
        links.copy(|| Err("Couldn't clean".into())).unwrap_err();
        assert_eq!(links.make(ann, || true).unwrap_err(), NOTHING_COPIED);
        assert!(!d.path().join(FILE).exists() && !d.path().join(LOG).exists());
    }

    #[test]
    fn a_link_holds_exactly_the_copy_and_deletes_with_its_own_token() {
        let d = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let (base, server) = site_at(&base, vec![(200, made(&base)), (200, "Deleted.\n".into())]);
        let links = LogLinks::at(d.path().to_path_buf(), &base);
        let copy = "Yoke 1\nmac\n\nyoke: project-1 said \"[quoted]\"";
        links.copy(|| Ok(copy.into())).unwrap();
        let link = links.make(ann, || true).unwrap();
        assert_eq!(link.url, format!("{base}/logs/{}", "a".repeat(48)));
        assert_eq!(links.list().unwrap(), std::slice::from_ref(&link));
        let saved = std::fs::read_to_string(d.path().join(FILE)).unwrap();
        assert!(saved.contains(&"b".repeat(48)), "the delete token is kept");
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(d.path().join(FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        let log = std::fs::read_to_string(d.path().join(LOG)).unwrap();
        assert!(
            !log.contains("/logs/") && !log.contains(&"a".repeat(48)),
            "{log}"
        );
        assert!(!log.contains(&"b".repeat(48)), "{log}");
        assert_eq!(links.delete(&link.url).unwrap(), Deleted::Deleted);
        assert!(links.list().unwrap().is_empty());
        assert!(!std::fs::read_to_string(d.path().join(FILE))
            .unwrap()
            .contains(&"b".repeat(48)));
        let seen = server.join().unwrap();
        let sent: serde_json::Value =
            serde_json::from_str(seen[0].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert!(seen[0].starts_with("POST /api/logs "), "{}", seen[0]);
        assert_eq!(
            sent,
            serde_json::json!({ "text": copy }),
            "exactly the copy, nothing else"
        );
        let head = |i: usize| seen[i].to_ascii_lowercase();
        assert!(
            head(0).contains("authorization: bearer ann-token\r\n"),
            "{}",
            seen[0]
        );
        assert!(!head(1).contains("ann-token"), "{}", seen[1]);
        assert!(
            !saved.contains("ann-token") && !log.contains("ann-token"),
            "the sign-in is kept nowhere"
        );
        assert!(
            seen[1].starts_with(&format!("DELETE /logs/{} ", "a".repeat(48))),
            "{}",
            seen[1]
        );
        assert!(
            seen[1]
                .to_ascii_lowercase()
                .contains(&format!("authorization: bearer {}", "b".repeat(48))),
            "{}",
            seen[1]
        );
        assert_eq!(
            log.lines().count() + 1,
            std::fs::read_to_string(d.path().join(LOG))
                .unwrap()
                .lines()
                .count()
        );
    }

    #[test]
    fn a_link_already_gone_is_forgotten_and_one_on_another_site_is_not_kept() {
        let d = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let (base, server) = site_at(
            &base,
            vec![
                (200, made(&base)),
                (404, "No logs here.\n".into()),
                (200, made("https://elsewhere.example")),
            ],
        );
        let links = LogLinks::at(d.path().to_path_buf(), &base);
        links.copy(|| Ok("Yoke 1".into())).unwrap();
        let link = links.make(ann, || true).unwrap();
        assert_eq!(links.delete(&link.url).unwrap(), Deleted::AlreadyGone);
        assert!(links.list().unwrap().is_empty());
        assert!(links.make(ann, || true).is_err());
        assert!(links.list().unwrap().is_empty());
        server.join().unwrap();
    }

    #[test]
    fn a_link_this_mac_cant_save_is_said_to_be_deleted_only_when_it_was() {
        use std::os::unix::fs::PermissionsExt;
        for (answer, said) in [(200, LOCAL), (404, LOCAL), (500, LOCAL_LIVE)] {
            let d = tempfile::tempdir().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            drop(listener);
            let (base, server) = site_at(
                &base,
                vec![(200, made(&base)), (answer, "An answer.\n".into())],
            );
            let links = LogLinks::at(d.path().to_path_buf(), &base);
            links.copy(|| Ok("Yoke 1".into())).unwrap();
            let allow = |mode| {
                std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(mode)).unwrap()
            };
            allow(0o500);
            let error = links.make(ann, || true).unwrap_err();
            allow(0o700);
            assert_eq!(error, said, "a delete answered {answer}");
            assert!(server.join().unwrap()[1].starts_with("DELETE "));
            assert!(links.list().unwrap().is_empty());
        }
    }

    #[test]
    fn a_refused_link_says_why_and_keeps_nothing() {
        let d = tempfile::tempdir().unwrap();
        let cases = [
            (401, "sign_in_required", SIGNED_OUT),
            (403, "account_not_allowed", NOT_ALLOWED),
            (429, "too_many_links", TOO_MANY),
            (
                429,
                "rate_limited",
                "yoke.is is busy. Try again in a minute.",
            ),
            (413, "too_large", "These logs are too long for a link."),
            (503, "links_full", FULL),
            (503, "not_available_yet", OFF),
            (
                503,
                "unavailable",
                "yoke.is didn't make the link. Try again.",
            ),
        ];
        let answers = cases.map(|(code, e, _)| (code, format!(r#"{{"ok":false,"error":"{e}"}}"#)));
        let (base, server) = site(answers.to_vec());
        let links = LogLinks::at(d.path().to_path_buf(), &base);
        links.copy(|| Ok("Yoke 1".into())).unwrap();
        for (_, error, says) in cases {
            assert_eq!(links.make(ann, || true).unwrap_err(), says, "{error}");
        }
        assert!(links.list().unwrap().is_empty() && !d.path().join(LOG).exists());
        server.join().unwrap();
    }

    #[test]
    fn without_a_sign_in_nothing_is_sent() {
        let d = tempfile::tempdir().unwrap();
        // Nothing listens here: a request would fail as unreachable.
        let links = LogLinks::at(d.path().to_path_buf(), "http://127.0.0.1:9");
        // With nothing copied, the sign-in isn't even asked for.
        assert_eq!(
            links.make(|_| panic!("asked"), || true).unwrap_err(),
            NOTHING_COPIED
        );
        links.copy(|| Ok("Yoke 1".into())).unwrap();
        for (why, says) in [
            (AuthError::SignedOut, SIGNED_OUT),
            (AuthError::NotConfigured("no client id".into()), NO_SIGN_IN),
            (AuthError::Failed("offline".into()), UNCHECKED),
        ] {
            assert_eq!(links.make(|_| Err(why), || true).unwrap_err(), says);
        }
        // The token asked for is the site's own, and a sign-in that isn't for it says so.
        let refused = links.make(|site| Err(AuthError::NotCovered(site.into())), || true);
        let said = refused.unwrap_err();
        assert!(
            said.starts_with("This Mac's sign-in isn't for http://127.0.0.1:9, "),
            "{said}"
        );
        // A Stop pressed while the sign-in is renewed.
        let running = std::cell::Cell::new(true);
        let renewed = |site: &str| {
            running.set(false);
            ann(site)
        };
        assert_eq!(links.make(renewed, || running.get()).unwrap_err(), STOPPED);
    }

    #[test]
    fn a_link_past_its_week_is_not_listed() {
        let d = tempfile::tempdir().unwrap();
        let links = LogLinks::at(d.path().to_path_buf(), "http://127.0.0.1:9");
        let old = Saved {
            url: "http://127.0.0.1:9/logs/x".into(),
            delete_token: "t".into(),
            expires_at: "2026-01-08T00:00:00.000Z".into(),
            made_at: now() - KEEP_SECS - 1,
        };
        links.save(&[old]).unwrap();
        assert!(links.list().unwrap().is_empty());
    }

    #[test]
    fn a_copy_that_ends_after_a_newer_one_is_not_what_a_link_holds() {
        let d = tempfile::tempdir().unwrap();
        let links = LogLinks::at(d.path().to_path_buf(), "http://127.0.0.1:9");
        let newer = |l: &LogLinks| l.copy(|| Ok("B".into())).unwrap();
        // A starts, B starts and ends, then A ends.
        links.copy(|| Ok(newer(&links).replace('B', "A"))).unwrap();
        assert_eq!(links.copied.lock().unwrap().1.as_deref(), Some("B"));
        // While a copy cleans, there is nothing to make a link of.
        links
            .copy(|| {
                assert_eq!(links.make(ann, || true).unwrap_err(), NOTHING_COPIED);
                Ok("C".into())
            })
            .unwrap();
    }

    #[test]
    fn a_list_that_cant_be_read_makes_no_link_and_keeps_its_tokens() {
        let d = tempfile::tempdir().unwrap();
        // Nothing listens here: a request would fail as unreachable, not as unreadable.
        let links = LogLinks::at(d.path().to_path_buf(), "http://127.0.0.1:9");
        std::fs::write(
            d.path().join(FILE),
            "[{\"url\":\"x\",\"delete_token\":\"OLDTOKEN\"}] garbage",
        )
        .unwrap();
        links.copy(|| Ok("Yoke 1".into())).unwrap();
        assert_eq!(links.make(ann, || true).unwrap_err(), UNREADABLE);
        assert!(std::fs::read_to_string(d.path().join(FILE))
            .unwrap()
            .contains("OLDTOKEN"));
        assert_eq!(
            links.list().unwrap_err(),
            "Couldn't read this Mac's list of log links."
        );
    }
}
