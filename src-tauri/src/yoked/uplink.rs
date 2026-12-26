//! The node's one outbound connection to the project server it is paired with
//! (`/api/nodes/connect`). Nothing connects in to the Mac. The node signs the server's fresh
//! challenge with its key, pings at the interval the server's `hello` names, and follows each of
//! its projects from the last event number it saved ("attach, since N"), so a dropped connection
//! loses nothing. It carries what the node says of the tasks its agents took, and each ping names
//! them to keep them ([`super::work`]). It reconnects with backoff; a revoked key doesn't, until it is paired again.
//! Stop closes it, and only Resume opens it again.

use super::agents::Agent;
use super::key::NodeKey;
use super::pairing::{connecting, Paired};
use super::Shared;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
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

/// The projects this node follows, each with the last event number it has.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Follow {
    pub projects: BTreeMap<String, u64>,
    /// Projects unfollowed since the connection last took in a change, so it forgets their waits
    /// even when a later change follows them again first.
    #[serde(skip)]
    pub dropped: BTreeSet<String>,
    /// The pairing `output` was begun in: another account, or a new pairing, begins again.
    #[serde(default)]
    to: Option<Paired>,
    /// For each project's room, whose agents' output goes there and from where.
    #[serde(default)]
    output: BTreeMap<String, Output>,
}

/// The agents whose output goes to a room.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Output {
    /// The project as the app that starts its agents names it.
    project: String,
    /// The tag of each agent it had when the node began to follow it, and how long the agent's
    /// output was: that much never goes.
    before: BTreeMap<String, (Option<String>, u64)>,
    /// Set while the app can't say which project the room is: nothing goes, but `project` and
    /// `before` are kept, so output goes on from its place once the app names the project again.
    #[serde(default)]
    held: bool,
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

    /// `node.follow {projects, project_ids}`: follow exactly these, keeping the number each already
    /// had. One not followed until now goes on after the last event kept of it, if it was followed
    /// before, so none is kept twice. `ids` holds the app's own id of the project each room is; one it doesn't name goes by
    /// its room id. `to` is the pairing now, and `agents` every agent the node has with how long
    /// its output is. A room `ids` named before and doesn't now is held: it keeps its project and
    /// place, and nothing goes there until it is named again.
    pub fn set(
        &mut self,
        dir: &Path,
        projects: &[String],
        ids: &BTreeMap<String, String>,
        to: Option<Paired>,
        agents: &[(&Agent, u64)],
    ) -> Result<(), String> {
        if let Some(bad) = projects.iter().find(|p| !valid_project(p)) {
            return Err(format!("{bad:?} isn't a project's room id"));
        }
        let output = projects
            .iter()
            .map(|room| {
                let named = ids.get(room);
                let project = named.unwrap_or(room);
                // Followed already, in this pairing, and not for another project: its place is
                // kept.
                let same = (self.output.get(room))
                    .filter(|o| self.to == to && named.is_none_or(|id| o.project == *id))
                    .filter(|_| self.projects.contains_key(room))
                    .map(|o| Output {
                        held: o.project != *project,
                        ..o.clone()
                    });
                let begun = || Output {
                    project: project.clone(),
                    before: (agents.iter().filter(|(a, _)| a.project == *project))
                        .map(|(a, len)| (a.id.clone(), (a.tag.clone(), *len)))
                        .collect(),
                    held: false,
                };
                (room.clone(), same.unwrap_or_else(begun))
            })
            .collect();
        let mut dropped = self.dropped.clone();
        dropped.extend(
            (self.projects.keys())
                .filter(|p| !projects.contains(p))
                .cloned(),
        );
        let next = Follow {
            to,
            output,
            projects: projects
                .iter()
                .map(|p| {
                    let had = self.projects.get(p).copied();
                    (p.clone(), had.unwrap_or_else(|| last_kept(dir, p)))
                })
                .collect(),
            dropped,
        };
        next.save(dir)
            .map_err(|e| format!("couldn't save what the node follows: {e}"))?;
        *self = next;
        Ok(())
    }

    /// The followed room that is `project`, as the app names it; none while it is held.
    pub fn room(&self, project: &str) -> Option<&str> {
        (self.output.iter())
            .find(|(room, o)| o.project == project && !o.held && self.projects.contains_key(*room))
            .map(|(room, _)| room.as_str())
    }

    /// [`Follow::room`], or the one it is while that is held: for what is said and chosen of its
    /// agents' saved work, which goes on meanwhile.
    pub fn room_or_held(&self, project: &str) -> Option<&str> {
        let held = || {
            (self.output.iter())
                .find(|(room, o)| o.project == project && self.projects.contains_key(*room))
                .map(|(room, _)| room.as_str())
        };
        self.room(project).or_else(held)
    }

    /// The room `agent`'s output goes to in the pairing `to`, and from where in it. What an agent
    /// says when a message woke it goes nowhere: the message can come from another project, whose
    /// people alone may read the answer.
    pub fn output(&self, to: &Paired, agent: &Agent) -> Option<(&str, u64)> {
        if !agent.was.is_empty() {
            return None;
        }
        let room = self
            .room(&agent.project)
            .filter(|_| self.to.as_ref() == Some(to))?;
        let before = self.output[room].before.get(&agent.id);
        // One with another tag is an earlier agent that had this id.
        let from = before.filter(|(tag, _)| *tag == agent.tag);
        Some((room, from.map_or(0, |(_, len)| *len)))
    }
}

