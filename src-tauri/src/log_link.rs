//! Log links: the text Copy logs last put on the clipboard, behind a secret link on yoke.is that a
//! coding agent can read with a plain GET. Only the person's press of "Make a secret link" uploads,
//! and it uploads exactly the cleaned text the last copy produced; with no such text (no copy yet,
//! or the last cleaning failed) nothing is sent. yoke.is keeps the text encrypted under a key made
//! from the link, serves it as plain text marked noindex, and drops it after 7 days; Delete link
//! removes it sooner. The link and the token that deletes it stay on this Mac in `log-links.json`
//! (0600); each link made or deleted is a line in `log-links.jsonl`, never with the link or token.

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
const LOCAL: &str = "Couldn't save the link on this Mac, so it was deleted again.";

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
    /// The text the last copy put on the clipboard; None before a copy and after a failed one.
    copied: Mutex<Option<String>>,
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
            copied: Mutex::new(None),
            saved: Mutex::new(()),
        }
    }

    /// What the last copy put on the clipboard, or None when it failed.
    pub fn copied(&self, text: Option<&str>) {
        *self.copied.lock().unwrap_or_else(|e| e.into_inner()) = text.map(str::to_string);
    }

    fn load(&self) -> Vec<Saved> {
        std::fs::read(self.dir.join(FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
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

    /// The links still live, newest first.
    pub fn list(&self) -> Vec<LinkView> {
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let mut links: Vec<Saved> = self
            .load()
            .into_iter()
            .filter(|l| l.made_at + KEEP_SECS > now())
            .collect();
        links.sort_by_key(|l| std::cmp::Reverse(l.made_at));
        links
            .into_iter()
            .map(|l| LinkView {
                url: l.url,
                expires_at: l.expires_at,
            })
            .collect()
    }

    /// Upload exactly the text the last copy produced, and keep the link and its delete token.
    pub fn make(&self) -> Result<LinkView, String> {
        let text = self
            .copied
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| NOTHING_COPIED.to_string())?;
        let answer = ureq::post(&format!("{}/api/logs", self.site))
            .timeout(std::time::Duration::from_secs(20))
            .send_json(serde_json::json!({ "text": text }));
        let v: serde_json::Value = match answer {
            Ok(res) => res.into_json().map_err(|_| UNREACHABLE.to_string())?,
            Err(ureq::Error::Status(code, res)) => {
                let error = res
                    .into_json::<serde_json::Value>()
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_string));
                return Err(match (code, error.as_deref()) {
                    (429, Some("too_many_links")) => {
                        "You have 20 live log links. Delete one, then try again.".into()
                    }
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
        let mut links = self.load();
        links.push(link.clone());
        if self.save(&links).is_err() {
            // A link that can't be kept can't be deleted later, so it goes now.
            let _ = self.delete_remote(&link);
            return Err(LOCAL.into());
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
            .into_iter()
            .find(|l| l.url == url)
            .ok_or_else(|| "This Mac has no such log link.".to_string())?;
        let how = self.delete_remote(&link)?;
        let _held = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let left: Vec<Saved> = self.load().into_iter().filter(|l| l.url != url).collect();
        let _ = self.save(&left);
        self.log("deleted", &link, "");
        Ok(how)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;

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
        assert_eq!(links.make().unwrap_err(), NOTHING_COPIED);
        links.copied(Some("Yoke 1\nyoke: ok"));
        links.copied(None);
        assert_eq!(links.make().unwrap_err(), NOTHING_COPIED);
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
        links.copied(Some(copy));
        let link = links.make().unwrap();
        assert_eq!(link.url, format!("{base}/logs/{}", "a".repeat(48)));
        assert_eq!(links.list(), [link.clone()]);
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
        assert!(links.list().is_empty());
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
        links.copied(Some("Yoke 1"));
        let link = links.make().unwrap();
        assert_eq!(links.delete(&link.url).unwrap(), Deleted::AlreadyGone);
        assert!(links.list().is_empty());
        assert!(links.make().is_err());
        assert!(links.list().is_empty());
        server.join().unwrap();
    }

    #[test]
    fn a_refused_link_says_why_and_keeps_nothing() {
        let d = tempfile::tempdir().unwrap();
        let (base, server) = site(vec![(
            429,
            r#"{"ok":false,"error":"too_many_links"}"#.into(),
        )]);
        let links = LogLinks::at(d.path().to_path_buf(), &base);
        links.copied(Some("Yoke 1"));
        assert_eq!(
            links.make().unwrap_err(),
            "You have 20 live log links. Delete one, then try again."
        );
        assert!(links.list().is_empty() && !d.path().join(LOG).exists());
        server.join().unwrap();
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
        assert!(links.list().is_empty());
    }
}
