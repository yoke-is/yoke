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
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tungstenite::Message;

pub const FOLLOW_FILE: &str = "follow.json";
/// How long the server gets to send its challenge, then its hello.
const AUTH_WAIT: Duration = Duration::from_secs(15);
/// How often an idle node looks again for a pairing or its key.
const IDLE: Duration = Duration::from_secs(2);
/// Close codes from relay/src/nodes.ts.
const CLOSE_REVOKED: u16 = 4003;
/// The server couldn't read one of the node's projects: what it missed may be a Stop, so it
/// reconnects, but waits longer each time, since one project that keeps failing would otherwise
/// interrupt the others on every try.
const CLOSE_UNREAD: u16 = 4010;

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

    /// Called only with the node's server lock held, so one write is in flight at a time.
    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        super::pairing::write_atomic(dir, FOLLOW_FILE, &serde_json::to_vec(self)?)
    }

    /// `node.follow {projects}`: follow exactly these, keeping the number each already had.
    pub fn set(&mut self, dir: &Path, projects: &[String]) -> Result<(), String> {
        if let Some(bad) = projects.iter().find(|p| !valid_project(p)) {
            return Err(format!("{bad:?} isn't a project's room id"));
        }
        let next = Follow {
            projects: projects
                .iter()
                .map(|p| (p.clone(), self.projects.get(p).copied().unwrap_or(0)))
                .collect(),
        };
        next.save(dir)
            .map_err(|e| format!("couldn't save what the node follows: {e}"))?;
        *self = next;
        Ok(())
    }
}

fn valid_project(p: &str) -> bool {
    p.len() == 32
        && p.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// How long the uplink waits between reconnects.
#[derive(Clone, Copy, Debug)]
pub struct Waits {
    /// After a drop: from `drop.0`, doubling to `drop.1`.
    pub drop: (Duration, Duration),
    /// After the server couldn't read a project (4010): from `unread.0`, doubling to `unread.1`.
    pub unread: (Duration, Duration),
    /// How long a connection stays up before the drop backoff starts over.
    pub steady: Duration,
    /// How long each project held back after a 4010 waits for those before it to catch up.
    pub hold: Duration,
}

impl Default for Waits {
    fn default() -> Self {
        Waits {
            drop: (Duration::from_secs(1), Duration::from_secs(60)),
            unread: (Duration::from_secs(5), Duration::from_secs(300)),
            steady: Duration::from_secs(30),
            hold: Duration::from_secs(15),
        }
    }
}

/// Waits between reconnects: from a first wait doubling to a longest, each with up to a fifth
/// more at random so many Macs don't come back at once.
pub struct Backoff {
    first: Duration,
    max: Duration,
    next: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff::new(Waits::default().drop)
    }
}

impl Backoff {
    pub fn new((first, max): (Duration, Duration)) -> Self {
        Backoff {
            first,
            max,
            next: first,
        }
    }

    pub fn take(&mut self) -> Duration {
        let now = self.next;
        self.next = (self.next * 2).min(self.max);
        let jitter = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0) as u64
            % (now.as_millis() as u64 / 5 + 1);
        now + Duration::from_millis(jitter)
    }

    pub fn reset(&mut self) {
        self.next = self.first;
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
    /// The server couldn't read a project (4010): reconnect after the longer backoff.
    Unread,
}

/// Keep the node's connection up for as long as it runs.
pub fn uplink_loop(shared: &Shared, quit: &AtomicBool) {
    uplink_with(shared, quit, Waits::default())
}

/// [`uplink_loop`] with its waits given.
pub fn uplink_with(shared: &Shared, quit: &AtomicBool, waits: Waits) {
    let mut backoff = Backoff::new(waits.drop);
    let mut unread = Backoff::new(waits.unread);
    // The projects that hadn't caught up when the server last couldn't read one: one of them is
    // the cause, so the next connection attaches them one at a time once the others have caught
    // up, and those blamed (each the only one behind at a 4010) last.
    let mut held: BTreeSet<String> = BTreeSet::new();
    let mut blamed: BTreeSet<String> = BTreeSet::new();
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
        let mut ended = Ended {
            held: std::mem::take(&mut held),
            blamed: blamed.clone(),
            ..Ended::default()
        };
        let end = session(shared, &dir, &paired, &key, quit, waits, &mut ended);
        if ended.steady {
            backoff.reset();
            if end != End::Unread {
                unread.reset();
                blamed.clear();
            }
        }
        match end {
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
            End::Unread => {
                eprintln!("yoked: the server couldn't read a project; trying again later");
                set_state(
                    shared,
                    "offline",
                    Some("the server couldn't read a project"),
                );
                blamed.retain(|b| ended.behind.contains(b));
                blamed.extend(ended.lone.take());
                held = ended.behind;
                nap(backoff.take().max(unread.take()), quit);
            }
        }
    }
}