pub(super) fn valid_project(p: &str) -> bool {
    p.len() == 32
        && p.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// How much of a project's kept events is read first to find the last one.
const TAIL: u64 = 64 * 1024;

/// The number of the last event [`keep`] kept of `project`, or 0 when it kept none that can be
/// read: then the server sends them all again, which loses nothing. Read from the end of the file,
/// since the node's server lock is held. A line cut short is passed over, so the server sends its
/// event again.
fn last_kept(dir: &Path, project: &str) -> u64 {
    use std::io::{Read, Seek, SeekFrom};
    let path = dir.join("projects").join(format!("{project}.jsonl"));
    let read = || -> std::io::Result<u64> {
        let mut f = std::fs::File::open(&path)?;
        let len = f.metadata()?.len();
        let mut size = TAIL;
        loop {
            let from = len.saturating_sub(size);
            f.seek(SeekFrom::Start(from))?;
            let mut tail = Vec::new();
            (&mut f).take(len - from).read_to_end(&mut tail)?;
            // The first line may have begun before what was read: it isn't JSON then.
            let last = (tail.rsplit(|b| *b == b'\n'))
                .find_map(|l| serde_json::from_slice::<Value>(l).ok()?["seq"].as_u64());
            match last {
                Some(n) => return Ok(n),
                None if from == 0 => return Ok(0),
                None => size *= 2,
            }
        }
    };
    read().unwrap_or(0)
}

/// How long the uplink waits.
#[derive(Clone, Copy, Debug)]
pub struct Waits {
    /// Between reconnects: from `drop.0`, doubling to `drop.1`.
    pub drop: (Duration, Duration),
    /// Before attaching again a project the server couldn't read (`detached`, `unread`): from
    /// `unread.0`, doubling to `unread.1` while its reads keep failing.
    pub unread: (Duration, Duration),
    /// How long a connection stays up before the reconnect backoff starts over.
    pub steady: Duration,
    /// How long the data connection hears nothing before it asks whether the server is there,
    /// and how long the server then gets to answer.
    pub quiet: Duration,
}

impl Default for Waits {
    fn default() -> Self {
        Waits {
            drop: (Duration::from_secs(1), Duration::from_secs(60)),
            unread: (Duration::from_secs(5), Duration::from_secs(300)),
            steady: Duration::from_secs(30),
            quiet: Duration::from_secs(30),
        }
    }
}

/// Waits from a first doubling to a longest, each with up to a fifth more at random so many
/// Macs don't come back at once.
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
    /// Everything was stopped, the pairing changed or the node is quitting: look again at once.
    Again,
    /// Dropped or refused: reconnect after the backoff.
    Dropped(String),
}

