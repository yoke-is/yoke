//! Yoke's support on yoke.is: tickets the person makes from Help, and the customer success group
//! they can write to. A ticket made here belongs to the signed-in account (its access token goes
//! with the create), and its secret link's token is kept on this Mac in `support-tickets.json`
//! (0600), so the person can read and answer it later, signed in or not. The list of all their tickets
//! comes from yoke.is each time it is opened, and isn't kept. The server can read every
//! ticket; Help's panel says so. Every failure is told in fixed words: nothing yoke.is said is shown.
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Where support lives. Tickets are on the site, not on a room's relay.
pub const SITE: &str = "https://yoke.is";
const FILE: &str = "support-tickets.json";
/// yoke.is's own limit for one message.
pub const MESSAGE_MAX: usize = 8000;
const SUBJECT_MAX: usize = 80;
const READ_MAX_BYTES: u64 = 512 * 1024;

const SIGN_IN: &str = "Sign in to Yoke to make a ticket.";
const SIGN_IN_LIST: &str = "Sign in to Yoke to see your tickets.";
const SIGN_IN_AGAIN: &str =
    "yoke.is didn't accept your sign-in. Sign out, log in again, then try again.";
const UNREACHABLE: &str = "Yoke couldn't reach yoke.is. Check your connection and try again.";
const UNAVAILABLE: &str =
    "Support on yoke.is can't be reached right now. Try again in a few minutes.";
const FULL: &str = "yoke.is can't take reports right now. Email hello@yoke.is instead.";
const TOO_MANY: &str = "Too many messages. Wait a minute, then try again.";
const TOO_LONG: &str = "That message is too long. Shorten it and try again.";
const EMPTY: &str = "Write a message first.";
/// A 404 for a ticket's link: yoke.is gives the same one for a replaced link and a deleted ticket.
const LINK_DEAD: &str = "This ticket's link no longer works. If you replaced it, open the ticket \
                         from Your tickets on yoke.is.";
const NOT_HERE: &str = "Yoke doesn't have that ticket's link on this Mac any more.";
const FAILED: &str = "Yoke couldn't send that. Try again.";
const READ_FAILED: &str = "Yoke couldn't check for support's answer.";
const LIST_FAILED: &str = "Yoke couldn't read your tickets. Try again.";
const LIST_TOO_MANY: &str = "Too many tries. Wait a minute, then try again.";
const UNREADABLE: &str = "Yoke couldn't read the tickets saved on this Mac. Nothing was sent.";
/// yoke.is's own limit for a ticket's picture, as a data URL.
pub const PICTURE_MAX: usize = 400 * 1024;
const NOT_KEPT: &str = "Yoke made the ticket but couldn't save its link on this Mac.";

/// One member of the customer success group, as yoke.is names them: never an account id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Member {
    pub handle: String,
    pub name: String,
}

/// A ticket this Mac made, as kept in `support-tickets.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kept {
    pub number: u64,
    pub token: String,
    pub url: String,
    /// Always empty: it is the person's own words, which stay off the disk. Earlier versions kept
    /// it here, and can't read a ticket without one.
    #[serde(default)]
    pub subject: String,
    pub at: u64,
}

/// What the side panel draws. `url` is the secret link, so the window gets the token inside it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ticket {
    pub number: u64,
    pub subject: String,
    pub url: String,
    pub status: String,
    pub messages: Vec<Message>,
    /// Only on the answer to a create: yoke.is had no room for the picture and kept the rest.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub picture_dropped: bool,
}

/// What a new ticket says. `bug` and `picture` come with one made from a selected part of the window.
#[derive(Debug, Clone, Copy, Default)]
pub struct New<'a> {
    pub message: &'a str,
    pub bug: bool,
    /// The selection as the person saw it, a PNG or JPEG data URL.
    pub picture: Option<&'a str>,
}

impl<'a> From<&'a str> for New<'a> {
    fn from(message: &'a str) -> Self {
        New {
            message,
            ..New::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    /// "user" (the person) or "admin" (support).
    pub role: String,
    pub body: String,
    pub created_at: String,
}

/// One of the signed-in person's tickets, as yoke.is lists them: made here or anywhere else. `url`
/// is its secret link as it is now; none of these is kept on this Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Listed {
    pub number: u64,
    pub subject: String,
    pub status: String,
    pub updated_at: String,
    pub url: String,
    /// False for one made without signing in, to an address the account has verified.
    pub signed_in: bool,
}