/// Sleep `d`, waking early when the node quits.
pub(super) fn nap(d: Duration, quit: &AtomicBool) {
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

/// What one read from the socket gave.
enum Frame {
    /// Nothing within the socket's read timeout (`relay::connect` sets 250 ms), so the loop
    /// pings, notices silence and checks for quitting at least that often.
    Nothing,
    /// A frame that isn't JSON text: still a sign the server is there.
    Other,
    Json(Value),
}

/// Read frames until one of `kind`; a close ends it with its code.
fn expect(ws: &mut Socket, kind: &str) -> Result<Value, End> {
    let until = Instant::now() + AUTH_WAIT;
    while Instant::now() < until {
        if let Frame::Json(v) = read(ws)? {
            if v["type"] == kind {
                return Ok(v);
            }
        }
    }
    Err(End::Dropped(format!("the server sent no {kind}")))
}

fn read(ws: &mut Socket) -> Result<Frame, End> {
    match ws.read() {
        Ok(Message::Text(t)) => Ok(serde_json::from_str(&t).map_or(Frame::Other, Frame::Json)),
        Ok(Message::Close(c)) => {
            let code = c.map_or(1005, |c| u16::from(c.code));
            Err(if code == CLOSE_REVOKED {
                End::Revoked
            } else if code == CLOSE_UNREAD {
                End::Unread
            } else {
                End::Dropped(format!("the server closed the connection ({code})"))
            })
        }
        Ok(_) => Ok(Frame::Other),
        Err(tungstenite::Error::Io(e))
            if matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            Ok(Frame::Nothing)
        }
        Err(e) => Err(End::Dropped(e.to_string())),
    }
}

fn send(ws: &mut Socket, v: Value) -> Result<(), End> {
    ws.send(Message::text(v.to_string()))
        .map_err(|e| End::Dropped(e.to_string()))
}

/// What a connection's end leaves for the next.
#[derive(Default)]
struct Ended {
    /// It stayed up for [`Waits::steady`], so the backoff may start over: a server that signs
    /// the node in and drops it at once doesn't get a reconnect every second.
    steady: bool,
    /// Projects to attach one at a time once the others have caught up.
    held: BTreeSet<String>,
    /// Of those, the ones to attach last.
    blamed: BTreeSet<String>,
    /// Projects held or attached that hadn't caught up when it ended.
    behind: BTreeSet<String>,
    /// The project attached that hadn't caught up when it ended, if it was the only one.
    lone: Option<String>,
}

/// One connection, from sign-in until it ends.
fn session(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    key: &NodeKey,
    quit: &AtomicBool,
    waits: Waits,
    ended: &mut Ended,
) -> End {
    let mut up: Option<Instant> = None;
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
        up = Some(Instant::now());
        let ms = |k: &str, d: u64| Duration::from_millis(hello[k].as_u64().unwrap_or(d));
        let ping = ms("ping_ms", 15_000).clamp(Duration::from_millis(50), Duration::from_secs(60));
        let dead = ms("offline_ms", 45_000).max(ping * 2);
        set_state(shared, "online", None);
        // Held projects go one at a time, the blamed ones last.
        let queue: VecDeque<String> = ended
            .held
            .iter()
            .filter(|h| !ended.blamed.contains(*h))
            .chain(ended.held.iter().filter(|h| ended.blamed.contains(*h)))
            .cloned()
            .collect();
        let mut attached = BTreeMap::new();
        let end = follow_loop(
            shared,
            dir,
            p,
            &mut ws,
            (ping, dead, waits.hold),
            quit,
            queue,
            &mut attached,
        );
        // Held projects never attached are still behind, as are those attached and not live.
        let mut behind: BTreeSet<String> = ended
            .held
            .iter()
            .filter(|k| !attached.contains_key(*k))
            .cloned()
            .collect();
        let late: Vec<String> = attached
            .into_iter()
            .filter(|(_, live)| !live)
            .map(|(k, _)| k)
            .collect();
        ended.lone = (late.len() == 1).then(|| late[0].clone());
        behind.extend(late);
        ended.behind = behind;
        end
    };
    let end = run().unwrap_or_else(|e| e);
    ended.steady = up.is_some_and(|t| t.elapsed() >= waits.steady);
    end
}