/// Projects the server couldn't read: when each may be attached again, and its backoff, which
/// starts over once it catches up. Kept across connections, so reconnecting doesn't skip a wait.
struct Unread {
    waits: (Duration, Duration),
    backoff: BTreeMap<String, Backoff>,
    until: BTreeMap<String, Instant>,
}

impl Unread {
    fn failed(&mut self, project: &str) {
        let b = self
            .backoff
            .entry(project.to_string())
            .or_insert_with(|| Backoff::new(self.waits));
        self.until
            .insert(project.to_string(), Instant::now() + b.take());
    }

    fn waiting(&self, project: &str) -> bool {
        self.until.get(project).is_some_and(|t| Instant::now() < *t)
    }

    /// Forget a project's wait and backoff, which no longer follows it.
    fn forget(&mut self, project: &str) {
        self.backoff.remove(project);
        self.until.remove(project);
    }

    /// Whether a wait ended since last asked.
    fn due(&mut self) -> bool {
        let before = self.until.len();
        self.until.retain(|_, t| Instant::now() < *t);
        self.until.len() < before
    }
}

/// Keep the node's connection up for as long as it runs.
pub fn uplink_loop(shared: &Shared, quit: &AtomicBool) {
    uplink_with(shared, quit, Waits::default())
}

/// [`uplink_loop`] with its waits given.
pub fn uplink_with(shared: &Shared, quit: &AtomicBool, waits: Waits) {
    let mut backoff = Backoff::new(waits.drop);
    let mut unread = Unread {
        waits: waits.unread,
        backoff: BTreeMap::new(),
        until: BTreeMap::new(),
    };
    let mut revoked: Option<Paired> = None;
    while !quit.load(Ordering::SeqCst) {
        let (dir, key, stopped) = {
            let s = shared.lock();
            (s.dir().to_path_buf(), s.signer(), s.stopped())
        };
        let paired = key.as_ref().ok().and_then(|k| Paired::read(&dir, k));
        let state = match (&paired, &key) {
            _ if stopped => Some("stopped"),
            (_, Err(_)) => Some("waiting_for_key"),
            (None, _) => Some("unpaired"),
            (Some(p), Ok(_)) if revoked.as_ref() == Some(p) => Some("revoked"),
            _ => None,
        };
        if matches!(state, Some("unpaired" | "revoked")) {
            shared.lock().work.end_all(None);
        }
        if let Some(state) = state {
            set_state(shared, state, None);
            nap(IDLE, quit);
            continue;
        }
        let (paired, key) = (paired.expect("checked"), key.expect("checked"));
        set_state(shared, "connecting", None);
        match session(
            shared,
            &dir,
            &paired,
            &key,
            quit,
            (&mut backoff, waits.steady),
            &mut unread,
        ) {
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

/// Sleep `d`, waking early when the node quits. The data connection (`data.rs`) waits with it too.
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

/// Read frames until one of `kind`; a close ends it with its code, and `over` ends it early.
fn expect(ws: &mut Socket, kind: &str, over: &dyn Fn() -> bool) -> Result<Value, End> {
    let until = Instant::now() + AUTH_WAIT;
    while Instant::now() < until {
        if over() {
            let _ = ws.close(None);
            return Err(End::Again);
        }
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

/// One connection, from sign-in until it ends. The backoff starts over only once a connection
/// stayed up for `steady`, so a server that signs the node in and drops it at once doesn't
/// get a reconnect every second.
fn session(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    key: &NodeKey,
    quit: &AtomicBool,
    (backoff, steady): (&mut Backoff, Duration),
    unread: &mut Unread,
) -> End {
    // Ends the connection when everything is stopped, the node quits or its pairing changes.
    let over = || {
        quit.load(Ordering::SeqCst)
            || shared.lock().stopped()
            || Paired::read(dir, key).as_ref() != Some(p)
    };
    let mut up: Option<Instant> = None;
    let mut run = || -> Result<End, End> {
        let base = p
            .server
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let mut ws = crate::relay::connect(&format!("{base}/api/nodes/connect?user={}", p.user))
            .map_err(End::Dropped)?;
        let challenge = expect(&mut ws, "challenge", &over)?;
        let nonce = challenge["nonce"].as_str().unwrap_or_default();
        let sig = key.sign(&connecting(&p.server, &p.user, &p.node, nonce));
        send(&mut ws, json!({"type": "auth", "node": p.node, "sig": sig}))?;
        let hello = expect(&mut ws, "hello", &over)?;
        up = Some(Instant::now());
        let ms = |k: &str, d: u64| Duration::from_millis(hello[k].as_u64().unwrap_or(d));
        let ping = ms("ping_ms", 15_000).clamp(Duration::from_millis(50), Duration::from_secs(60));
        let dead = ms("offline_ms", 45_000).max(ping * 2);
        set_state(shared, "online", None);
        {
            let mut s = shared.lock();
            s.work.connected(hello["lease_ms"].as_u64());
            s.live = Some((p.clone(), BTreeSet::new()));
        }
        follow_loop(shared, dir, &mut ws, (ping, dead), &over, unread)
    };
    let end = run().unwrap_or_else(|e| e);
    shared.lock().live = None;
    if up.is_some_and(|t| t.elapsed() >= steady) {
        backoff.reset();
    }
    end
}

/// Append `event` to the project's events in `projects/<id>.jsonl`, the node's plain copy of what
/// the server sent it. An event is kept there before its number is saved as had, so attaching
/// again never skips one the node didn't keep. A message deleted on the server goes from the copy.
fn keep(dir: &Path, project: &str, event: &Value) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    if !valid_project(project) {
        return Err(std::io::Error::other("not a room id"));
    }
    let folder = dir.join("projects");
    std::fs::create_dir_all(&folder)?;
    if event["kind"] == "message_deleted" {
        drop_message(&folder.join(format!("{project}.jsonl")), event)?;
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(folder.join(format!("{project}.jsonl")))?;
    // After a line cut short, on a line of its own.
    let mut last = *b"\n";
    if f.metadata()?.len() > 0 {
        f.seek(SeekFrom::End(-1))?;
        f.read_exact(&mut last)?;
    }
    if last != *b"\n" {
        writeln!(f)?;
    }
    writeln!(f, "{event}")?;
    f.sync_data()
}

/// Take the message `gone` says its writer deleted out of the copy at `path`, in one step, so a
/// crash leaves the old copy or the new one.
fn drop_message(path: &Path, gone: &Value) -> std::io::Result<()> {
    // A line cut short by a full disk may not be text; the rest still is.
    let kept = match std::fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        r => String::from_utf8_lossy(&r?).into_owned(),
    };
    let id = gone["data"]["id"].as_str().unwrap_or_default();
    let is_it = |line: &str| {
        match serde_json::from_str::<Value>(line) {
            Ok(e) => e["kind"] == "message" && e["data"]["id"] == *id && e["by"] == gone["by"],
            // One cut short: its words may be in it.
            Err(_) => !id.is_empty() && line.contains(id),
        }
    };
    if !kept.lines().any(is_it) {
        return Ok(());
    }
    let left: String = (kept.split_inclusive('\n').filter(|l| !is_it(l))).collect();
    let tmp = path.with_extension("jsonl.tmp");
    std::fs::File::create(&tmp).and_then(|mut f| {
        std::io::Write::write_all(&mut f, left.as_bytes())?;
        f.sync_data()
    })?;
    std::fs::rename(&tmp, path)
}

/// Attach each followed project since its number, then keep the connection: ping, keep events,
/// and attach or detach as the followed projects change. A project the server couldn't read
/// stays followed and is attached again once its wait is over.
fn follow_loop(
    shared: &Shared,
    dir: &Path,
    ws: &mut Socket,
    (ping, dead): (Duration, Duration),
    over: &dyn Fn() -> bool,
    unread: &mut Unread,
) -> Result<End, End> {
    // The lock is held only to read or change what is followed: socket writes and the disk's
    // syncs happen outside it, so a stalled server or a slow disk never holds up Stop or status.
    let mut attached: BTreeMap<String, bool> = BTreeMap::new();
    // The projects this connection attached and the server hasn't ended. The server doesn't answer
    // a detach, so events of one unfollowed since can still come. They are kept: one left out
    // would be missing for good if the project is followed again and a later one is kept.
    let mut sent: BTreeSet<String> = BTreeSet::new();
    // The first attach goes through the loop's refollow like every later one, so a project
    // still waiting out an unread backoff isn't attached at once.
    shared.lock().refollow = true;
    let (mut pinged, mut heard) = (Instant::now(), Instant::now());
    loop {
        if over() {
            let _ = ws.close(None);
            return Ok(End::Again);
        }
        if unread.due() {
            shared.lock().refollow = true;
        }
        let changed = {
            let mut s = shared.lock();
            std::mem::take(&mut s.refollow).then(|| {
                for project in std::mem::take(&mut s.follow.dropped) {
                    unread.forget(&project);
                }
                let add: Vec<(String, u64)> = s
                    .follow
                    .projects
                    .iter()
                    .filter(|(p, _)| !attached.contains_key(*p) && !unread.waiting(p))
                    .map(|(p, n)| (p.clone(), *n))
                    .collect();
                let gone: Vec<String> = attached
                    .keys()
                    .filter(|k| !s.follow.projects.contains_key(*k))
                    .cloned()
                    .collect();
                (add, gone)
            })
        };
        if let Some((add, gone)) = changed {
            for (project, since) in add {
                send(
                    ws,
                    json!({"type": "attach", "project": project, "since": since}),
                )?;
                sent.insert(project.clone());
                attached.insert(project, false);
            }
            for project in gone {
                send(ws, json!({"type": "detach", "project": project}))?;
                attached.remove(&project);
            }
            publish(shared, &attached);
        }
        let asks = {
            let mut s = shared.lock();
            let s = &mut *s;
            let followed = &s.follow.projects;
            // One no longer followed has no Stops to wait for: the server says with its answer to a
            // finish whether one came first, and gives no lease there.
            let heard = |p: &str| (attached.get(p).copied()).unwrap_or(!followed.contains_key(p));
            s.work.to_send(&heard)
        }
        .map_err(|e| End::Dropped(format!("couldn't save the node's work: {e}")))?;
        for ask in asks {
            send(ws, ask)?;
        }
        if pinged.elapsed() >= ping || shared.lock().work.wants_ping() {
            let next = {
                let mut s = shared.lock();
                let running = s.agents.working();
                s.work.ping(&|a| running.iter().any(|r| r.id == a))
            };
            send(ws, next)?;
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
        match v["type"].as_str().unwrap_or_default() {
            "event" => {
                let followed = shared.lock().follow.projects.get(&project).copied();
                let since =
                    followed.or_else(|| sent.contains(&project).then(|| last_kept(dir, &project)));
                if let (Some(n), Some(since)) = (v["seq"].as_u64(), since) {
                    if n > since {
                        // Only this loop appends events, so keeping one needs no lock.
                        if let Err(e) = keep(dir, &project, &v) {
                            return Err(End::Dropped(format!("couldn't keep an event: {e}")));
                        }
                        let mut s = shared.lock();
                        // One not followed now has no number to save: [`Follow::set`] reads it from
                        // the events kept.
                        if s.follow.projects.contains_key(&project) {
                            s.follow.projects.insert(project.clone(), n);
                            if let Err(e) = s.follow.save(dir) {
                                return Err(End::Dropped(format!(
                                    "couldn't save an event's number: {e}"
                                )));
                            }
                        }
                    }
                }
            }
            "live" => {
                if let Some(l) = attached.get_mut(&project) {
                    *l = true;
                    unread.backoff.remove(&project);
                }
            }
            // Only for a project this connection has attached now: one for a project already
            // waiting, or detached since, starts no wait of its own.
            "detached" if v["reason"] == "unread" && attached.contains_key(&project) => {
                attached.remove(&project);
                if shared.lock().follow.projects.contains_key(&project) {
                    unread.failed(&project);
                }
            }
            // Only for a project this connection has attached: a late answer to the node's own
            // detach doesn't undo a follow made since.
            "detached" if attached.remove(&project).is_some() => {
                sent.remove(&project);
                unread.forget(&project);
                let mut s = shared.lock();
                s.follow.projects.remove(&project);
                let _ = s.follow.save(dir);
                s.work.end_all(Some(&project));
                let reason = v["reason"].as_str().unwrap_or_default();
                let _ = s.record(
                    json!({"kind": "server.detached", "project": project, "reason": reason}),
                );
            }
            "leases" => (shared.lock().work.leases(&project, &v))
                .map_err(|e| End::Dropped(format!("couldn't save a Stop: {e}")))?,
            "answer" | "refused" => (shared.lock().work.answered(&v))
                .map_err(|e| End::Dropped(format!("couldn't save an answer: {e}")))?,
            _ => {}
        }
        publish(shared, &attached);
    }
}

/// Say, in the node's status, each followed project's number and whether it is live.
fn publish(shared: &Shared, attached: &BTreeMap<String, bool>) {
    let mut s = shared.lock();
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
    if let Some((_, live)) = &mut s.live {
        *live = (attached.iter().filter(|(_, l)| **l))
            .map(|(k, _)| k.clone())
            .collect();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_for_what_isnt_a_room_id_is_never_written() {
        let dir = tempfile::tempdir().unwrap();
        let event = json!({"type": "event", "seq": 1});
        assert!(keep(dir.path(), "../outside", &event).is_err());
        assert!(!dir.path().join("outside.jsonl").exists());
        keep(dir.path(), &"a".repeat(32), &event).unwrap();
    }

    #[test]
    fn a_line_cut_short_stops_neither_the_copy_nor_a_delete() {
        let dir = tempfile::tempdir().unwrap();
        let project = "a".repeat(32);
        let file = dir.path().join(format!("projects/{project}.jsonl"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let mut cut =
            br#"{"kind":"message","by":"ada","data":{"id":"m1","text":"my password "#.to_vec();
        cut.push(0xe2);
        std::fs::write(&file, &cut).unwrap();
        let next = json!({"kind": "message", "by": "ada", "data": {"id": "m2", "text": "stays"}});
        keep(dir.path(), &project, &next).unwrap();
        let gone = json!({"kind": "message_deleted", "by": "ada", "data": {"id": "m1"}});
        keep(dir.path(), &project, &gone).unwrap();
        let kept = std::fs::read_to_string(&file).unwrap();
        assert_eq!(kept, format!("{next}\n{gone}\n"));
    }

    #[test]
    fn a_message_deleted_on_the_server_goes_from_the_nodes_copy() {
        let dir = tempfile::tempdir().unwrap();
        let project = "a".repeat(32);
        let message = |id: &str, text: &str| json!({"type": "event", "kind": "message", "by": "ada", "data": {"id": id, "text": text}});
        keep(dir.path(), &project, &message("m1", "my password")).unwrap();
        keep(dir.path(), &project, &message("m2", "stays")).unwrap();
        let gone =
            json!({"type": "event", "kind": "message_deleted", "by": "ada", "data": {"id": "m1"}});
        let file = dir.path().join(format!("projects/{project}.jsonl"));
        let mut other = gone.clone();
        other["by"] = json!("eve");
        keep(dir.path(), &"c".repeat(32), &message("m1", "my password")).unwrap();
        keep(dir.path(), &"c".repeat(32), &other).unwrap();
        let theirs =
            std::fs::read_to_string(file.with_file_name(format!("{}.jsonl", "c".repeat(32))))
                .unwrap();
        assert!(theirs.contains("my password"), "only its writer deletes it");
        keep(dir.path(), &project, &gone).unwrap();
        let kept =
            std::fs::read_to_string(dir.path().join(format!("projects/{project}.jsonl"))).unwrap();
        assert_eq!(kept, format!("{}\n{gone}\n", message("m2", "stays")));
        keep(dir.path(), &"b".repeat(32), &gone).unwrap();
    }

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
        let (mut f, none) = (Follow::default(), BTreeMap::new());
        f.set(dir.path(), std::slice::from_ref(&a), &none, None, &[])
            .unwrap();
        f.projects.insert(a.clone(), 7);
        f.set(dir.path(), &[a.clone(), b.clone()], &none, None, &[])
            .unwrap();
        assert_eq!(f.projects[&a], 7, "kept");
        assert_eq!(f.projects[&b], 0, "new from the start");
        assert!(f
            .set(dir.path(), &["../x".into()], &none, None, &[])
            .is_err());
        assert_eq!(
            Follow::read(dir.path()),
            f,
            "saved, and kept as it was on a refusal"
        );
    }

    #[test]
    fn the_last_event_kept_is_found_past_a_line_cut_short_and_a_long_one() {
        let dir = tempfile::tempdir().unwrap();
        let a = "a".repeat(32);
        assert_eq!(last_kept(dir.path(), &a), 0, "none kept yet");
        let file = dir.path().join(format!("projects/{a}.jsonl"));
        let event = |seq: u64, text: &str| json!({"type": "event", "seq": seq, "text": text});
        keep(dir.path(), &a, &event(3, "")).unwrap();
        assert_eq!(last_kept(dir.path(), &a), 3);
        // Longer than the first read, so that begins inside it.
        keep(dir.path(), &a, &event(7, &"x".repeat(3 * TAIL as usize))).unwrap();
        assert_eq!(last_kept(dir.path(), &a), 7);
        // Cut short, in the middle of a letter too.
        let mut bytes = std::fs::read(&file).unwrap();
        bytes.extend(b"{\"type\":\"event\",\"seq\":8,\"text\":\"caf\xc3");
        std::fs::write(&file, &bytes).unwrap();
        assert_eq!(last_kept(dir.path(), &a), 7);
        std::fs::write(&file, "not an event\n").unwrap();
        assert_eq!(last_kept(dir.path(), &a), 0);
    }

    #[test]
    fn an_event_after_a_line_cut_short_is_kept_on_a_line_of_its_own() {
        let a = "a".repeat(32);
        let event = |seq: u64| json!({"type": "event", "seq": seq});
        // Cut in the middle of event 8, which the server sends again, and just before its newline.
        for (cut, again) in [("{\"type\":\"event\",\"se", 8), (&*event(8).to_string(), 9)] {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join(format!("projects/{a}.jsonl"));
            keep(dir.path(), &a, &event(7)).unwrap();
            let kept = std::fs::read_to_string(&file).unwrap();
            std::fs::write(&file, kept + cut).unwrap();
            assert_eq!(last_kept(dir.path(), &a) + 1, again);
            for seq in again..=10 {
                keep(dir.path(), &a, &event(seq)).unwrap();
            }
            let kept: Vec<u64> = (std::fs::read_to_string(&file).unwrap().lines())
                .filter_map(|l| serde_json::from_str::<Value>(l).ok()?["seq"].as_u64())
                .collect();
            assert_eq!(kept, [7, 8, 9, 10], "after {cut}");
        }
    }

    #[test]
    fn a_project_unfollowed_stays_dropped_when_followed_again_before_the_connection_looks() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let mut f = Follow::default();
        let none = BTreeMap::new();
        f.set(dir.path(), &[a.clone(), b.clone()], &none, None, &[])
            .unwrap();
        assert!(f.dropped.is_empty());
        f.set(dir.path(), std::slice::from_ref(&b), &none, None, &[])
            .unwrap();
        f.set(dir.path(), &[a.clone(), b.clone()], &none, None, &[])
            .unwrap();
        assert_eq!(f.dropped, BTreeSet::from([a.clone()]));
        // Only the connection's own record: the saved file has the projects alone.
        let saved = Follow::read(dir.path());
        assert_eq!(saved.projects, f.projects);
        assert!(saved.dropped.is_empty());
    }
}
