//! The node's one outbound connection to the project server it is paired with
//! (`/api/nodes/connect`). Nothing connects in to the Mac. The node signs the server's fresh
//! challenge with its key, pings at the interval the server's `hello` names, and follows each of
//! its projects from the last event number it saved ("attach, since N"), so a dropped connection
//! loses nothing. It reconnects with backoff; a revoked key doesn't, until it is paired again.

use super::key::NodeKey;
use super::pairing::{connecting, Paired};
use super::Shared;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tungstenite::Message;

pub const FOLLOW_FILE: &str = "follow.json";
/// How long the server gets to send its challenge, then its hello.
const AUTH_WAIT: Duration = Duration::from_secs(15);
/// How often an idle node looks again for a pairing or its key.
const IDLE: Duration = Duration::from_secs(2);
/// The longest wait between reconnects.
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// Close codes from relay/src/nodes.ts.
const CLOSE_REVOKED: u16 = 4003;

/// The projects this node follows, each with the last event number it has.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Follow {
    pub projects: BTreeMap<String, u64>,
}

impl Follow {
    pub fn path(dir: &Path) -> PathBuf {
        dir.join(FOLLOW_FILE)
    }

    pub fn read(dir: &Path) -> Follow {
        std::fs::read(Follow::path(dir))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = dir.join(format!("{FOLLOW_FILE}.new-{}", std::process::id()));
        std::fs::write(&tmp, serde_json::to_vec(self)?)?;
        std::fs::rename(tmp, Follow::path(dir))
    }

    /// `node.follow {projects}`: follow exactly these, keeping the number each already had.
    pub fn set(dir: &Path, projects: &[String]) -> Result<Follow, String> {
        if let Some(bad) = projects.iter().find(|p| !valid_project(p)) {
            return Err(format!("{bad:?} isn't a project's room id"));
        }
        let had = Follow::read(dir);
        let f = Follow {
            projects: projects
                .iter()
                .map(|p| (p.clone(), had.projects.get(p).copied().unwrap_or(0)))
                .collect(),
        };
        f.save(dir)
            .map_err(|e| format!("couldn't save what the node follows: {e}"))?;
        Ok(f)
    }
}

fn valid_project(p: &str) -> bool {
    p.len() == 32
        && p.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Waits between reconnects: 1 s doubling to a minute, each with up to a fifth more at random
/// so many Macs don't come back at once.
pub struct Backoff {
    next: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff {
            next: Duration::from_secs(1),
        }
    }
}

impl Backoff {
    pub fn take(&mut self) -> Duration {
        let now = self.next;
        self.next = (self.next * 2).min(BACKOFF_MAX);
        let jitter = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0) as u64
            % (now.as_millis() as u64 / 5 + 1);
        now + Duration::from_millis(jitter)
    }

    pub fn reset(&mut self) {
        *self = Backoff::default();
    }
}

/// How a connection ended.
#[derive(Debug, PartialEq)]
enum End {
    /// The server revoked this key: no reconnect until the node is paired again.
    Revoked,
    /// The pairing changed or the node is quitting: look again at once.
    Again,
    /// Dropped or refused: reconnect after the backoff.
    Dropped(String),
}

/// Keep the node's connection up for as long as it runs.
pub fn uplink_loop(shared: &Shared, quit: &AtomicBool) {
    let mut backoff = Backoff::default();
    let mut revoked: Option<Paired> = None;
    while !quit.load(Ordering::SeqCst) {
        let (dir, key) = {
            let s = shared.lock();
            (s.dir().to_path_buf(), s.signer())
        };
        let paired = Paired::read(&dir);
        let state = match (&paired, &key) {
            (None, _) => Some("unpaired"),
            (Some(_), Err(_)) => Some("waiting_for_key"),
            (Some(p), Ok(_)) if revoked.as_ref() == Some(p) => Some("revoked"),
            _ => None,
        };
        if let Some(state) = state {
            set_state(shared, state, None);
            nap(IDLE, quit);
            continue;
        }
        let (paired, key) = (paired.expect("checked"), key.expect("checked"));
        set_state(shared, "connecting", None);
        match session(shared, &dir, &paired, &key, quit, &mut backoff) {
            End::Revoked => {
                eprintln!("yoked: the server revoked this node's key; pair this Mac again");
                set_state(shared, "revoked", None);
                revoked = Some(paired);
            }
            End::Again => {}
            End::Dropped(why) => {
                set_state(shared, "offline", Some(&why));
                nap(backoff.take(), quit);
            }
        }
    }
}

/// Sleep `d`, waking early when the node quits.
fn nap(d: Duration, quit: &AtomicBool) {
    let until = Instant::now() + d;
    while !quit.load(Ordering::SeqCst) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100).min(until - Instant::now()));
    }
}

fn set_state(shared: &Shared, state: &str, error: Option<&str>) {
    let mut s = shared.lock();
    let mut v = json!({"state": state});
    if let Some(e) = error {
        v["error"] = e.into();
    }
    s.uplink = v;
}

type Socket = crate::relay::Socket;

/// Read frames until one of `kind`; a close ends it with its code.
fn expect(ws: &mut Socket, kind: &str) -> Result<Value, End> {
    let until = Instant::now() + AUTH_WAIT;
    while Instant::now() < until {
        match read(ws)? {
            Some(v) if v["type"] == kind => return Ok(v),
            _ => {}
        }
    }
    Err(End::Dropped(format!("the server sent no {kind}")))
}