/// Append `event` to the project's events in `projects/<id>.jsonl`, the node's plain copy of what
/// the server sent it. An event is kept there before its number is saved as had, so attaching
/// again never skips one the node didn't keep.
fn keep(dir: &Path, project: &str, event: &Value) -> std::io::Result<()> {
    use std::io::Write;
    let folder = dir.join("projects");
    std::fs::create_dir_all(&folder)?;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(folder.join(format!("{project}.jsonl")))?;
    writeln!(f, "{event}")?;
    f.sync_data()
}

/// Attach each followed project since its number, then keep the connection: ping, keep events,
/// and attach or detach as the followed projects change. The projects in `held` are attached in
/// its order, each once every project attached before it has caught up (`live`) or after `hold`.
/// `attached` says, for each project attached, whether it caught up.
#[allow(clippy::too_many_arguments)]
fn follow_loop(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    ws: &mut Socket,
    (ping, dead, hold): (Duration, Duration, Duration),
    quit: &AtomicBool,
    mut held: VecDeque<String>,
    attached: &mut BTreeMap<String, bool>,
) -> Result<End, End> {
    let mut released = Instant::now();
    shared.lock().refollow = true;
    let (mut pinged, mut heard) = (Instant::now(), Instant::now());
    loop {
        if quit.load(Ordering::SeqCst) || Paired::read(dir).as_ref() != Some(p) {
            let _ = ws.close(None);
            return Ok(End::Again);
        }
        {
            let mut s = shared.lock();
            if std::mem::take(&mut s.refollow) {
                for (project, since) in &s.follow.projects {
                    if !attached.contains_key(project) && !held.contains(project) {
                        send(
                            ws,
                            json!({"type": "attach", "project": project, "since": since}),
                        )?;
                        attached.insert(project.clone(), false);
                    }
                }
                let gone: Vec<String> = attached
                    .keys()
                    .filter(|k| !s.follow.projects.contains_key(*k))
                    .cloned()
                    .collect();
                for project in gone {
                    send(ws, json!({"type": "detach", "project": project}))?;
                    attached.remove(&project);
                }
            }
        }
        if !held.is_empty() && (released.elapsed() >= hold || attached.values().all(|live| *live)) {
            held.pop_front();
            released = Instant::now();
            shared.lock().refollow = true;
        }
        if pinged.elapsed() >= ping {
            send(ws, json!({"type": "ping"}))?;
            pinged = Instant::now();
        }
        if heard.elapsed() >= dead {
            return Err(End::Dropped("the server stopped answering".into()));
        }
        let v = match read(ws)? {
            Frame::Nothing => continue,
            Frame::Other => {
                heard = Instant::now();
                continue;
            }
            Frame::Json(v) => v,
        };
        heard = Instant::now();
        let project = v["project"].as_str().unwrap_or_default().to_string();
        let mut s = shared.lock();
        match v["type"].as_str().unwrap_or_default() {
            "event" => {
                let since = s.follow.projects.get(&project).copied();
                if let (Some(n), Some(since)) = (v["seq"].as_u64(), since) {
                    if n > since {
                        if let Err(e) = keep(dir, &project, &v) {
                            return Err(End::Dropped(format!("couldn't keep an event: {e}")));
                        }
                        s.follow.projects.insert(project.clone(), n);
                        let _ = s.follow.save(dir);
                    }
                }
            }
            "live" => {
                if let Some(l) = attached.get_mut(&project) {
                    *l = true;
                }
            }
            "detached" => {
                s.follow.projects.remove(&project);
                let _ = s.follow.save(dir);
                attached.remove(&project);
                let reason = v["reason"].as_str().unwrap_or_default();
                let _ = s.record(
                    json!({"kind": "server.detached", "project": project, "reason": reason}),
                );
            }
            _ => {}
        }
        let projects: serde_json::Map<String, Value> = s
            .follow
            .projects
            .iter()
            .map(|(k, n)| {
                (
                    k.clone(),
                    json!({"since": n, "live": attached.get(k) == Some(&true)}),
                )
            })
            .collect();
        s.uplink["projects"] = projects.into();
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
        let mut f = Follow::default();
        f.set(dir.path(), std::slice::from_ref(&a)).unwrap();
        f.projects.insert(a.clone(), 7);
        f.set(dir.path(), &[a.clone(), b.clone()]).unwrap();
        assert_eq!(f.projects[&a], 7, "kept");
        assert_eq!(f.projects[&b], 0, "new from the start");
        assert!(f.set(dir.path(), &["../x".into()]).is_err());
        assert_eq!(
            Follow::read(dir.path()),
            f,
            "saved, and kept as it was on a refusal"
        );
    }
}