/// The person's tickets, the latest change first. `more`: yoke.is has older ones it left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mine {
    pub tickets: Vec<Listed>,
    pub more: bool,
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        .redirects(0)
        .build()
}

/// A request to `path` on `base`, with the person's sign-in when there is one. Other pieces of
/// support (direct messages to the group) go through here too.
pub fn request(base: &str, method: &str, path: &str, token: Option<&str>) -> ureq::Request {
    let r = agent().request(method, &format!("{}{path}", base.trim_end_matches('/')));
    match token {
        Some(t) => r.set("Authorization", &format!("Bearer {t}")),
        None => r,
    }
}

/// The kind of a window error that says `message`: a ticket's dead link has its own, so the panel
/// stops offering that link; so has a ticket that was made but not kept, so it isn't made twice, and
/// what no one is signed in for, so it offers Sign in.
pub fn error_kind(message: &str) -> &'static str {
    match message {
        LINK_DEAD => "support-link",
        NOT_KEPT => "support-made",
        SIGN_IN | SIGN_IN_LIST => "auth",
        _ => "support",
    }
}

/// The answer's JSON, or the person's words for why there is none.
pub fn answer(r: Result<ureq::Response, ureq::Error>) -> Result<serde_json::Value, String> {
    match r {
        Ok(res) if res.status() == 200 => {
            serde_json::from_reader(std::io::Read::take(res.into_reader(), READ_MAX_BYTES))
                .map_err(|_| FAILED.into())
        }
        Ok(_) => Err(FAILED.into()),
        // What the server said is never shown: its status picks the words, and for a 503 whether it
        // gave the one code known here.
        Err(ureq::Error::Status(status, res)) => Err(match status {
            401 => SIGN_IN_AGAIN,
            404 => UNAVAILABLE,
            413 => TOO_LONG,
            429 => TOO_MANY,
            503 => {
                if says_full(res) {
                    FULL
                } else {
                    UNAVAILABLE
                }
            }
            _ => FAILED,
        }
        .into()),
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

/// Whether yoke.is refused a message because it has no room for more tickets, which trying again
/// doesn't change.
fn says_full(res: ureq::Response) -> bool {
    serde_json::from_reader(std::io::Read::take(res.into_reader(), READ_MAX_BYTES))
        .is_ok_and(|v: serde_json::Value| v["error"] == "tickets_full")
}

/// The ticket's subject: its first line, cut short.
pub fn subject_of(message: &str) -> String {
    let first = message
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("Support");
    let mut s: String = first.chars().take(SUBJECT_MAX).collect();
    if first.chars().count() > SUBJECT_MAX {
        s.push('…');
    }
    s
}

fn checked(message: &str) -> Result<&str, String> {
    let m = message.trim();
    if m.is_empty() {
        return Err(EMPTY.into());
    }
    if m.chars().count() > MESSAGE_MAX {
        return Err(TOO_LONG.into());
    }
    Ok(m)
}

fn is_picture(p: &str) -> bool {
    p.len() <= PICTURE_MAX
        && ["data:image/png;base64,", "data:image/jpeg;base64,"]
            .iter()
            .find_map(|kind| p.strip_prefix(kind))
            .is_some_and(|data| {
                !data.is_empty()
                    && data
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
            })
}

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// The tickets this Mac made: none before the first one, and an error when their file is there but
/// can't be read, so nothing takes it for empty and writes over the links in it.
pub fn kept(dir: &Path) -> std::io::Result<Vec<Kept>> {
    match std::fs::read(path(dir)) {
        Ok(b) => serde_json::from_slice(&b).map_err(std::io::Error::other),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn keep(dir: &Path, t: Kept) -> std::io::Result<()> {
    let mut all = kept(dir)?;
    all.retain(|k| k.number != t.number);
    all.push(t);
    write(dir, all)
}

/// Takes the subjects an earlier version kept out of the tickets on this Mac; true when any had one.
pub fn forget_subjects(dir: &Path) -> std::io::Result<bool> {
    // What a write that was cut short left can have them too.
    match std::fs::remove_file(unfinished(dir)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let all = kept(dir)?;
    let had = all.iter().any(|k| !k.subject.is_empty());
    if had {
        write(dir, all)?;
    }
    Ok(had)
}

fn unfinished(dir: &Path) -> PathBuf {
    dir.join(format!(".{FILE}.tmp"))
}

fn write(dir: &Path, mut all: Vec<Kept>) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    all.iter_mut().for_each(|k| k.subject.clear());
    std::fs::create_dir_all(dir)?;
    let tmp = unfinished(dir);
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    f.write_all(&serde_json::to_vec_pretty(&all).map_err(std::io::Error::other)?)?;
    f.sync_all()?;
    std::fs::rename(tmp, path(dir))
}

/// Make a ticket for the signed-in person (`token`) with `new`, keep its link on this Mac and
/// read it back. A person who isn't signed in gets told to sign in; nothing is sent.
pub fn create<'a>(
    base: &str,
    dir: &Path,
    token: Option<&str>,
    new: impl Into<New<'a>>,
    version: &str,
    now: u64,
) -> Result<Ticket, String> {
    let token = token.ok_or(SIGN_IN)?;
    let new = new.into();
    let message = checked(new.message)?;
    if new.picture.is_some_and(|p| !is_picture(p)) {
        return Err(FAILED.into());
    }
    // Before anything is sent: a ticket whose link can't be kept could never be read here.
    kept(dir).map_err(|_| UNREADABLE.to_string())?;
    let subject = subject_of(message);
    let mut body = serde_json::json!({
        "subject": subject, "message": message, "source": "app", "app_version": version,
    });
    if new.bug {
        body["type"] = "bug".into();
    }
    if let Some(p) = new.picture {
        body["picture"] = p.into();
    }
    let v = answer(request(base, "POST", "/api/tickets", Some(token)).send_json(body)).map_err(
        // Yoke wrote and cut this message, so there is nothing for the person to shorten.
        |e| {
            if new.bug && e == TOO_LONG {
                FAILED.into()
            } else {
                e
            }
        },
    )?;
    let picture_dropped = v["picture_dropped"] == true;
    let (Some(number), Some(link), Some(secret)) =
        (v["number"].as_u64(), v["url"].as_str(), v["token"].as_str())
    else {
        return Err(FAILED.into());
    };
    if secret_in(base, link) != Some(secret) {
        return Err(FAILED.into());
    }
    let t = Kept {
        number,
        token: secret.into(),
        url: link.into(),
        subject: String::new(),
        at: now,
    };
    keep(dir, t.clone()).map_err(|_| NOT_KEPT.to_string())?;
    // The ticket is made whether or not it reads back: an error here would have the person make it
    // twice. The panel's next read has the rest.
    let mut made = read_kept(base, &t).unwrap_or_else(|_| Ticket {
        number: t.number,
        subject,
        url: t.url,
        status: "awaiting_support".into(),
        messages: vec![Message {
            role: "user".into(),
            body: message.into(),
            created_at: String::new(),
        }],
        picture_dropped: false,
    });
    made.picture_dropped = picture_dropped;
    Ok(made)
}

/// The token in a ticket's secret `link`: None for a link that isn't this site's own.
fn secret_in<'a>(base: &str, link: &'a str) -> Option<&'a str> {
    link.strip_prefix(base.trim_end_matches('/'))?
        .strip_prefix("/support/t/#")
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Ticket `number`'s link: `link` when the window has it from [`mine`], else the one kept here.
fn find(base: &str, dir: &Path, number: u64, link: Option<&str>) -> Result<Kept, String> {
    if let Some(url) = link {
        let token = secret_in(base, url).ok_or(LINK_DEAD)?;
        return Ok(Kept {
            number,
            token: token.into(),
            url: url.into(),
            subject: String::new(),
            at: 0,
        });
    }
    kept(dir)
        .map_err(|_| UNREADABLE.to_string())?
        .into_iter()
        .find(|k| k.number == number)
        .ok_or_else(|| NOT_HERE.to_string())
}

/// [`answer`] for a request made with a ticket's link, where a 404 is about that link.
fn link_answer(r: Result<ureq::Response, ureq::Error>) -> Result<serde_json::Value, String> {
    match r {
        Err(ureq::Error::Status(404, _)) => Err(LINK_DEAD.into()),
        r => answer(r),
    }
}

fn read_kept(base: &str, k: &Kept) -> Result<Ticket, String> {
    let v = link_answer(
        request(base, "GET", "/api/tickets/thread", None)
            .set("x-ticket-token", &k.token)
            .call(),
    )?;
    let t = &v["ticket"];
    let messages = serde_json::from_value::<Vec<Message>>(t["messages"].clone())
        .map_err(|_| FAILED.to_string())?;
    Ok(Ticket {
        number: k.number,
        subject: t["subject"].as_str().unwrap_or("Support").into(),
        url: k.url.clone(),
        status: t["status"].as_str().unwrap_or("awaiting_support").into(),
        messages,
        picture_dropped: false,
    })
}

/// Every ticket yoke.is says belongs to the signed-in person (`token`), wherever it was made.
pub fn mine(base: &str, token: Option<&str>) -> Result<Mine, String> {
    let token = token.ok_or(SIGN_IN_LIST)?;
    let v = answer(request(base, "GET", "/api/support/my-tickets", Some(token)).call()).map_err(
        |e| match e.as_str() {
            FAILED => LIST_FAILED.into(),
            TOO_MANY => LIST_TOO_MANY.into(),
            _ => e,
        },
    )?;
    let mine = serde_json::from_value::<Mine>(v).map_err(|_| LIST_FAILED.to_string())?;
    // A link that couldn't open its ticket here isn't handed to the window.
    if mine
        .tickets
        .iter()
        .any(|t| secret_in(base, &t.url).is_none())
    {
        return Err(LIST_FAILED.into());
    }
    Ok(mine)
}

/// The ticket numbered `number`, read from yoke.is with its secret link ([`find`]).
pub fn read(base: &str, dir: &Path, number: u64, link: Option<&str>) -> Result<Ticket, String> {
    read_kept(base, &find(base, dir, number, link)?).map_err(|e| match e.as_str() {
        FAILED => READ_FAILED.into(),
        _ => e,
    })
}

/// Add the person's `message` to ticket `number`, then read it back: None when it went but the
/// ticket couldn't be read, since an error would have the person send it twice.
pub fn send(
    base: &str,
    dir: &Path,
    number: u64,
    link: Option<&str>,
    message: &str,
) -> Result<Option<Ticket>, String> {
    let k = find(base, dir, number, link)?;
    let message = checked(message)?;
    link_answer(
        request(base, "POST", "/api/tickets/thread", None)
            .set("x-ticket-token", &k.token)
            .send_json(serde_json::json!({ "message": message })),
    )?;
    Ok(read_kept(base, &k).ok())
}

/// The customer success group, for @mention and direct messages. Needs a sign-in.
pub fn team(base: &str, token: Option<&str>) -> Result<Vec<Member>, String> {
    let token = token.ok_or(SIGN_IN)?;
    let mut v = answer(request(base, "GET", "/api/support/team", Some(token)).call())?;
    let members = serde_json::from_value::<Vec<Member>>(v["members"].take())
        .map_err(|_| FAILED.to_string())?;
    Ok(members
        .into_iter()
        .filter(|m| m.handle.starts_with("cs_") && !m.name.trim().is_empty())
        .collect())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A stand-in yoke.is that answers each request in turn with `(status, body)`, `BASE` in a body
    /// standing for its own address, and reports each request: its first line, its Authorization
    /// and x-ticket-token headers, and its body.
    pub(crate) fn site(answers: Vec<(u16, &'static str)>) -> (String, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        let own = base.clone();
        // one-shot: serves the test's few requests, then ends
        std::thread::spawn(move || {
            for (status, body) in answers {
                let body = body.replace("BASE", &own);
                let (mut s, _) = listener.accept().unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut seen = String::new();
                let mut len = 0;
                loop {
                    let mut line = String::new();
                    r.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(n) = lower.strip_prefix("content-length:") {
                        len = n.trim().parse().unwrap();
                    }
                    if seen.is_empty()
                        || lower.starts_with("authorization:")
                        || lower.starts_with("x-ticket-token:")
                    {
                        seen.push_str(line.trim_end());
                        seen.push('\n');
                    }
                }
                let mut b = vec![0; len];
                r.read_exact(&mut b).unwrap();
                seen.push_str(&String::from_utf8(b).unwrap());
                tx.send(seen).unwrap();
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (base, rx)
    }

    const MADE: &str = r#"{"ok":true,"number":7,"url":"BASE/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef","token":"0123456789abcdef0123456789abcdef0123456789abcdef"}"#;
    const THREAD: &str = r#"{"ok":true,"ticket":{"id":7,"subject":"My agents stopped","status":"awaiting_support","created_at":"2026-12-21T00:00:00Z","messages":[{"role":"user","body":"My agents stopped\nafter the update","created_at":"2026-12-21T00:00:00Z"}]}}"#;
    const REPLIED: &str = r#"{"ok":true,"ticket":{"id":7,"subject":"My agents stopped","status":"awaiting_support","created_at":"2026-12-21T00:00:00Z","messages":[{"role":"user","body":"hi","created_at":"a"},{"role":"admin","body":"On it","created_at":"b"},{"role":"user","body":"Thanks","created_at":"c"}]}}"#;
    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn a_ticket_belongs_to_the_sign_in_its_link_stays_private_and_it_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let (base, asked) = site(vec![(200, MADE), (200, THREAD)]);
        let t = create(
            &base,
            dir.path(),
            Some("tok-1"),
            "  My agents stopped\nafter the update ",
            "0.1.30",
            99,
        )
        .unwrap();
        assert_eq!(
            t,
            Ticket {
                number: 7,
                subject: "My agents stopped".into(),
                url: format!("{base}/support/t/#{SECRET}"),
                status: "awaiting_support".into(),
                messages: vec![Message {
                    role: "user".into(),
                    body: "My agents stopped\nafter the update".into(),
                    created_at: "2026-12-21T00:00:00Z".into()
                }],
                picture_dropped: false,
            }
        );
        let made = asked.recv().unwrap();
        assert!(made.starts_with("POST /api/tickets HTTP/1.1\n"), "{made}");
        assert!(made.contains("Authorization: Bearer tok-1\n"), "{made}");
        let body: serde_json::Value = serde_json::from_str(made.lines().last().unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "subject": "My agents stopped", "message": "My agents stopped\nafter the update", "source": "app", "app_version": "0.1.30" })
        );
        let read = asked.recv().unwrap();
        assert!(
            read.starts_with("GET /api/tickets/thread HTTP/1.1\n"),
            "{read}"
        );
        assert!(
            read.contains(&format!("x-ticket-token: {SECRET}\n")),
            "{read}"
        );
        // The secret link's token is read with the secret link alone, never the sign-in.
        assert!(!read.contains("Authorization"), "{read}");
        let file = dir.path().join("support-tickets.json");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            kept(dir.path()).unwrap(),
            vec![Kept {
                number: 7,
                token: SECRET.into(),
                url: format!("{base}/support/t/#{SECRET}"),
                subject: String::new(),
                at: 99
            }]
        );
        let words = std::fs::read_to_string(&file).unwrap();
        assert!(!words.contains("My agents stopped"), "{words}");
    }

    #[test]
    fn subjects_an_earlier_version_kept_are_taken_out_and_the_links_stay() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!forget_subjects(dir.path()).unwrap());
        let file = dir.path().join("support-tickets.json");
        let left = dir.path().join(".support-tickets.json.tmp");
        std::fs::write(
            &file,
            r#"[{"number":7,"token":"ab","url":"u7","subject":"zqxv one","at":1},{"number":8,"token":"cd","url":"u8","subject":"zqxv two","at":2}]"#,
        )
        .unwrap();
        std::fs::write(&left, r#"[{"subject":"zqxv"#).unwrap();
        assert!(forget_subjects(dir.path()).unwrap());
        assert!(!left.exists());
        let now: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(
            now,
            serde_json::json!([
                {"number": 7, "token": "ab", "url": "u7", "subject": "", "at": 1},
                {"number": 8, "token": "cd", "url": "u8", "subject": "", "at": 2},
            ])
        );
        assert!(!forget_subjects(dir.path()).unwrap());
        // One that can't be read is left as it is.
        std::fs::write(&file, "[{").unwrap();
        assert!(forget_subjects(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[{");
    }

    #[test]
    fn a_ticket_about_a_selection_is_a_bug_with_its_picture_and_says_when_that_was_dropped() {
        let dir = tempfile::tempdir().unwrap();
        const DROPPED: &str = r#"{"ok":true,"number":7,"url":"BASE/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef","token":"0123456789abcdef0123456789abcdef0123456789abcdef","picture_dropped":true}"#;
        let (base, asked) = site(vec![
            (200, MADE),
            (200, THREAD),
            (200, DROPPED),
            (200, THREAD),
            (413, "{}"),
        ]);
        let new = New {
            message: "About a button",
            bug: true,
            picture: Some("data:image/jpeg;base64,aGk="),
        };
        let make = |new: New| create(&base, dir.path(), Some("t"), new, "0.1.30", 1);
        assert!(!make(new).unwrap().picture_dropped);
        let sent = asked.recv().unwrap();
        let body: serde_json::Value = serde_json::from_str(sent.lines().last().unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "subject": "About a button", "message": "About a button", "source": "app",
                "app_version": "0.1.30", "type": "bug", "picture": "data:image/jpeg;base64,aGk=" })
        );
        assert!(make(new).unwrap().picture_dropped);
        assert_eq!(make(new).unwrap_err(), FAILED);
        assert_eq!(error_kind(NOT_KEPT), "support-made");
    }

    #[test]
    fn only_a_small_enough_png_or_jpeg_goes_as_a_picture() {
        let dir = tempfile::tempdir().unwrap();
        // Nothing listens here: a request would fail as unreachable, not with these words.
        let long = format!("data:image/png;base64,{}", "A".repeat(400 * 1024));
        for picture in [
            "data:image/svg+xml;base64,aGk=",
            "data:image/png;base64,",
            "data:image/png;base64,a\"b",
            "https://example.com/a.png",
            &long,
        ] {
            let new = New {
                message: "x",
                bug: true,
                picture: Some(picture),
            };
            assert_eq!(
                create(
                    "http://127.0.0.1:9",
                    dir.path(),
                    Some("t"),
                    new,
                    "0.1.30",
                    1
                )
                .unwrap_err(),
                "Yoke couldn't send that. Try again."
            );
        }
    }

    #[test]
    fn signed_out_or_empty_sends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        // Nothing listens here: a request would fail as unreachable, not with these words.
        let base = "http://127.0.0.1:9";
        let e = create(base, dir.path(), None, "help", "0.1.30", 1).unwrap_err();
        assert_eq!(e, "Sign in to Yoke to make a ticket.");
        assert_eq!(error_kind(&e), "auth");
        assert_eq!(
            create(base, dir.path(), Some("t"), "   \n ", "0.1.30", 1).unwrap_err(),
            "Write a message first."
        );
        assert_eq!(
            create(
                base,
                dir.path(),
                Some("t"),
                "x".repeat(8001).as_str(),
                "0.1.30",
                1
            )
            .unwrap_err(),
            "That message is too long. Shorten it and try again."
        );
        assert_eq!(
            team(base, None).unwrap_err(),
            "Sign in to Yoke to make a ticket."
        );
        assert!(kept(dir.path()).unwrap().is_empty());
    }

    #[test]
    fn a_link_that_isnt_yoke_is_own_is_refused_and_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let (base, _asked) = site(vec![(
            200,
            r#"{"ok":true,"number":7,"url":"https://evil.test/support/t/#ab","token":"ab"}"#,
        )]);
        assert_eq!(
            create(&base, dir.path(), Some("t"), "help", "0.1.30", 1).unwrap_err(),
            "Yoke couldn't send that. Try again."
        );
        assert!(kept(dir.path()).unwrap().is_empty());
    }

    #[test]
    fn a_reply_goes_with_the_kept_link_and_the_thread_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let (base, asked) = site(vec![
            (200, MADE),
            (200, THREAD),
            (200, r#"{"ok":true,"status":"awaiting_support"}"#),
            (200, REPLIED),
        ]);
        create(&base, dir.path(), Some("tok-1"), "hi", "0.1.30", 1).unwrap();
        let t = send(&base, dir.path(), 7, None, " Thanks ")
            .unwrap()
            .unwrap();
        assert_eq!(
            t.messages
                .iter()
                .map(|m| (m.role.as_str(), m.body.as_str()))
                .collect::<Vec<_>>(),
            vec![("user", "hi"), ("admin", "On it"), ("user", "Thanks")]
        );
        let _ = (asked.recv(), asked.recv());
        let posted = asked.recv().unwrap();
        assert!(
            posted.starts_with("POST /api/tickets/thread HTTP/1.1\n"),
            "{posted}"
        );
        assert!(
            posted.contains(&format!("x-ticket-token: {SECRET}\n"))
                && !posted.contains("Authorization"),
            "{posted}"
        );
        assert!(posted.ends_with(r#"{"message":"Thanks"}"#), "{posted}");
        assert_eq!(
            send(&base, dir.path(), 8, None, "x").unwrap_err(),
            "Yoke doesn't have that ticket's link on this Mac any more."
        );
    }

    #[test]
    fn a_link_that_stopped_working_is_never_called_a_missing_ticket() {
        let dir = tempfile::tempdir().unwrap();
        let (base, _asked) = site(vec![(200, MADE), (200, THREAD), (404, "{}"), (404, "{}")]);
        create(&base, dir.path(), Some("t"), "hi", "0.1.30", 1).unwrap();
        // yoke.is answers 404 both for a replaced link and for a deleted ticket.
        let said = "This ticket's link no longer works. If you replaced it, open the ticket from \
                    Your tickets on yoke.is.";
        assert_eq!(read(&base, dir.path(), 7, None).unwrap_err(), said);
        assert_eq!(send(&base, dir.path(), 7, None, "x").unwrap_err(), said);
        assert_eq!(error_kind(said), "support-link");
    }

    #[test]
    fn a_404_without_a_ticket_says_nothing_of_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let (base, _asked) = site(vec![(404, "{}"), (404, "{}")]);
        let made = create(&base, dir.path(), Some("t"), "hi", "0.1.30", 1);
        assert_eq!(made.unwrap_err(), UNAVAILABLE);
        assert_eq!(team(&base, Some("t")).unwrap_err(), UNAVAILABLE);
        assert_eq!(error_kind(UNAVAILABLE), "support");
    }

    #[test]
    fn what_went_is_a_success_even_when_the_ticket_cant_be_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let (base, asked) = site(vec![
            (200, MADE),
            (503, "{}"),
            (200, r#"{"ok":true,"status":"awaiting_support"}"#),
            (429, "{}"),
            (500, "{}"),
        ]);
        let t = create(&base, dir.path(), Some("t"), " help ", "0.1.30", 1).unwrap();
        assert_eq!(
            t,
            Ticket {
                number: 7,
                subject: "help".into(),
                url: format!("{base}/support/t/#{SECRET}"),
                status: "awaiting_support".into(),
                messages: vec![Message {
                    role: "user".into(),
                    body: "help".into(),
                    created_at: "".into()
                }],
                picture_dropped: false,
            }
        );
        assert_eq!(kept(dir.path()).unwrap().len(), 1);
        assert_eq!(send(&base, dir.path(), 7, None, "Thanks").unwrap(), None);
        // A read that fails says so in a read's words, not a send's.
        assert_eq!(
            read(&base, dir.path(), 7, None).unwrap_err(),
            "Yoke couldn't check for support's answer."
        );
        assert_eq!(asked.iter().count(), 5);
    }

    #[test]
    fn a_ticket_file_that_cant_be_read_is_left_as_it_is_and_nothing_is_sent() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("support-tickets.json");
        std::fs::write(&file, "[{\"number\":7,").unwrap();
        // Nothing listens here: a request would fail as unreachable, not with these words.
        let base = "http://127.0.0.1:9";
        let want = "Yoke couldn't read the tickets saved on this Mac. Nothing was sent.";
        assert_eq!(
            create(base, dir.path(), Some("t"), "help", "0.1.30", 1).unwrap_err(),
            want
        );
        assert_eq!(send(base, dir.path(), 7, None, "x").unwrap_err(), want);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[{\"number\":7,");
    }

    #[test]
    fn failures_are_told_in_fixed_words_without_what_the_server_said() {
        for (status, want) in [
            (
                401,
                "yoke.is didn't accept your sign-in. Sign out, log in again, then try again.",
            ),
            (429, "Too many messages. Wait a minute, then try again."),
            (
                503,
                "Support on yoke.is can't be reached right now. Try again in a few minutes.",
            ),
            (500, "Yoke couldn't send that. Try again."),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let body: &'static str = Box::leak(
                format!(r#"{{"ok":false,"error":"secret-{status} <b>"}}"#).into_boxed_str(),
            );
            let (base, _a) = site(vec![(status, body)]);
            let e = create(&base, dir.path(), Some("t"), "help", "0.1.30", 1).unwrap_err();
            assert_eq!(e, want);
        }
        assert_eq!(
            team("http://127.0.0.1:9", Some("t")).unwrap_err(),
            "Yoke couldn't reach yoke.is. Check your connection and try again."
        );
    }

    #[test]
    fn full_ticket_storage_gives_the_email_address_for_a_new_ticket_and_a_reply() {
        const FULL_ANSWER: &str =
            r#"{"ok":false,"error":"tickets_full","email":"someone@else.test"}"#;
        let want = "yoke.is can't take reports right now. Email hello@yoke.is instead.";
        let dir = tempfile::tempdir().unwrap();
        let (base, asked) = site(vec![
            (503, FULL_ANSWER),
            (200, MADE),
            (200, THREAD),
            (503, FULL_ANSWER),
        ]);
        let make = || create(&base, dir.path(), Some("t"), "help", "0.1.30", 1);
        assert_eq!(make().unwrap_err(), want);
        assert!(kept(dir.path()).unwrap().is_empty());
        make().unwrap();
        assert_eq!(
            send(&base, dir.path(), 7, None, "Thanks").unwrap_err(),
            want
        );
        assert_eq!(asked.iter().count(), 4);
    }

    #[test]
    fn the_team_comes_by_handle_and_name_with_the_sign_in() {
        let (base, asked) = site(vec![(
            200,
            r#"{"ok":true,"members":[{"handle":"cs_0011223344556677","name":"Ada"},{"handle":"user_x","name":"Mallory"},{"handle":"cs_1111111111111111","name":"  "}]}"#,
        )]);
        assert_eq!(
            team(&base, Some("tok-1")).unwrap(),
            vec![Member {
                handle: "cs_0011223344556677".into(),
                name: "Ada".into()
            }]
        );
        let got = asked.recv().unwrap();
        assert!(
            got.starts_with("GET /api/support/team HTTP/1.1\n")
                && got.contains("Authorization: Bearer tok-1\n"),
            "{got}"
        );
    }

    #[test]
    fn a_persons_tickets_come_with_their_sign_in_and_one_opens_by_its_listed_link() {
        const LIST: &str = r#"{"ok":true,"more":true,"tickets":[{"number":9,"subject":"Invoice","status":"resolved","created_at":"a","updated_at":"b","url":"BASE/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef","signed_in":false}]}"#;
        let dir = tempfile::tempdir().unwrap();
        let (base, asked) = site(vec![
            (200, LIST),
            (200, THREAD),
            (200, r#"{"ok":true}"#),
            (200, REPLIED),
        ]);
        let got = mine(&base, Some("tok-1")).unwrap();
        let url = format!("{base}/support/t/#{SECRET}");
        assert_eq!(
            got,
            Mine {
                tickets: vec![Listed {
                    number: 9,
                    subject: "Invoice".into(),
                    status: "resolved".into(),
                    updated_at: "b".into(),
                    url: url.clone(),
                    signed_in: false,
                }],
                more: true,
            }
        );
        let list = asked.recv().unwrap();
        assert!(
            list.starts_with("GET /api/support/my-tickets HTTP/1.1\n")
                && list.contains("Authorization: Bearer tok-1\n"),
            "{list}"
        );
        let t = read(&base, dir.path(), 9, Some(&url)).unwrap();
        assert_eq!((t.number, t.url.as_str()), (9, url.as_str()));
        send(&base, dir.path(), 9, Some(&url), "Thanks").unwrap();
        for _ in 0..2 {
            let r = asked.recv().unwrap();
            assert!(
                r.contains(&format!("x-ticket-token: {SECRET}\n")) && !r.contains("Authorization"),
                "{r}"
            );
        }
        // Another ticket's link is never written to this Mac.
        assert!(!dir.path().join(FILE).exists());
    }

    #[test]
    fn a_list_that_cant_be_read_says_so_and_a_link_elsewhere_is_never_asked() {
        // Nothing listens here: a request would fail as unreachable, not with these words.
        let nowhere = "http://127.0.0.1:9";
        let e = mine(nowhere, None).unwrap_err();
        assert_eq!(e, "Sign in to Yoke to see your tickets.");
        assert_eq!(error_kind(&e), "auth");
        let dir = tempfile::tempdir().unwrap();
        for link in [
            "https://evil.test/support/t/#ab",
            "http://127.0.0.1:9.evil.test/support/t/#ab",
            "http://127.0.0.1:9/support/t/#",
            "http://127.0.0.1:9/support/t/#a b",
        ] {
            assert_eq!(
                read(nowhere, dir.path(), 7, Some(link)).unwrap_err(),
                LINK_DEAD
            );
        }
        for (status, body, want) in [
            (401, "{}", SIGN_IN_AGAIN),
            (429, "{}", "Too many tries. Wait a minute, then try again."),
            (500, "{}", "Yoke couldn't read your tickets. Try again."),
            (503, "{}", UNAVAILABLE),
            (200, r#"{"ok":true}"#, LIST_FAILED),
            (
                200,
                r#"{"more":false,"tickets":[{"number":9,"subject":"s","status":"resolved","updated_at":"b","url":"https://evil.test/support/t/#ab","signed_in":true}]}"#,
                LIST_FAILED,
            ),
        ] {
            let (base, _asked) = site(vec![(status, body)]);
            assert_eq!(mine(&base, Some("t")).unwrap_err(), want, "{status} {body}");
        }
    }

    #[test]
    fn the_subject_is_the_first_line_cut_short() {
        assert_eq!(
            subject_of("\n  I need support for my agents \nmore"),
            "I need support for my agents"
        );
        assert_eq!(subject_of(&"a".repeat(100)), format!("{}…", "a".repeat(80)));
    }
}
