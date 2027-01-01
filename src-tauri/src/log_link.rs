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
const UNREACHABLE: &str = "Couldn't confirm whether yoke.is made the link. Delete the unconfirmed upload to remove any stored copy.";
const UNCHECKED: &str = "Couldn't check your sign-in, so no link was made. Try again.";
const NO_SIGN_IN: &str = "This copy of Yoke can't sign in, and making a link takes a Yoke account.";
const STOPPED: &str = "Everything was stopped, so no link was made.";
const NOT_ALLOWED: &str = "This Yoke account can't make log links.";
/// The limit is the account's, so the links may have been made on another Mac.
const TOO_MANY: &str =
    "Your account has as many live log links as it can have. Delete one, or wait for one to expire, then try again.";
const FULL: &str = "yoke.is has no room for more log links right now. Try again later.";
const OFF: &str = "yoke.is isn't making log links right now. You can still paste the copied logs.";
const LOCAL: &str =
    "Couldn't save the link on this Mac. Delete the unconfirmed upload to remove any stored copy.";
const UNREADABLE: &str =
    "Couldn't read this Mac's list of log links, so no link was made: the links in it could no longer be deleted.";

#[derive(Serialize, Deserialize, Clone)]
struct Saved {
    url: String,
    delete_token: String,
    expires_at: String,
    made_at: u64,
    #[serde(default)]
    pending: bool,
}