/// One frame, `None` when nothing came within the socket's read timeout.
fn read(ws: &mut Socket) -> Result<Option<Value>, End> {
    match ws.read() {
        Ok(Message::Text(t)) => Ok(serde_json::from_str(&t).ok()),
        Ok(Message::Close(c)) => {
            let code = c.map_or(1005, |c| u16::from(c.code));
            Err(if code == CLOSE_REVOKED {
                End::Revoked
            } else {
                End::Dropped(format!("the server closed the connection ({code})"))
            })
        }
        Ok(_) => Ok(None),
        Err(tungstenite::Error::Io(e))
            if matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(End::Dropped(e.to_string())),
    }
}

fn send(ws: &mut Socket, v: Value) -> Result<(), End> {
    ws.send(Message::text(v.to_string()))
        .map_err(|e| End::Dropped(e.to_string()))
}

/// One connection, from sign-in until it ends.
fn session(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    key: &NodeKey,
    quit: &AtomicBool,
    backoff: &mut Backoff,
) -> End {
    let mut run = || -> Result<End, End> {
        let base = p
            .server
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let mut ws = crate::relay::connect(&format!("{base}/api/nodes/connect?user={}", p.user))
            .map_err(End::Dropped)?;
        let challenge = expect(&mut ws, "challenge")?;
        let nonce = challenge["nonce"].as_str().unwrap_or_default();
        let sig = key.sign(&connecting(&p.user, &p.node, nonce));
        send(&mut ws, json!({"type": "auth", "node": p.node, "sig": sig}))?;
        let hello = expect(&mut ws, "hello")?;
        backoff.reset();
        let ms = |k: &str, d: u64| Duration::from_millis(hello[k].as_u64().unwrap_or(d));
        let ping = ms("ping_ms", 15_000).clamp(Duration::from_millis(50), Duration::from_secs(60));
        let dead = ms("offline_ms", 45_000).max(ping * 2);
        set_state(shared, "online", None);
        follow_loop(shared, dir, p, &mut ws, ping, dead, quit)
    };
    run().unwrap_or_else(|e| e)
}

/// Attach each followed project since its number, then keep the connection: ping, take events,
/// and attach or detach as the followed projects change.
fn follow_loop(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    ws: &mut Socket,
    ping: Duration,
    dead: Duration,
    quit: &AtomicBool,
) -> Result<End, End> {
    let mut follow = Follow::read(dir);
    for (project, since) in &follow.projects {
        send(
            ws,
            json!({"type": "attach", "project": project, "since": since}),
        )?;
    }
    let (mut pinged, mut heard, mut saved) = (Instant::now(), Instant::now(), true);
    let mut live: BTreeMap<String, bool> = BTreeMap::new();
    loop {
        if quit.load(Ordering::SeqCst) || Paired::read(dir).as_ref() != Some(p) {
            let _ = ws.close(None);
            return Ok(End::Again);
        }
        if std::mem::take(&mut shared.lock().refollow) {
            let want = Follow::read(dir);
            for (project, since) in &want.projects {
                if !follow.projects.contains_key(project) {
                    send(
                        ws,
                        json!({"type": "attach", "project": project, "since": since}),
                    )?;
                }
            }
            for project in follow
                .projects
                .keys()
                .filter(|k| !want.projects.contains_key(*k))
            {
                send(ws, json!({"type": "detach", "project": project}))?;
                live.remove(project);
            }
            follow.projects = want
                .projects
                .into_iter()
                .map(|(k, v)| (k.clone(), follow.projects.get(&k).copied().unwrap_or(v)))
                .collect();
            saved = false;
        }
        if pinged.elapsed() >= ping {
            send(ws, json!({"type": "ping"}))?;
            pinged = Instant::now();
        }
        if heard.elapsed() >= dead {
            return Err(End::Dropped("the server stopped answering".into()));
        }
        let Some(v) = read(ws)? else {
            if !saved {
                saved = follow.save(dir).is_ok();
            }
            continue;
        };
        heard = Instant::now();
        let project = v["project"].as_str().unwrap_or_default().to_string();
        match v["type"].as_str().unwrap_or_default() {
            "event" => {
                if let (Some(n), Some(since)) =
                    (v["seq"].as_u64(), follow.projects.get_mut(&project))
                {
                    if n > *since {
                        *since = n;
                        saved = false;
                    }
                }
            }
            "live" => {
                live.insert(project, true);
            }
            "detached" => {
                follow.projects.remove(&project);
                live.remove(&project);
                saved = false;
                let reason = v["reason"].as_str().unwrap_or_default();
                let _ = shared.lock().record(
                    json!({"kind": "server.detached", "project": project, "reason": reason}),
                );
            }
            _ => {}
        }
        shared.lock().uplink["projects"] = json!(follow
            .projects
            .iter()
            .map(|(k, n)| (k.clone(), json!({"since": n, "live": live.contains_key(k)})))
            .collect::<serde_json::Map<_, _>>());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_a_minute_and_starts_over() {
        let mut b = Backoff::default();
        let waits: Vec<u64> = (0..9).map(|_| b.take().as_secs()).collect();
        assert_eq!(&waits[..3], &[1, 2, 4]);
        assert!(waits[8] >= 60 && waits[8] <= 72, "{waits:?}");
        b.reset();
        assert_eq!(b.take().as_secs(), 1);
    }

    #[test]
    fn following_keeps_each_projects_number_and_refuses_what_isnt_a_room() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        Follow::set(dir.path(), std::slice::from_ref(&a)).unwrap();
        let mut f = Follow::read(dir.path());
        f.projects.insert(a.clone(), 7);
        f.save(dir.path()).unwrap();
        let f = Follow::set(dir.path(), &[a.clone(), b.clone()]).unwrap();
        assert_eq!(f.projects[&a], 7, "kept");
        assert_eq!(f.projects[&b], 0, "new from the start");
        assert!(Follow::set(dir.path(), &["../x".into()]).is_err());
        assert_eq!(Follow::read(dir.path()), f);
    }
}