/// A live link, as the dialog shows it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct LinkView {
    pub url: String,
    pub expires_at: String,
    pub pending: bool,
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

    fn forget(&self, url: &str) -> std::io::Result<()> {
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.load()?;
        links.retain(|l| l.url != url);
        self.save(&links)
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
            .filter(|l| l.pending || l.made_at + KEEP_SECS > now())
            .collect();
        links.sort_by_key(|l| std::cmp::Reverse(l.made_at));
        Ok(links
            .into_iter()
            .map(|l| LinkView {
                url: l.url,
                expires_at: l.expires_at,
                pending: l.pending,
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
        // Serialize only file updates: a list must never wait on the network.
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.load().map_err(|_| UNREADABLE.to_string())?;
        let mut bytes = [0; 24];
        getrandom::getrandom(&mut bytes)
            .map_err(|_| "Couldn't prepare a log link on this Mac.".to_string())?;
        let delete_token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let delete_hash = format!(
            "{:x}",
            Sha256::digest(format!("yoke-logs-delete:{delete_token}"))
        );
        let pending_url = format!("{}/api/log-uploads?pending={delete_hash}", self.site);
        let pending = Saved {
            url: pending_url.clone(),
            delete_token: delete_token.clone(),
            expires_at: String::new(),
            made_at: now(),
            pending: true,
        };
        links.push(pending.clone());
        // Persist before POST, including across a crash or an unreadable response.
        self.save(&links).map_err(|_| {
            "Couldn't save the delete token on this Mac, so nothing was uploaded.".to_string()
        })?;
        drop(_held);
        if !may_send() {
            let _ = self.forget(&pending_url);
            return Err(STOPPED.into());
        }
        let answer = ureq::post(&format!("{}/api/log-uploads", self.site))
            .timeout(std::time::Duration::from_secs(20))
            .set("authorization", &format!("Bearer {token}"))
            .send_json(serde_json::json!({ "text": text, "delete_hash": delete_hash }));
        let v: serde_json::Value = match answer {
            Ok(res) => res.into_json().map_err(|_| UNREACHABLE.to_string())?,
            Err(ureq::Error::Status(code, res)) => {
                let error = res
                    .into_json::<serde_json::Value>()
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_string));
                let why: String = match (code, error.as_deref()) {
                    (401, _) => SIGNED_OUT.into(),
                    (403, Some("account_not_allowed")) => NOT_ALLOWED.into(),
                    (429, Some("too_many_links")) => TOO_MANY.into(),
                    (503, Some("links_full")) => FULL.into(),
                    (503, Some("not_available_yet")) => OFF.into(),
                    (429, _) => "yoke.is is busy. Try again in a minute.".into(),
                    (413, _) => "These logs are too long for a link.".into(),
                    _ => "yoke.is didn't make the link. Try again.".into(),
                };
                if matches!(
                    (code, error.as_deref()),
                    (400 | 401 | 403, Some(_))
                        | (413, Some("too_large"))
                        | (429, Some("too_many_links" | "rate_limited"))
                        | (503, Some("not_available_yet" | "links_full"))
                        | (409, Some("upload_cancelled"))
                ) {
                    let _ = self.forget(&pending_url);
                    return Err(why);
                }
                return Err(UNREACHABLE.into());
            }
            Err(_) => return Err(UNREACHABLE.into()),
        };
        let field = |k: &str| v[k].as_str().map(str::to_string);
        let (Some(url), Some(expires_at)) = (field("url"), field("expires_at")) else {
            return Err(UNREACHABLE.into());
        };
        let link = Saved {
            url,
            delete_token,
            expires_at,
            made_at: now(),
            pending: false,
        };
        // Only a link on the site it was made at is kept, so Delete never sends its token elsewhere.
        if !link.url.starts_with(&format!("{}/logs/", self.site)) {
            return Err(UNREACHABLE.into());
        }
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let mut links = self.load().map_err(|_| LOCAL.to_string())?;
        if !links.iter().any(|l| l.url == pending_url) {
            return Err("This upload was deleted while its answer was on the way.".into());
        }
        links.retain(|l| l.url != pending_url);
        links.push(link.clone());
        if self.save(&links).is_err() {
            // The already-persisted pending entry still permits deletion by its own token.
            return Err(LOCAL.into());
        }
        self.log("made", &link, "Delete link");
        Ok(LinkView {
            url: link.url,
            expires_at: link.expires_at,
            pending: false,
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
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let link = self
            .load()
            .map_err(|_| "Couldn't read this Mac's list of log links.".to_string())?
            .into_iter()
            .find(|l| l.url == url)
            .ok_or_else(|| "This Mac has no such log link.".to_string())?;
        drop(_held);
        let how = self.delete_remote(&link)?;
        let _ = self.forget(url);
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
        site_at(TcpListener::bind("127.0.0.1:0").unwrap(), answers)
    }

    /// As `site`, on `listener` (bound earlier, so answers can name the site's own links).
    fn site_at(
        listener: TcpListener,
        answers: Vec<(u16, String)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        site_hook(listener, answers, |_| {})
    }

    fn site_hook(
        listener: TcpListener,
        answers: Vec<(u16, String)>,
        mut before_answer: impl FnMut(&str) + Send + 'static,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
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
                let request = head + &String::from_utf8(sent).unwrap();
                before_answer(&request);
                seen.push(request);
                let mut stream = stream;
                if status == 0 {
                    continue; // The site stored the upload but its answer was lost.
                }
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
        let (base, server) = site_at(
            listener,
            vec![(200, made(&base)), (200, "Deleted.\n".into())],
        );
        let links = LogLinks::at(d.path().to_path_buf(), &base);
        let copy = "Yoke 1\nmac\n\nyoke: project-1 said \"[quoted]\"";
        links.copy(|| Ok(copy.into())).unwrap();
        let link = links.make(ann, || true).unwrap();
        assert_eq!(link.url, format!("{base}/logs/{}", "a".repeat(48)));
        assert_eq!(links.list().unwrap(), std::slice::from_ref(&link));
        let saved = std::fs::read_to_string(d.path().join(FILE)).unwrap();
        let kept: Vec<Saved> = serde_json::from_str(&saved).unwrap();
        let token = &kept[0].delete_token;
        assert_eq!(token.len(), 48, "the client-kept delete token is kept");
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
        assert!(!log.contains(token), "{log}");
        assert_eq!(links.delete(&link.url).unwrap(), Deleted::Deleted);
        assert!(links.list().unwrap().is_empty());
        assert!(!std::fs::read_to_string(d.path().join(FILE))
            .unwrap()
            .contains(token));
        let seen = server.join().unwrap();
        let sent: serde_json::Value =
            serde_json::from_str(seen[0].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert!(seen[0].starts_with("POST /api/log-uploads "), "{}", seen[0]);
        assert_eq!(
            sent,
            serde_json::json!({ "text": copy, "delete_hash": format!("{:x}", Sha256::digest(format!("yoke-logs-delete:{token}"))) }),
            "exactly the copy and the hash, never the delete token"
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
                .contains(&format!("authorization: bearer {token}")),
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
        let (base, server) = site_at(
            listener,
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
        assert!(links.list().unwrap()[0].pending);
        server.join().unwrap();
    }

    #[test]
    fn a_link_that_cannot_save_its_delete_capability_sends_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let links = LogLinks::at(d.path().to_path_buf(), &base);
        links.copy(|| Ok("Yoke 1".into())).unwrap();
        std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = links.make(ann, || true);
        std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            result.unwrap_err(),
            "Couldn't save the delete token on this Mac, so nothing was uploaded."
        );
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        assert!(links.list().unwrap().is_empty());
    }

    #[test]
    fn a_link_whose_answer_cannot_be_saved_keeps_its_pending_delete_capability() {
        use std::os::unix::fs::PermissionsExt;
        for answer in [200, 404, 500] {
            let d = tempfile::tempdir().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let dir = d.path().to_path_buf();
            let (base, server) = site_hook(
                listener,
                vec![(200, made(&base)), (answer, "An answer.\n".into())],
                move |request| {
                    if request.starts_with("POST ") {
                        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500))
                            .unwrap();
                    }
                },
            );
            let links = LogLinks::at(d.path().to_path_buf(), &base);
            links.copy(|| Ok("Yoke 1".into())).unwrap();
            let result = links.make(ann, || true);
            std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(result.unwrap_err(), LOCAL);
            let pending = links.list().unwrap();
            assert_eq!(pending.len(), 1);
            assert!(pending[0].pending);
            let result = links.delete(&pending[0].url);
            if answer == 500 {
                assert!(result.is_err());
                assert_eq!(links.list().unwrap(), pending);
            } else {
                assert_eq!(
                    result.unwrap(),
                    if answer == 404 {
                        Deleted::AlreadyGone
                    } else {
                        Deleted::Deleted
                    }
                );
                assert!(links.list().unwrap().is_empty());
            }
            assert!(server.join().unwrap()[1].starts_with("DELETE /api/log-uploads?pending="));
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
    fn a_lost_or_unreadable_answer_keeps_a_delete_capability_across_restart() {
        for answer in [
            (0, String::new()),
            (200, "not JSON".into()),
            (503, r#"{"error":"unavailable"}"#.into()),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (base, server) = site(vec![answer, (200, "Deleted.\n".into())]);
            let links = LogLinks::at(d.path().to_path_buf(), &base);
            links.copy(|| Ok("cleaned logs".into())).unwrap();
            assert_eq!(links.make(ann, || true).unwrap_err(), UNREACHABLE);
            let pending = links.list().unwrap();
            assert_eq!(pending.len(), 1);
            assert!(pending[0].pending);
            let kept: Vec<Saved> =
                serde_json::from_slice(&std::fs::read(d.path().join(FILE)).unwrap()).unwrap();
            let token = &kept[0].delete_token;
            let hash = format!("{:x}", Sha256::digest(format!("yoke-logs-delete:{token}")));
            let restarted = LogLinks::at(d.path().to_path_buf(), &base);
            assert_eq!(restarted.delete(&pending[0].url).unwrap(), Deleted::Deleted);
            assert!(restarted.list().unwrap().is_empty());
            let requests = server.join().unwrap();
            assert_eq!(requests.len(), 2);
            let sent: serde_json::Value =
                serde_json::from_str(requests[0].split("\r\n\r\n").nth(1).unwrap()).unwrap();
            assert_eq!(
                sent,
                serde_json::json!({ "text": "cleaned logs", "delete_hash": hash })
            );
            assert!(requests[1].starts_with("DELETE /api/log-uploads?pending="));
            assert!(requests[1]
                .to_ascii_lowercase()
                .contains(&format!("authorization: bearer {token}")));
        }
    }

    #[test]
    fn listing_does_not_wait_on_an_upload_and_its_late_answer_cannot_restore_a_deleted_entry() {
        use std::sync::{mpsc, Arc};
        let d = tempfile::tempdir().unwrap();
        let port = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", port.local_addr().unwrap());
        let (posted, saw_post) = mpsc::channel();
        let (resume, continued) = mpsc::channel();
        let (base, server) = site_hook(port, vec![(200, made(&base))], move |_| {
            posted.send(()).unwrap();
            continued.recv().unwrap();
        });
        let links = Arc::new(LogLinks::at(d.path().to_path_buf(), &base));
        links.copy(|| Ok("cleaned logs".into())).unwrap();
        let upload = Arc::clone(&links);
        let made = std::thread::spawn(move || upload.make(ann, || true));
        saw_post.recv().unwrap();
        let (listed, got_list) = mpsc::channel();
        let listing = Arc::clone(&links);
        let read = std::thread::spawn(move || listed.send(listing.list()).unwrap());
        let pending = got_list.recv_timeout(std::time::Duration::from_secs(10));
        if pending.is_ok() {
            // The remote cancellation is tested against SQLite in the website suite. Here the
            // pending entry is removed as delete() does after that cancellation succeeds.
            let _held = links.saved.lock().unwrap();
            links.save(&[]).unwrap();
        }
        resume.send(()).unwrap();
        read.join().unwrap();
        let result = made.join().unwrap();
        server.join().unwrap();
        let pending = pending.expect("listing waited on the network").unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].pending);
        assert!(result.unwrap_err().contains("was deleted"));
        assert!(links.list().unwrap().is_empty());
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
        // A Stop after the delete capability is saved still precedes the POST.
        let polls = std::cell::Cell::new(0);
        assert_eq!(
            links
                .make(ann, || {
                    polls.set(polls.get() + 1);
                    polls.get() == 1
                })
                .unwrap_err(),
            STOPPED
        );
        assert!(links.list().unwrap().is_empty());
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
            pending: false,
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
