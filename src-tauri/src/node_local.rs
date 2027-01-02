//! This Mac's own Yoke node, as the app reaches it: started under launchd when it isn't running,
//! and asked through its local socket. Agents started here run under the node, not kitchen, and
//! the app's Stop reaches them through the node's own `stop`.
//!
//! A running node older than the one this app carries is replaced only while no agent runs on it:
//! the node holds its agents' connections, so a restart would end them. Until then the older one
//! keeps working, and takes new agents.

use crate::guest::{Said, Taken};
use crate::yoked::agents::{self, Agent};
use crate::yoked::contract::{self, Message};
use crate::yoked::server::VERSION;
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

/// How long one request to the node may take: a Stop waits out each agent's grace period.
const ASK_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a read of every agent that may run waits for the node. The phone's look, which also
/// carries its chats and questions, waits on it.
const LIVE_TIMEOUT: Duration = Duration::from_secs(5);
/// What [`ask`] says when nothing listens on the node's socket: [`ensure`] then installs it.
pub const NOT_RUNNING: &str = "This Mac's Yoke node isn't running.";

/// How [`ask`] begins the node's refusal of a request.
const REFUSED: &str = "This Mac's Yoke node refused: ";
/// How long the Stop follower waits before it first sends a state the node didn't confirm again.
/// Each further try waits twice as long, up to [`RETRY_CAP`].
const RETRY: Duration = Duration::from_secs(5);
/// The longest the Stop follower waits between tries of one state. A Stop waiting on a node that
/// isn't running still goes within [`RETRY`] of that node answering again: the follower looks
/// for it that often.
const RETRY_CAP: Duration = Duration::from_secs(60);
/// How long a node just loaded under launchd gets to answer.
const START_TIMEOUT: Duration = Duration::from_secs(10);
/// What an install says of a node that didn't answer in its time.
const DIDNT_START: &str = "This Mac's Yoke node didn't start.";
/// How often the app looks again whether an older node can be replaced.
const UPDATE_EVERY: Duration = Duration::from_secs(60);
/// How often a wait on the node looks again.
const LOOK: Duration = Duration::from_millis(50);

/// Held while the app installs the node or makes sure it runs, one at a time. A start lets go of it
/// once it is in [`AT_NODE`], so starts wait on the node side by side; no node is taken away while
/// one is there.
static NODE: Mutex<()> = Mutex::new(());

/// The starts and messages this app is waiting on a node to answer. One is added only while
/// [`NODE`] is held.
static AT_NODE: Mutex<Vec<Waiting>> = Mutex::new(Vec::new());

struct Waiting {
    id: u64,
    /// The node's folder.
    dir: PathBuf,
    /// Whether everything was stopped since it was sent.
    stopped: bool,
}

fn at_node() -> MutexGuard<'static, Vec<Waiting>> {
    AT_NODE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether the node in `dir` still has a start to answer.
fn starting(dir: &Path) -> bool {
    at_node().iter().any(|w| w.dir == dir)
}

/// Whether the node in `dir` still has a start sent before everything was stopped. A node from
/// before it kept count of that itself refuses such a start only while it is stopped, so it isn't
/// resumed until it has answered.
fn start_before_stop(dir: &Path) -> bool {
    at_node().iter().any(|w| w.stopped && w.dir == dir)
}

/// A start at the node in `dir`, until this is dropped.
struct AtNode(u64);

impl AtNode {
    fn new(dir: &Path) -> AtNode {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let id = N.fetch_add(1, Ordering::Relaxed);
        at_node().push(Waiting {
            id,
            dir: dir.to_path_buf(),
            stopped: false,
        });
        AtNode(id)
    }
}

impl Drop for AtNode {
    fn drop(&mut self) {
        at_node().retain(|w| w.id != self.0);
    }
}

/// [`NODE`], unless it's held now.
fn node_free() -> Option<MutexGuard<'static, ()>> {
    match NODE.try_lock() {
        Ok(held) => Some(held),
        Err(TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(TryLockError::WouldBlock) => None,
    }
}

/// A request id no earlier request used.
pub(crate) fn new_id(what: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!(
        "app-{what}-{ms}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    )
    .replace('.', "-")
}

/// How long one sending of a message waits. It can be sent again for the same answer, and until this
/// returns the joined project's other messages wait, and the host's Stop with them.
const MESSAGE_ANSWER: Duration = Duration::from_secs(5);

/// How long the app waits for the node's answer to `method`.
fn answer_within(method: &str) -> Duration {
    match method {
        "agent.message" => MESSAGE_ANSWER,
        _ => ASK_TIMEOUT,
    }
}

/// What sending a request to a node once came to.
pub enum Sent {
    /// The node's response, which may say to send it again (`retry: true`).
    Answer { ok: bool, body: Map<String, Value> },
    /// No node took it: none was running, or `yoked call` exited [`contract::CALL_NOT_RUNNING`].
    NotTaken(String),
    /// It went and no answer came, so the node may have taken it.
    Unanswered(String),
}

/// How often a request that starts something is sent again, and for how long: past the time a
/// node being replaced takes no starts, and past one answer that never came.
const RESEND: (Duration, Duration) = (
    Duration::from_secs(1),
    ASK_TIMEOUT.saturating_add(contract::REPLACING_FOR),
);

/// `send` `ask` until a node answers it for good. Every sending is the same request, id and all,
/// so a node that took one that seemed lost answers for that one and runs nothing twice. Once
/// `go_on` says no it isn't sent again: a start sent before a Stop must not reach a node after it.
pub fn resend(
    ask: &Message,
    (every, wait): (Duration, Duration),
    go_on: &dyn Fn() -> bool,
    send: &mut dyn FnMut(&Message) -> Sent,
) -> Result<Map<String, Value>, String> {
    let until = Instant::now() + wait;
    loop {
        if !go_on() {
            return Err("Everything was stopped before this Mac's Yoke node answered, so it wasn't asked again.".into());
        }
        let why = match send(ask) {
            Sent::Answer { ok: true, body } => return Ok(body),
            Sent::Answer { body, .. } => {
                let why = refused(&body);
                if body.get("retry") != Some(&Value::Bool(true)) {
                    return Err(why);
                }
                why
            }
            Sent::NotTaken(why) | Sent::Unanswered(why) => why,
        };
        if Instant::now() + every >= until {
            return Err(why);
        }
        std::thread::sleep(every);
    }
}

/// Whether a node that didn't say yes can't tell whether it did what it was asked.
fn unsure(body: &Map<String, Value>) -> bool {
    body.get("state").and_then(Value::as_str) == Some("unknown")
}

fn refused(body: &Map<String, Value>) -> String {
    if unsure(body) {
        return "This Mac's Yoke node ended before it could say how this went, so it may have been done. Check before you try again.".into();
    }
    let why = body.get("error").and_then(Value::as_str).unwrap_or("");
    format!("{REFUSED}{why}")
}

/// Ask the node listening in `dir` one request, once: its response body when it answers `ok`, else
/// its error in the node's words.
pub fn ask(dir: &Path, method: &str, params: Value) -> Result<Map<String, Value>, String> {
    ask_within(dir, method, params, None)
}

/// [`ask`], giving up after `limit` when that is sooner.
fn ask_within(
    dir: &Path,
    method: &str,
    params: Value,
    limit: Option<Duration>,
) -> Result<Map<String, Value>, String> {
    ask_hearing(dir, method, params, limit, &mut Map::new())
}

/// [`ask_within`], keeping the node's answer to `connect` in `connected`.
fn ask_hearing(
    dir: &Path,
    method: &str,
    params: Value,
    limit: Option<Duration>,
    connected: &mut Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let id = new_id(method.split('.').next_back().unwrap_or("ask"));
    match send_hearing(
        dir,
        &Message::request(&id, method, params),
        limit,
        connected,
    ) {
        Sent::Answer { ok: true, body } => Ok(body),
        Sent::Answer { body, .. } => Err(refused(&body)),
        Sent::NotTaken(why) | Sent::Unanswered(why) => Err(why),
    }
}

/// Send the request `m` to the node listening in `dir`.
fn send(dir: &Path, m: &Message) -> Sent {
    send_hearing(dir, m, None, &mut Map::new())
}

/// [`send`], giving up after `limit` when that is sooner, and keeping the node's answer to `connect`
/// in `connected`.
fn send_hearing(
    dir: &Path,
    m: &Message,
    limit: Option<Duration>,
    connected: &mut Map<String, Value>,
) -> Sent {
    use std::io::ErrorKind::{ConnectionRefused, NotFound};
    let Message::Request { id, method, .. } = m else {
        unreachable!("only requests are sent")
    };
    let conn = match UnixStream::connect(dir.join(contract::CALL_SOCKET)) {
        Ok(c) => c,
        Err(e) if matches!(e.kind(), NotFound | ConnectionRefused) => {
            return Sent::NotTaken(NOT_RUNNING.to_string())
        }
        Err(e) => return Sent::NotTaken(format!("Can't reach this Mac's Yoke node: {e}")),
    };
    // One deadline for the whole answer: the node's pings don't extend it.
    let until = Instant::now() + answer_within(method);
    let mut out = match conn.try_clone() {
        Ok(out) => out,
        Err(e) => return Sent::NotTaken(e.to_string()),
    };
    let connect = Message::request(
        "c0",
        "connect",
        json!({"versions": [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX], "client": "app"}),
    );
    for m in [&connect, m] {
        if let Err(e) = writeln!(out, "{}", m.to_line()) {
            return Sent::Unanswered(e.to_string());
        }
    }
    let until = limit.map_or(until, |l| until.min(Instant::now() + l));
    let late = || Sent::Unanswered("This Mac's Yoke node didn't answer in time.".into());
    let mut input = BufReader::new(conn);
    let mut line = String::new();
    loop {
        line.clear();
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return late();
        }
        let _ = input.get_ref().set_read_timeout(Some(left));
        match input.read_line(&mut line) {
            Ok(0) => return Sent::Unanswered("This Mac's Yoke node closed the connection.".into()),
            Ok(_) => {}
            Err(_) => return late(),
        }
        let Ok(Message::Response { id: rid, ok, body }) = Message::parse(line.trim()) else {
            continue;
        };
        if rid == "c0" && ok {
            *connected = body;
            continue;
        }
        if rid == "c0" || rid == *id {
            return Sent::Answer { ok, body };
        }
    }
}

/// The server, node id and account this Mac's node is paired as, as `node.status` reports them:
/// the node reads `server.json` with its own key and ignores a file it didn't sign, so unlike the
/// file itself, which any process of the person's can edit, this is the pairing the node saved.
/// An older node doesn't name the account. `None` when the node holds no pairing it signed. A node that can't read
/// its key can't check its pairing either, so that is an error, not `None`.
pub fn paired(dir: &Path) -> Result<Option<(String, String, Option<String>)>, String> {
    let body = ask(dir, "node.status", json!({}))?;
    match body.get("key").and_then(Value::as_str) {
        None | Some("ready") => {}
        Some("locked") => return Err(crate::yoked::server::LOCKED.into()),
        Some("waiting") => return Err(KEY_WAITING.into()),
        Some(_) => return Err(
            "This Mac's Yoke node can't read its key, so it can't tell whether this Mac is paired."
                .into(),
        ),
    }
    Ok(body.get("paired").and_then(|p| {
        let server = p.get("server")?.as_str()?.to_string();
        let node = p.get("node")?.as_str()?.to_string();
        let user = p.get("user").and_then(Value::as_str).map(str::to_string);
        Some((server, node, user))
    }))
}

/// The server's id for this Mac's node, for marking `user`'s row for it in a list: the pairing
/// the node vouches for or, when it can't say, the one `server.json` names, and only while it is
/// `user`'s. Two accounts can pair the same node; it is the last one's. Never act on it.
pub fn this_node(dir: &Path, user: &str) -> Option<String> {
    let file = crate::yoked::pairing::Paired::unverified(dir);
    let (node, owner) = match paired(dir) {
        // An older node names no account: the file's, while it names the same node.
        Ok(p) => p.map(|(_, node, owner)| {
            let owner = owner.or_else(|| file.filter(|f| f.node == node).map(|f| f.user));
            (node, owner)
        })?,
        Err(_) => file.map(|p| (p.node, Some(p.user)))?,
    };
    (owner.as_deref() == Some(user)).then_some(node)
}

const KEY_WAITING: &str = "This Mac's Yoke node is still reading its key.";

use crate::yoked::pairing::PAIRED_TO_ANOTHER;

/// The server and node id Unpair acts on for `user`: the node's own pairing, and only while it
/// says it is theirs, since unpairing makes the node forget it for whoever paired it last. The
/// node is started and brought up to date with `start` first, as Pair does, and given a moment
/// to read its key. `None` when it holds no pairing.
pub fn to_unpair(
    dir: &Path,
    user: &str,
    start: impl FnOnce() -> Result<(), String>,
) -> Result<Option<(String, String)>, String> {
    start()?;
    let mut tries = 0;
    let found = loop {
        match paired(dir) {
            Err(e) if e == KEY_WAITING && tries < 20 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(250));
            }
            other => break other?,
        }
    };
    match found {
        None => Ok(None),
        Some((server, node, Some(owner))) if owner == user => Ok(Some((server, node))),
        Some((_, _, Some(_))) => Err(PAIRED_TO_ANOTHER.into()),
        // Only an older node that still runs agents is left in place by `start`.
        Some((_, _, None)) => Err(
            "This Mac's Yoke node is older than the app and still runs agents, so it can't say which account it's paired with. Try again once they stop."
                .into(),
        ),
    }
}

/// This Mac's node's public key, as the node gives it on connecting: which of the person's Macs
/// is this one, whatever pairing it saved. The node is started with `start` first and given a
/// moment to read its key; a node with no key to give is an error, never a guess.
pub fn this_key(dir: &Path, start: impl FnOnce() -> Result<(), String>) -> Result<String, String> {
    start()?;
    let mut tries = 0;
    loop {
        let mut connected = Map::new();
        let status = ask_hearing(dir, "node.status", json!({}), None, &mut connected)?;
        if let Some(key) = connected.get("key").and_then(Value::as_str) {
            return Ok(key.to_string());
        }
        if status.get("key").and_then(Value::as_str) != Some("waiting") || tries >= 20 {
            return Err(NO_KEY.into());
        }
        tries += 1;
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Why Yoke can't tell which of the person's Macs this one is.
const NO_KEY: &str = "Yoke couldn't tell which Mac this is, because its Yoke node has no key yet. Nothing was removed. Try again in a moment.";

/// Make sure this Mac's node runs, and is the app's own version unless agents run on an older
/// one. It needs no pairing.
pub fn ensure(home: &Path) -> Result<(), String> {
    let _held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    ensure_from(
        home,
        &bundled()?,
        Path::new("/bin/launchctl"),
        START_TIMEOUT,
    )
}

/// The node this Mac runs, against the one the app carries.
#[derive(Debug, PartialEq)]
enum Found {
    Missing,
    /// As new as the app's, or the app carries none to replace it with.
    Current,
    /// Older, and no agent runs on it. It takes no starts now, so it can be replaced.
    Older,
    /// Older, and an agent may run on it.
    OlderBusy,
}

/// Whether the app replaces a node that says `status` of itself: an older one, one that asks for
/// Touch ID before it starts an agent (`confirms_starts`, which only builds before a release said),
/// and for a released app any development build, which never asks for it at all.
fn outdated(status: &Map<String, Value>, released: bool) -> bool {
    let version = status.get("node").and_then(Value::as_str).unwrap_or("");
    let on = |k: &str| status.get(k) == Some(&Value::Bool(true));
    crate::machines::older(version, VERSION)
        || on("confirms_starts")
        || released && on("development")
}

fn find(dir: &Path, bundled: &Path) -> Result<Found, String> {
    let status = match ask(dir, "node.status", json!({})) {
        Ok(s) => s,
        Err(e) if e == NOT_RUNNING => return Ok(Found::Missing),
        Err(e) => return Err(e),
    };
    if !outdated(&status, !crate::yoked::confirm::DEVELOPMENT) || !bundled.is_file() {
        return Ok(Found::Current);
    }
    Ok(if idle(dir) {
        Found::Older
    } else {
        Found::OlderBusy
    })
}

/// Whether no agent runs on the node answering in `dir`; from a yes on, it takes no starts.
fn idle(dir: &Path) -> bool {
    // One this app is still starting isn't listed yet, and a node too old for `node.replace`
    // can't say so.
    if starting(dir) {
        return false;
    }
    // A list that can't be read may hold a running agent.
    let idle = ask(dir, "agent.list", json!({}))
        .ok()
        .and_then(|mut b| serde_json::from_value::<Vec<Agent>>(b.remove("agents")?).ok())
        .is_some_and(|agents| agents::none_may_run(&agents, listed));
    // The node has the last word, as a start from another Mac may have just come; it refuses
    // them from here on. One too old to know `node.replace` goes by its list.
    idle && replaceable(dir)
}

/// This Mac's processes, as [`idle`] reads them.
fn listed() -> Option<Vec<crate::yoked::tree::Proc>> {
    #[cfg(test)]
    if let Some(listed) = tests::LISTING.get() {
        return listed();
    }
    crate::yoked::tree::listed()
}

/// The node's launchd agent file.
fn plist_of(home: &Path) -> PathBuf {
    home.join(format!(
        "Library/LaunchAgents/{}.plist",
        contract::LAUNCHD_LABEL
    ))
}

/// The person's launchd session.
fn domain() -> String {
    // SAFETY: getuid has no preconditions.
    format!("gui/{}", unsafe { libc::getuid() })
}

/// The node's launchd agent in the person's session.
fn label() -> String {
    format!("{}/{}", domain(), contract::LAUNCHD_LABEL)
}

/// `yoked install --from BIN`: install `bin` as the app would at launch (only when no node
/// answers, or an older one no agent runs on), and say what happened.
pub fn install_from(home: &Path, bin: &Path) -> Result<String, String> {
    let _held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    install_with(home, bin, Path::new("/bin/launchctl"), START_TIMEOUT)
}

fn install_with(
    home: &Path,
    bin: &Path,
    launchctl: &Path,
    wait: Duration,
) -> Result<String, String> {
    if !bin.is_file() {
        return Err(format!("{} isn't a file.", bin.display()));
    }
    match find(&contract::dir(home), bin)? {
        Found::Current => Ok("This Mac's node is already as new as the app's; it was left as it is.".into()),
        Found::OlderBusy => Err("An agent runs on this Mac's older node, so it wasn't replaced. Stop its agents, then try again.".into()),
        found @ (Found::Missing | Found::Older) => {
            match install(home, bin, launchctl, wait, matches!(found, Found::Older)) {
                Ok(()) => Ok(format!("Installed {} as this Mac's node.", bin.display())),
                Err(e) if e == BUSY_NOW => Err("An agent started on this Mac's older node meanwhile, so it wasn't replaced. Stop its agents, then try again.".into()),
                Err(e) => Err(e),
            }
        }
    }
}

/// `yoked uninstall`: unload the node's launchd agent and remove it and the node's binary,
/// unless an agent runs on it. The node's files (its pairing and project logs) stay. One that died
/// can't say whether an agent it started still runs, so it is removed and the answer says that,
/// as does the error when it can't be removed.
pub fn uninstall(home: &Path) -> Result<String, String> {
    let _held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    uninstall_with(home, Path::new("/bin/launchctl"))
}

fn uninstall_with(home: &Path, launchctl: &Path) -> Result<String, String> {
    let dir = contract::dir(home);
    // One too old to know node.status still runs; the agent list decides.
    let running = match ask(&dir, "node.status", json!({})) {
        Ok(_) => true,
        Err(e) if e == NOT_RUNNING => false,
        Err(e) if e.starts_with(REFUSED) => true,
        Err(e) => return Err(format!("this Mac's node didn't answer: {e}")),
    };
    let died = !running && died(home);
    if running && !idle(&dir) {
        return Err("An agent runs on this Mac's node, so it wasn't removed. Stop its agents, then try again.".into());
    }
    let out = std::process::Command::new(launchctl)
        .args(["bootout", &label()])
        .output();
    // One not running may not be loaded either, which launchctl calls a failure.
    if running && !out.is_ok_and(|o| o.status.success()) {
        // It still runs, so it gets back the starts `idle` asked it to refuse.
        let _ = ask(&dir, "node.replace", json!({"cancel": true}));
        return Err(
            "launchd didn't stop this Mac's node, so it wasn't removed and still runs.".into(),
        );
    }
    let (plist, binary) = (plist_of(home), contract::binary(home));
    // `died` goes by the launchd agent, so a dead node's goes last: a run after one that failed
    // still warns. A node stopped here ran no agent, so its launchd agent goes first.
    let (files, may_run) = if died {
        ([binary, plist], " The node wasn't running, so it couldn't say which agents it had started: some may still be running.")
    } else {
        ([plist, binary], "")
    };
    for f in files {
        match std::fs::remove_file(&f) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("couldn't remove {}: {e}.{may_run}", f.display()))
            }
            _ => {}
        }
    }
    Ok(format!(
        "Removed this Mac's node; its files in {} stay.{may_run}",
        dir.display()
    ))
}

/// Whether the node says it can be replaced now, which also has it refuse starts for a while. A
/// node too old to know the question goes by its list; any other refusal, or no answer, counts
/// as busy.
fn replaceable(dir: &Path) -> bool {
    match ask(dir, "node.replace", json!({})) {
        Ok(b) => b.get("replacing") == Some(&Value::Bool(true)),
        Err(e) => doesnt_know(&e, "node.replace"),
    }
}

fn doesnt_know(e: &str, method: &str) -> bool {
    e.strip_prefix(REFUSED) == Some(contract::not_taken(method).as_str())
}

/// An agent started on the older node while the new one was being copied: it stays, and is
/// replaced once no agent runs on it.
const BUSY_NOW: &str = "an agent started on this Mac's node meanwhile";

/// The `yoked` built beside the app.
fn bundled() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(exe.with_file_name("yoked"))
}

/// Make sure this Mac's node runs, and is the app's own version unless agents run on an older
/// one. It needs no pairing. The caller holds [`NODE`].
fn ensure_from(
    home: &Path,
    bundled: &Path,
    launchctl: &Path,
    wait: Duration,
) -> Result<(), String> {
    let dir = contract::dir(home);
    match find(&dir, bundled)? {
        Found::Current | Found::OlderBusy => Ok(()),
        // It crashed with a start to go again. launchd brings it back and may have it take that
        // start before an install would take it down, so it is waited for.
        Found::Missing
            if starting(&dir)
                && contract::binary(home).is_file()
                && loaded(launchctl, &label()) =>
        {
            answered(&dir, wait)
        }
        found @ (Found::Missing | Found::Older) => match install(
            home,
            bundled,
            launchctl,
            wait,
            matches!(found, Found::Older),
        ) {
            Err(e) if e == BUSY_NOW => Ok(()),
            done => done,
        },
    }
}

/// Replace this Mac's node if it's older than the app's and no agent runs on it. Whether there
/// is nothing more to do: `false` asks to be called again later.
pub fn update(home: &Path) -> bool {
    let Some(_held) = node_free() else {
        return false;
    };
    if starting(&contract::dir(home)) {
        return false;
    }
    match bundled() {
        Ok(b) => update_from(home, &b, Path::new("/bin/launchctl"), START_TIMEOUT),
        Err(_) => true,
    }
}

/// [`update`] with the bundled binary, `launchctl` and the wait passed in. The caller holds
/// [`NODE`]. An install that failed, or left the older node answering, is tried again.
fn update_from(home: &Path, bundled: &Path, launchctl: &Path, wait: Duration) -> bool {
    let dir = contract::dir(home);
    match find(&dir, bundled) {
        Ok(Found::Current) => true,
        // Installed, but launchd hasn't loaded it, as when an install took it down and launchd
        // refused to start it again: it is loaded again.
        Ok(Found::Missing) if contract::binary(home).is_file() && !loaded(launchctl, &label()) => {
            report(
                &dir,
                bundled,
                install(home, bundled, launchctl, wait, false),
            )
        }
        // One launchd has loaded may still be starting, as at login; one uninstalled is left so.
        Ok(Found::Missing) => !contract::binary(home).is_file(),
        Ok(Found::OlderBusy) => {
            static SAID: std::sync::Once = std::sync::Once::new();
            SAID.call_once(|| {
                crate::applog::write("this Mac's older node is updated once no agent runs on it")
            });
            false
        }
        Err(_) => false,
        Ok(Found::Older) => {
            let done = install(home, bundled, launchctl, wait, true);
            if done.as_ref().is_err_and(|e| e == BUSY_NOW) {
                return false;
            }
            report(&dir, bundled, done)
        }
    }
}

/// Log how an update's install went, checking that the app's node is the one that answers now:
/// whether it went through.
fn report(dir: &Path, bundled: &Path, done: Result<(), String>) -> bool {
    let done = done.and_then(|()| match find(dir, bundled)? {
        Found::Current => Ok(()),
        _ => Err("the older one still answers".into()),
    });
    let ok = done.is_ok();
    let line = match done {
        Ok(()) => format!("this Mac's node updated to {VERSION}"),
        Err(e) => format!("this Mac's node wasn't updated to {VERSION}: {e}"),
    };
    // Tried every minute, so a failure the next try repeats is logged once.
    static LAST: Mutex<Option<String>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if last.as_deref() != Some(line.as_str()) {
        crate::applog::write(&line);
        *last = Some(line);
    }
    ok
}

/// What `launchctl print` exits with for a job launchd doesn't have.
const NO_SUCH_JOB: i32 = 113;

/// Whether launchd has the job `target` (`domain/label`) loaded. Only launchd's own word that it
/// has no such job counts as not loaded: any other failure counts as loaded, so a node that may be
/// starting is never taken down for it.
fn loaded(launchctl: &Path, target: &str) -> bool {
    std::process::Command::new(launchctl)
        .args(["print", target])
        .output()
        .map_or(true, |o| o.status.code() != Some(NO_SUCH_JOB))
}

/// Install `bundled` in `~/.yoke/yoked/bin` and load its launchd agent, in place of any node
/// already there. `replacing` when an older node said it can be replaced: it is asked again just
/// before it goes, and given its starts back if the install stops short. The caller holds
/// [`NODE`].
fn install(
    home: &Path,
    bundled: &Path,
    launchctl: &Path,
    wait: Duration,
    replacing: bool,
) -> Result<(), String> {
    let dir = contract::dir(home);
    if !bundled.is_file() {
        return Err("This build of Yoke has no node to run agents with.".into());
    }
    let fail = |what: &str, e: std::io::Error| format!("couldn't {what}: {e}");
    let bin = contract::binary(home);
    std::fs::create_dir_all(bin.parent().expect("in a folder"))
        .map_err(|e| fail("make the node's folder", e))?;
    let tmp = bin.with_extension(format!("new-{}", std::process::id()));
    // Until the old node is taken down, a step that fails gives its starts back at once.
    let give_up = |e: String| {
        let _ = std::fs::remove_file(&tmp);
        if replacing {
            let _ = ask(&dir, "node.replace", json!({"cancel": true}));
        }
        e
    };
    let staged = std::fs::copy(bundled, &tmp)
        .map_err(|e| fail("copy the node", e))
        .and_then(|_| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| fail("make the node runnable", e))
        });
    staged.map_err(give_up)?;
    // Asked again now, so starts stay refused from here through bootout however long the copy
    // took, and a start that came meanwhile keeps the old node. One not running has nothing to
    // keep; one that doesn't answer isn't replaced, and gets its starts back.
    if replacing {
        match ask(&dir, "node.replace", json!({})) {
            Ok(b) if b.get("replacing") == Some(&Value::Bool(true)) => {}
            Ok(_) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(BUSY_NOW.into());
            }
            Err(e) if e == NOT_RUNNING || doesnt_know(&e, "node.replace") => {}
            Err(e) => return Err(give_up(e)),
        }
    }
    let plist = plist_of(home);
    std::fs::rename(&tmp, &bin)
        .map_err(|e| fail("install the node", e))
        .and_then(|()| {
            std::fs::create_dir_all(plist.parent().expect("in a folder"))
                .map_err(|e| fail("make LaunchAgents", e))
        })
        .and_then(|()| {
            std::fs::write(&plist, contract::launchd_plist(home))
                .map_err(|e| fail("write the node's launchd agent", e))
        })
        .map_err(give_up)?;
    let session = domain();
    let launchctl = |args: &[&str]| {
        std::process::Command::new(launchctl)
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    launchctl(&["bootout", &label()]);
    let plist = plist.to_string_lossy();
    if !launchctl(&["bootstrap", &session, &plist]) {
        // A bootout finishes after it returns.
        std::thread::sleep(Duration::from_secs(1));
        if !launchctl(&["bootstrap", &session, &plist]) {
            return Err("launchd didn't start this Mac's Yoke node.".into());
        }
    }
    answered(&dir, wait)
}

/// Wait up to `wait` for the node in `dir` to answer.
fn answered(dir: &Path, wait: Duration) -> Result<(), String> {
    let until = Instant::now() + wait;
    while Instant::now() < until {
        if ask(dir, "node.status", json!({})).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(DIDNT_START.into())
}

/// Start an agent through this Mac's node with `params` ([`start_params`]): its agent id. It is
/// asked for, and asked for again ([`resend`]), only while `go_on` says so.
pub fn start_agent(home: &Path, params: Value, go_on: &dyn Fn() -> bool) -> Result<String, String> {
    let launchctl = Path::new("/bin/launchctl");
    let body = start_from(home, &bundled()?, launchctl, START_TIMEOUT, params, go_on)?;
    body.get("result")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "This Mac's Yoke node didn't say which agent it started.".into())
}

/// What `agent.start` is sent for `agent` on `runtime`, one the node has an adapter for. With no
/// saved `account` named, it runs on the login this Mac's own command line is signed in to.
pub fn start_params(
    mut agent: Value,
    runtime: &str,
    model: Option<&str>,
    effort: Option<&str>,
    account: Option<&str>,
) -> Result<Value, String> {
    if crate::adapters::adapter(runtime).is_none() {
        return Err("This Mac's Yoke node runs Claude or Codex agents.".into());
    }
    agent["runtime"] = runtime.into();
    if let Some(m) = model {
        agent["model"] = m.into();
    }
    if let Some(e) = effort {
        agent["effort"] = e.into();
    }
    if let Some(a) = account {
        agent["account"] = a.into();
    }
    Ok(agent)
}

const OLDER_NODE: &str = "An older part of Yoke still runs agents on this Mac and can't use this account. Stop those agents, or wait until they end, then start this one again.";

/// Send `agent.start` with `params` once the node runs, beside any other start it is still
/// answering. An install can hold this up for long enough for a Stop and a Resume, so `go_on` is
/// asked last.
fn start_from(
    home: &Path,
    bundled: &Path,
    launchctl: &Path,
    wait: Duration,
    params: Value,
    go_on: &dyn Fn() -> bool,
) -> Result<Map<String, Value>, String> {
    let held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    ensure_from(home, bundled, launchctl, wait)?;
    let dir = contract::dir(home);
    // A node from before saved accounts would start it on this Mac's own login without a word.
    if params.get("account").is_some()
        && ask(&dir, "node.status", json!({}))?.get("accounts") != Some(&Value::Bool(true))
    {
        return Err(OLDER_NODE.into());
    }
    // Before `go_on` is asked, so a Stop from here on is either seen by it or noted there. Before
    // `NODE` is let go, so whoever holds it next leaves this start its node.
    let _at = AtNode::new(&dir);
    drop(held);
    // It may not have heard of the person's Resume yet.
    let mut until = Instant::now() + wait;
    loop {
        if !go_on() {
            return Err(
                "Everything was stopped before this agent was started, so it wasn't.".into(),
            );
        }
        // The node hears of the Resume only once every start from before the Stop has answered.
        if start_before_stop(&dir) {
            std::thread::sleep(LOOK);
            until = Instant::now() + wait;
            continue;
        }
        // Every sending is under this one id, which is also its agent's.
        let id = new_id("start");
        let start = Message::request(&id, "agent.start", params.clone());
        // Whether the node may have taken it: it did, can't say, or never answered.
        let mut taken = false;
        let said = resend(&start, RESEND, go_on, &mut |m| {
            let sent = send(&dir, m);
            match &sent {
                // One to send again says nothing of an earlier sending that got no answer.
                Sent::Answer { body, .. } if body.get("retry") == Some(&Value::Bool(true)) => {}
                Sent::Answer { ok, body } => taken = *ok || unsure(body),
                Sent::Unanswered(_) => taken = true,
                Sent::NotTaken(_) => {}
            }
            sent
        });
        let while_stopped = format!("{REFUSED}{}", crate::yoked::server::STOPPED);
        let while_stopped = said.as_ref().is_err_and(|e| *e == while_stopped);
        if go_on() {
            if !while_stopped {
                return said;
            }
            if Instant::now() < until {
                std::thread::sleep(LOOK);
                continue;
            }
            return Err("This Mac's Yoke node is still stopped, so this agent wasn't started. Try again in a moment.".into());
        }
        // A node that heard of the Stop refused it. One that didn't, or gave no answer, may run it.
        return match said {
            // Its own words ask for a Resume, which may have come since.
            Err(_) if while_stopped => Err(
                "Everything was stopped while this agent was starting, so it isn't running.".into(),
            ),
            Err(e) if !taken => Err(e),
            _ => Err(end_started(&dir, &id)),
        };
    }
}

/// End agent `id`, started though everything was stopped meanwhile, and say how that went.
fn end_started(dir: &Path, id: &str) -> String {
    let how = ask(dir, "agent.stop", json!({"agent": id}));
    match how.as_ref().ok().and_then(|b| b.get("result")?.as_str()) {
        Some("cancelled" | "already_finished") => {
            "Everything was stopped while this agent was starting, so it was ended.".into()
        }
        _ => "Everything was stopped while this agent was starting, and this Mac's Yoke node didn't confirm that it ended. If it shows in the project's agents, stop it there.".into(),
    }
}

/// How far `project`'s agents' work is saved to its git remote, as `work.backup` gives it. Null
/// on a Mac with no node, or from one too old to save any: while everything is stopped, that one
/// refuses this for the Stop, which a node that knows it never does. A node that died left what it
/// saved unknown.
pub fn backup(home: &Path, project: &str) -> Result<Value, String> {
    let asked = json!({"project": project});
    match ask(&contract::dir(home), "work.backup", asked) {
        Ok(body) => Ok(Value::Object(body)),
        Err(e) if e == NOT_RUNNING && !died(home) => Ok(Value::Null),
        Err(e) if doesnt_know(&e, "work.backup") => Ok(Value::Null),
        Err(e) if e.strip_prefix(REFUSED) == Some(crate::yoked::server::STOPPED) => Ok(Value::Null),
        Err(e) => Err(e),
    }
}

/// The audit log's line of the owner's answer to where agents' work may go.
pub fn backup_answer(owner: &str, remote: &str, allow: bool) -> crate::audit::Fact {
    let (kind, said) = if allow {
        let said = "Let agents' commits be saved to";
        (
            "share",
            format!("{said} {remote}, where anyone may be able to read them"),
        )
    } else {
        (
            "stop",
            format!("Chose not to save agents' commits to {remote}"),
        )
    };
    let actor = crate::audit::Actor {
        name: owner.into(),
        kind: "person".into(),
        id: None,
    };
    crate::audit::Fact::now(kind, said, actor)
}

/// Tell the node whether `project`'s agents' work may go to `remote`.
pub fn backup_public(home: &Path, project: &str, remote: &str, allow: bool) -> Result<(), String> {
    let answer = json!({"project": project, "remote": remote, "allow": allow});
    ask(&contract::dir(home), "work.public", answer)
        .map(|_| ())
        .map_err(|e| e.strip_prefix(REFUSED).map_or(e.clone(), str::to_string))
}

/// Whether `folder` is `project` or inside it, by their real paths: an agent started for a
/// project works there, never elsewhere.
pub fn inside(folder: &Path, project: &Path) -> bool {
    match (
        std::fs::canonicalize(folder),
        std::fs::canonicalize(project),
    ) {
        (Ok(f), Ok(p)) => f.starts_with(p),
        _ => false,
    }
}

/// End the node agent `agent`'s whole process tree: the node's outcome.
pub fn stop_agent(home: &Path, agent: &str) -> Result<String, String> {
    let body = ask(&contract::dir(home), "agent.stop", json!({"agent": agent})).map_err(|e| {
        // Processes that outlived the stop are the agent's state, not a fault of the node.
        match e.strip_prefix(REFUSED) {
            Some(why)
                if [contract::STILL_RUNNING, contract::STILL_RUNNING_BEFORE].contains(&why) =>
            {
                why.to_string()
            }
            _ => e,
        }
    })?;
    Ok(body
        .get("result")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string())
}

/// How many of a project's ended node agents the app lists, newest first, after every one that
/// may still run.
const ENDED_SHOWN: usize = 5;

/// This Mac's node agents in `project`, as `agent.list` gives them: each that may still run, then
/// the latest that ended, newest first, or why the node didn't say. A Mac with no node runs none,
/// and none is started to say so, but agents can outlive a node that died.
pub fn list_agents(home: &Path, project: &str) -> Result<Vec<Value>, String> {
    list_agents_in(home, &[project.into()])
}

/// One node read for a project and the room ids it had before moving. Ended agents share the
/// same display limit across all those ids.
pub fn list_agents_in(home: &Path, projects: &[String]) -> Result<Vec<Value>, String> {
    match ask(&contract::dir(home), "agent.list", json!({})) {
        Ok(body) => Ok(shown(&body["agents"], projects)),
        Err(e) if e == NOT_RUNNING && !died(home) => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// Refuses `agent` unless it is one of this Mac's node agents in `project`, by its id now or one it
/// had before a message woke it.
pub fn must_be_in(home: &Path, project: &str, agent: &str) -> Result<(), String> {
    must_be_in_projects(home, &[project.into()], agent)
}

/// The same ownership check across a joined project's former room ids.
pub fn must_be_in_projects(home: &Path, projects: &[String], agent: &str) -> Result<(), String> {
    match list_agents_in(home, projects)?
        .iter()
        .any(|a| goes_by(a, agent))
    {
        true => Ok(()),
        false => Err("That agent isn't one of yours in this project.".into()),
    }
}

/// The ids and names of this Mac's node agents in `project` that may still run, or why the node
/// didn't say, as [`live_agents`] tells it.
pub fn running_in(home: &Path, project: &str) -> Result<Vec<(String, String)>, String> {
    running_in_projects(home, &[project.into()])
}

/// Running agents across the room ids of one joined project, from one node read.
pub fn running_in_projects(
    home: &Path,
    projects: &[String],
) -> Result<Vec<(String, String)>, String> {
    let text = |a: &Value, key: &str| a[key].as_str().unwrap_or_default().to_string();
    Ok(live_agents(home)?
        .iter()
        .filter(|a| in_projects(a, projects))
        .map(|a| (text(a, "id"), text(a, "name")))
        .collect())
}

/// This Mac's node agents that may still run, across its projects, as `agent.list` gives them, or
/// why the node didn't say. A Mac with no node runs none, but agents can outlive a node that died.
pub fn live_agents(home: &Path) -> Result<Vec<Value>, String> {
    live_within(home, LIVE_TIMEOUT)
}

fn live_within(home: &Path, wait: Duration) -> Result<Vec<Value>, String> {
    let dir = contract::dir(home);
    let body = match ask_within(&dir, "agent.list", json!({}), Some(wait)) {
        Ok(body) => body,
        Err(e) if e == NOT_RUNNING && !died(home) => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let agents = body.get("agents").and_then(Value::as_array);
    let agents = agents.ok_or("This Mac's Yoke node didn't say which agents it runs.")?;
    Ok(agents.iter().filter(|a| !ended(a)).cloned().collect())
}

/// Whether a node that isn't running died, rather than never ran here or was uninstalled. A node
/// never removes its socket, so one that nothing answers on is from a node that died, or that was
/// uninstalled, which also takes its launchd agent away.
fn died(home: &Path) -> bool {
    let socket = contract::dir(home).join(contract::CALL_SOCKET);
    socket.exists() && plist_of(home).exists()
}

fn ended(agent: &Value) -> bool {
    matches!(agent["life"].as_str(), Some("exited" | "stopped"))
}

/// The own agent on this Mac that had the id `pinned` when its person added it, running or ended:
/// its id now and the project it works in. None while the node doesn't answer.
pub fn own_run(home: &Path, pinned: &str) -> Option<Result<(String, String), String>> {
    let body = ask(&contract::dir(home), "agent.list", json!({})).ok()?;
    Some(own_run_of(&body["agents"], pinned))
}

/// Whether `id` is `a`'s id, or one it had before a message woke it.
fn goes_by(a: &Value, id: &str) -> bool {
    a["id"] == id || (a["was"].as_array()).is_some_and(|w| w.iter().any(|x| x == id))
}

/// Never by name: someone else's words must not reach an agent its person didn't add.
fn own_run_of(agents: &Value, pinned: &str) -> Result<(String, String), String> {
    (agents.as_array().into_iter().flatten())
        .filter(|a| a["role"] != "concierge" && goes_by(a, pinned))
        .find_map(|a| Some((a["id"].as_str()?.into(), a["project"].as_str()?.into())))
        .ok_or_else(|| "it's no longer on its owner's Mac.".into())
}

/// The id `a` was started with, which the node keeps however often a message wakes it.
fn first_id(a: &Value) -> Option<String> {
    let id = a["was"].get(0).unwrap_or(&a["id"]);
    Some(id.as_str()?.into())
}

/// Why an agent can't be added while this Mac's node doesn't answer.
pub const NODE_AWAY: &str =
    "The part of Yoke that runs your agents on this Mac isn't answering. Try again in a minute.";

/// The first id of this Mac's own agent `name`, as [`to_add`] picks it. A node that isn't running
/// is started first.
pub fn own_agent_id(home: &Path, name: &str) -> Result<Option<String>, String> {
    own_agent_id_from(home, name, || ready(home))
}

/// [`own_agent_id`], with what starts the node passed in.
fn own_agent_id_from(
    home: &Path,
    name: &str,
    start: impl FnOnce() -> bool,
) -> Result<Option<String>, String> {
    let list = || ask(&contract::dir(home), "agent.list", json!({}));
    match list().or_else(|e| if start() { list() } else { Err(e) }) {
        Ok(body) => own_id_of(&body["agents"], name),
        Err(e) => {
            eprintln!("yoke: reading this Mac's agents to add one: {e}");
            Err(NODE_AWAY.into())
        }
    }
}

/// This Mac's own agent `name` as [`to_add`] picks it: its name and kind. None when there is none.
pub fn own_to_add(home: &Path, name: &str) -> Vec<(String, String)> {
    match ask(&contract::dir(home), "agent.list", json!({})) {
        Ok(body) => to_add_of(&body["agents"], name),
        Err(_) => Vec::new(),
    }
}

fn to_add_of(agents: &Value, name: &str) -> Vec<(String, String)> {
    let one = to_add(agents, name).ok().flatten();
    one.and_then(|a| Some((a["name"].as_str()?.into(), a["runtime"].as_str()?.into())))
        .into_iter()
        .collect()
}

fn own_id_of(agents: &Value, name: &str) -> Result<Option<String>, String> {
    Ok(to_add(agents, name)?.and_then(first_id))
}

/// The agent its person means by `name`: the one that may still run, or else the one that ended
/// with a conversation a message can go on with. An error when it could be more than one, which a
/// name can't tell apart, or when none that ended has such a conversation.
fn to_add<'a>(agents: &'a Value, name: &str) -> Result<Option<&'a Value>, String> {
    let named = |a: &&Value| {
        a["role"] != "concierge"
            && (a["name"].as_str()).is_some_and(|n| n.eq_ignore_ascii_case(name))
    };
    let (gone, live): (Vec<&Value>, Vec<&Value>) = (agents.as_array().into_iter().flatten())
        .filter(named)
        .partition(|a| ended(a));
    let wakes: Vec<&Value> = (gone.iter().copied())
        .filter(|a| a["session"].is_string())
        .collect();
    match (live.as_slice(), wakes.as_slice()) {
        ([one], _) | ([], [one]) => Ok(Some(one)),
        ([], []) if gone.is_empty() => Ok(None),
        ([], []) => Err(format!(
            "{name} ended before it began a conversation, so no message can reach it. Start it again, then add it."
        )),
        ([], _) => Err(format!(
            "This Mac has had more than one agent named {name}, so Yoke can't tell which one to add. Add an agent with another name instead."
        )),
        _ => Err(format!(
            "This Mac runs more than one agent named {name}. Stop the others, then add it."
        )),
    }
}

/// Start this Mac's node for a message, or replace an older one: whether one runs now.
pub fn ready(home: &Path) -> bool {
    let _held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    ready_held(home)
}

/// [`ready`], for a caller that holds [`NODE`].
fn ready_held(home: &Path) -> bool {
    let done =
        bundled().and_then(|b| ensure_from(home, &b, Path::new("/bin/launchctl"), START_TIMEOUT));
    if let Err(e) = &done {
        eprintln!("yoke: a message for an agent waits for this Mac's node: {e}");
    }
    done.is_ok()
}

/// Wake `agent` with `text` at `level`, as the run `run`, once whatever is sent again: the node
/// answers a message it took before as it did then. A node that isn't there is started first.
pub fn message_agent(
    home: &Path,
    run: &str,
    agent: &str,
    text: &str,
    level: crate::risk::Autonomy,
    go_on: &dyn Fn() -> bool,
) -> Taken {
    let held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    if !ready_held(home) {
        return Taken::Later;
    }
    let params = json!({"agent": agent, "text": text, "autonomy": level});
    message_from(held, &contract::dir(home), run, params, go_on)
}

/// Send the message once the node in `dir` runs. It lets go of [`NODE`] as a start does.
fn message_from(
    held: MutexGuard<'static, ()>,
    dir: &Path,
    run: &str,
    params: Value,
    go_on: &dyn Fn() -> bool,
) -> Taken {
    let _at = AtNode::new(dir);
    drop(held);
    if !go_on() {
        return Taken::Later;
    }
    send_message(dir, run, params)
}

/// Send `agent.message` with `params` to the node in `dir`, once, as the run `run`. One that got no
/// answer in time can be sent again: the node answers it as it did the first.
fn send_message(dir: &Path, run: &str, params: Value) -> Taken {
    taken(send(dir, &Message::request(run, "agent.message", params)))
}

fn taken(sent: Sent) -> Taken {
    match sent {
        Sent::Answer { ok: true, .. } => Taken::Yes,
        Sent::Answer { body, .. } => {
            let on = |k: &str| body.get(k) == Some(&Value::Bool(true));
            let why = body.get("error").and_then(Value::as_str).unwrap_or("");
            // The node keeps a Stop until it hears of the Resume, and an older one stays until no
            // agent runs on it.
            let older = why == contract::not_taken("agent.message");
            // Yoke's app, once its copy on disk was replaced, is taken again after it is reopened.
            let reopen = why == crate::yoked::caller::REFUSED;
            if reopen {
                eprintln!("yoke: a message for an agent waits: {why}");
            }
            if on("busy") || on("retry") || older || reopen || why == crate::yoked::server::STOPPED
            {
                Taken::Later
            } else if unsure(&body) {
                Taken::No("its Mac's node ended before it could say whether it started.".into())
            } else if [crate::yoked::CANCELLED, crate::yoked::ALL_STOPPED].contains(&why) {
                Taken::No(why.into())
            } else {
                // It can name a folder or a file on this Mac: that stays here.
                eprintln!("yoke: this Mac's node didn't wake an agent: {why}");
                Taken::No("it ran into a problem on its owner's Mac.".into())
            }
        }
        Sent::NotTaken(_) => Taken::Later,
        Sent::Unanswered(_) => Taken::Waiting,
    }
}

/// What the run `run` came to; none while the node can't say.
pub fn said(home: &Path, run: &str) -> Option<Said> {
    match ask(&contract::dir(home), "agent.answer", json!({"agent": run})) {
        Ok(body) => said_of(&body),
        Err(e) if doesnt_know(&e, "agent.answer") => Some(Said::Failed(
            "its owner's Yoke node needs an update.".into(),
        )),
        Err(_) => None,
    }
}

fn said_of(body: &Map<String, Value>) -> Option<Said> {
    let of = |k: &str| body.get(k).and_then(Value::as_str).unwrap_or("");
    let text = of("text").trim();
    Some(match (of("state"), of("outcome")) {
        ("working", _) => Said::Working,
        ("done", "completed") if !text.is_empty() => Said::Answer(text.into()),
        ("done", "completed") | ("ended", _) if text.is_empty() => Said::Nothing,
        ("done", "interrupted") => Said::Failed("it was stopped before it finished.".into()),
        // Why it broke can name what is on its owner's Mac: that stays there.
        ("done" | "ended", _) => Said::Failed("it ran into a problem on its owner's Mac.".into()),
        _ => return None,
    })
}

/// This Mac's own agents that may still run, across its projects: each one's name and kind,
/// once per name. A Concierge stays with its own project. A node that isn't running, or doesn't
/// answer, runs none that can be offered.
pub fn own_agents(home: &Path) -> Vec<(String, String)> {
    match ask(&contract::dir(home), "agent.list", json!({})) {
        Ok(body) => own_of(&body["agents"]),
        Err(_) => Vec::new(),
    }
}

/// This Mac's agents that may still run, besides its Concierges.
fn own_live(agents: &Value) -> Vec<&Value> {
    (agents.as_array().into_iter().flatten())
        .filter(|a| !ended(a) && a["role"] != "concierge")
        .collect()
}

fn own_of(agents: &Value) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for a in own_live(agents) {
        let (Some(name), Some(runtime)) = (a["name"].as_str(), a["runtime"].as_str()) else {
            continue;
        };
        if !out.iter().any(|(n, _)| n.eq_ignore_ascii_case(name)) {
            out.push((name.into(), runtime.into()));
        }
    }
    out
}

fn in_projects(agent: &Value, projects: &[String]) -> bool {
    projects.iter().any(|p| agent["project"] == p.as_str())
}

fn shown(agents: &Value, projects: &[String]) -> Vec<Value> {
    let mut mine: Vec<Value> = agents
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| in_projects(a, projects))
        .cloned()
        .collect();
    mine.sort_by_key(|a| std::cmp::Reverse(a["at"].as_u64().unwrap_or(0)));
    let (gone, live): (Vec<Value>, Vec<Value>) = mine.into_iter().partition(ended);
    live.into_iter()
        .chain(gone.into_iter().take(ENDED_SHOWN))
        .collect()
}

type Want = std::sync::Arc<(std::sync::Mutex<Option<bool>>, std::sync::Condvar)>;

/// Carries the app's Stop and Resume to this Mac's node, in order, one at a time: only the latest
/// state is sent, and one the node didn't confirm is sent again. A Stop or a Resume also goes again
/// while a node that ran here isn't running: its agents can outlive it, and it keeps a Stop. Between those it updates an
/// older node, on the same thread, so a Stop that comes meanwhile goes to the new one.
pub struct Follower {
    want: Want,
    dir: PathBuf,
}

impl Follower {
    /// Start the follower's thread for the node in `dir`. `update` is called at once, then every
    /// [`UPDATE_EVERY`] until it answers `true`. It calls `missed` with `true` when it sends a new
    /// Stop and, after each try, with whether the node failed to take a Stop or a node that ran
    /// here isn't running to take it, so Stop's status can say its agents may still run.
    pub fn new(
        dir: PathBuf,
        update: impl FnMut() -> bool + Send + 'static,
        missed: impl Fn(bool) + Send + 'static,
    ) -> Follower {
        Follower::logging(dir, update, missed, crate::applog::write)
    }

    /// [`Follower::new`] writing its log lines with `log`.
    fn logging(
        dir: PathBuf,
        update: impl FnMut() -> bool + Send + 'static,
        missed: impl Fn(bool) + Send + 'static,
        log: impl Fn(&str) + Send + 'static,
    ) -> Follower {
        Follower::retrying(dir, update, missed, log, (RETRY, RETRY_CAP), UPDATE_EVERY)
    }

    /// [`Follower::logging`] waiting `retry.0` before its first retry and `retry.1` at most, and
    /// `update_every` between updates.
    fn retrying(
        dir: std::path::PathBuf,
        update: impl FnMut() -> bool + Send + 'static,
        missed: impl Fn(bool) + Send + 'static,
        log: impl Fn(&str) + Send + 'static,
        retry: (Duration, Duration),
        update_every: Duration,
    ) -> Follower {
        let want: Want = Default::default();
        let w = want.clone();
        let of = dir.clone();
        // process-lifetime: the one thread that tells the node about Stop and Resume, and updates it.
        std::thread::spawn(move || follow(&dir, &w, update, &missed, &log, retry, update_every));
        Follower { want, dir: of }
    }

    /// The app is now stopped (`true`) or resumed.
    pub fn set(&self, stopped: bool) {
        if stopped {
            for w in at_node().iter_mut().filter(|w| w.dir == self.dir) {
                w.stopped = true;
            }
        }
        let (m, wake) = &*self.want;
        *m.lock().unwrap_or_else(|e| e.into_inner()) = Some(stopped);
        wake.notify_one();
    }
}

/// Which socket file the node in `dir` serves on, if any.
pub(crate) fn socket_of(dir: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(dir.join(contract::CALL_SOCKET)).ok()?;
    Some((m.dev(), m.ino()))
}

/// What the follower logs once when a Stop goes again to a node that isn't running.
fn stop_retry_line((first, _): (Duration, Duration)) -> String {
    format!(
        "this Mac's node isn't running; stop goes to it within {} s of its coming back",
        first.as_secs()
    )
}

/// Whether a node listens on `dir`'s socket again. Connecting costs the node nothing: a
/// connection that sends no request is closed.
fn answers(dir: &Path) -> bool {
    UnixStream::connect(dir.join(contract::CALL_SOCKET)).is_ok()
}

/// How long the follower waits after the `tries`th failed try of one state: `first`, doubling
/// each time, never more than `cap`.
fn retry_after(tries: u32, (first, cap): (Duration, Duration)) -> Duration {
    first
        .checked_mul(
            1u32.checked_shl(tries.saturating_sub(1))
                .unwrap_or(u32::MAX),
        )
        .map_or(cap, |d| d.min(cap))
}

fn follow(
    dir: &Path,
    want: &Want,
    mut update: impl FnMut() -> bool,
    missed: &dyn Fn(bool),
    log: &dyn Fn(&str),
    retry: (Duration, Duration),
    update_every: Duration,
) {
    let (m, wake) = &**want;
    let mut updated = false;
    // When an older node is next looked at for an update, until one goes through.
    let mut update_at = Instant::now();
    let mut last = false;
    // A Stop being sent again to a node that isn't running, logged once until it is taken.
    let mut waiting = false;
    // The last refusal logged, so one the node repeats is logged once.
    let mut refused: Option<String> = None;
    // The state the node didn't confirm, how many times it was tried, and when it goes again.
    let mut again: Option<(bool, u32, Instant)> = None;
    // The last try found no node where one ran: the follower looks for it back.
    let mut down = false;
    loop {
        let (stopped, tries) = {
            let mut w = m.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                // A state the app set since is sent at once, and starts its own backoff.
                if let Some(s) = w.take() {
                    break (s, 1);
                }
                // The update runs between tries too, so a state waiting to go again can't hold
                // it back. A state set while it runs goes once it returns.
                if !updated && Instant::now() >= update_at {
                    drop(w);
                    let before = socket_of(dir);
                    updated = update();
                    update_at = Instant::now() + update_every;
                    w = m.lock().unwrap_or_else(|e| e.into_inner());
                    // A node an update installed starts unstopped, so a Stop the old one took goes
                    // again. Each node binds a socket of its own, so a new one means a new node.
                    // Not when a Resume waits for a start from before the Stop: an update runs only
                    // once every start has answered, so the Resume is the state to keep.
                    let resume_waits = matches!(again, Some((false, ..)));
                    if last
                        && w.is_none()
                        && !resume_waits
                        && socket_of(dir).is_some_and(|s| Some(s) != before)
                    {
                        *w = Some(true);
                    }
                    continue;
                }
                let update_in =
                    (!updated).then(|| update_at.saturating_duration_since(Instant::now()));
                match again {
                    Some((s, n, at)) => {
                        let now = Instant::now();
                        if now >= at {
                            break (s, n + 1);
                        }
                        // A node that is back takes a waiting state now, not at the end of its wait.
                        // It is looked for without the lock, so `set` never waits on a connect.
                        if down {
                            drop(w);
                            let back = answers(dir);
                            w = m.lock().unwrap_or_else(|e| e.into_inner());
                            if w.is_some() {
                                continue;
                            }
                            if back {
                                break (s, n + 1);
                            }
                        }
                        let mut nap = if down {
                            (at - now).min(retry.0)
                        } else {
                            at - now
                        };
                        if let Some(u) = update_in {
                            nap = nap.min(u);
                        }
                        w = wake
                            .wait_timeout(w, nap)
                            .unwrap_or_else(|e| e.into_inner())
                            .0;
                    }
                    None => match update_in {
                        Some(u) => w = wake.wait_timeout(w, u).unwrap_or_else(|e| e.into_inner()).0,
                        None => w = wake.wait(w).unwrap_or_else(|e| e.into_inner()),
                    },
                }
            }
        };
        again = None;
        down = false;
        if !stopped && start_before_stop(dir) {
            // Looked at again soon; a new Stop meanwhile goes at once.
            again = Some((false, 0, Instant::now() + LOOK));
            continue;
        }
        let method = if stopped { "stop" } else { "resume" };
        // Kitchens stay the app's to suspend and reopen: the node ends only its own agents.
        let params = if stopped {
            json!({"agents_only": true})
        } else {
            json!({})
        };
        // A node that ran here leaves its socket behind: yoked serves until it dies, so it never
        // removes it. Agents can outlive one that crashed. With no socket no node ever ran here,
        // so there are no agents of its own to stop.
        let ran = dir.join(contract::CALL_SOCKET).exists();
        // The node answers a Stop only once its agents have ended, so until then they may run.
        if stopped && !last && ran {
            missed(true);
        }
        if !stopped {
            waiting = false;
        }
        last = stopped;
        match ask(dir, method, params) {
            Ok(_) => {
                missed(false);
                refused = None;
                // A node that took a state may have let its agents end: it is looked at again.
                update_at = Instant::now();
                if std::mem::take(&mut waiting) {
                    log("this Mac's node is back and took stop");
                }
                continue;
            }
            // A node that ran here keeps a Stop it took in its folder, so it comes back stopped:
            // the Resume goes again until it is back, as a Stop does. Where none ran there is no
            // Stop to take back, and a node installed later starts unstopped.
            Err(e) if e == NOT_RUNNING && !stopped => {
                missed(false);
                if !ran {
                    continue;
                }
                down = true;
            }
            // Until a node that ran here is back to take the Stop, its agents may run.
            Err(e) if e == NOT_RUNNING => {
                missed(ran);
                down = ran;
                // A node that comes back and refuses again says so again.
                refused = None;
                if !ran {
                    waiting = false;
                } else if !std::mem::replace(&mut waiting, true) {
                    log(&stop_retry_line(retry));
                }
            }
            Err(e) => {
                missed(stopped);
                let line = format!("this Mac's node didn't take {method}: {e}");
                if refused.as_ref() != Some(&line) {
                    log(&line);
                    refused = Some(line);
                }
            }
        }
        // Unless a newer state comes meanwhile, this one goes again, each wait twice the last.
        again = Some((stopped, tries, Instant::now() + retry_after(tries, retry)));
    }
}

/// A stand-in node in `home` that refuses what one caller asks.
#[cfg(test)]
pub(crate) fn stand_in_refusing(home: &Path) {
    let dir = contract::dir(home);
    std::fs::create_dir_all(&dir).unwrap();
    let _ = std::fs::remove_file(dir.join(contract::CALL_SOCKET));
    tests::stand_in(&dir, |id| Message::error(id, "not now"));
}

/// A stand-in node in `home` that lists `agents` to one caller.
#[cfg(test)]
pub(crate) fn stand_in_listing(home: &Path, agents: Value) {
    let dir = contract::dir(home);
    std::fs::create_dir_all(&dir).unwrap();
    tests::stand_in(&dir, move |id| Message::ok(id, json!({"agents": agents})));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn a_released_app_replaces_a_development_node_of_any_version() {
        for version in [VERSION, "999.0.0"] {
            let node = json!({"node": version, "development": true});
            let node = node.as_object().unwrap();
            assert!(outdated(node, true), "{version}");
            assert!(!outdated(node, false), "{version}: another one may stay");
        }
        assert!(!outdated(
            json!({"node": VERSION}).as_object().unwrap(),
            true
        ));
    }

    #[test]
    fn an_app_replaces_a_node_that_asks_before_it_starts_an_agent() {
        let node = json!({"node": VERSION, "confirms_starts": true});
        for released in [true, false] {
            assert!(outdated(node.as_object().unwrap(), released));
        }
    }

    #[test]
    fn a_start_is_sent_again_after_one_answer_that_never_came() {
        let (every, wait) = RESEND;
        assert!(
            wait > answer_within("agent.start") + every,
            "given up after {wait:?}, before a second sending"
        );
    }

    /// A stand-in node that answers `connect`, then answers each other request with `answer`.
    pub(super) fn stand_in(dir: &Path, answer: impl Fn(&str) -> Message + Send + 'static) {
        stand_in_keyed(dir, None, answer)
    }

    /// [`stand_in`], giving `key` as its public key on connecting.
    fn stand_in_keyed(
        dir: &Path,
        key: Option<&'static str>,
        answer: impl Fn(&str) -> Message + Send + 'static,
    ) {
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        // one-shot: a test's stand-in node, for one connection.
        std::thread::spawn(move || {
            let (c, _) = l.accept().unwrap();
            let mut out = c.try_clone().unwrap();
            for line in BufReader::new(c).lines() {
                let Ok(Message::Request { id, method, .. }) = Message::parse(&line.unwrap()) else {
                    continue;
                };
                writeln!(out, "{}", Message::Ping.to_line()).unwrap();
                let m = if method == "connect" {
                    Message::ok(&id, json!({"version": 1, "key": key}))
                } else {
                    answer(&id)
                };
                writeln!(out, "{}", m.to_line()).unwrap();
            }
        });
    }

    #[test]
    fn a_saved_account_is_named_to_the_node_and_never_to_one_that_would_ignore_it() {
        let agent = |account| start_params(json!({}), "codex", None, None, account).unwrap();
        assert_eq!(agent(None), json!({"runtime": "codex"}));
        let params = agent(Some("acc-9"));
        assert_eq!(params, json!({"runtime": "codex", "account": "acc-9"}));
        // One of this version that says it takes accounts is sent the start; one that doesn't isn't.
        for (knows, said) in [(true, Ok(())), (false, Err(OLDER_NODE.to_string()))] {
            let d = tempfile::tempdir().unwrap();
            let dir = contract::dir(d.path());
            std::fs::create_dir_all(&dir).unwrap();
            let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
            let sent = std::sync::Arc::new(Mutex::new(Vec::new()));
            let log = sent.clone();
            // one-shot: a test's stand-in node, which ends with the test's process.
            std::thread::spawn(move || {
                for c in l.incoming().flatten() {
                    let mut out = c.try_clone().unwrap();
                    for line in BufReader::new(c).lines().map_while(Result::ok) {
                        let Ok(Message::Request { id, method, params }) = Message::parse(&line)
                        else {
                            continue;
                        };
                        let m = match method.as_str() {
                            "connect" => json!({"version": 1}),
                            "node.status" if knows => json!({"node": VERSION, "accounts": true}),
                            "node.status" => json!({"node": VERSION}),
                            _ => {
                                log.lock().unwrap().push(params["account"].clone());
                                json!({"result": "a1"})
                            }
                        };
                        let _ = writeln!(out, "{}", Message::ok(&id, m).to_line());
                    }
                }
            });
            let none = d.path().join("none");
            let wait = Duration::from_secs(5);
            let got = start_from(d.path(), &none, &none, wait, params.clone(), &|| true);
            assert_eq!(got.map(|_| ()), said);
            assert_eq!(*sent.lock().unwrap(), vec![json!("acc-9"); knows as usize]);
        }
    }

    #[test]
    fn a_shared_projects_agents_are_only_those_started_for_it() {
        let listed = |id: &str| {
            Message::ok(
                id,
                json!({"agents": [
                    {"id": "a1", "was": ["a0"], "name": "scout", "life": "running", "project": "shared"},
                    {"id": "a2", "name": "probe", "life": "unconfirmed", "project": "shared"},
                    {"id": "a3", "name": "old", "life": "exited", "project": "shared"},
                    {"id": "b1", "name": "atlas", "life": "running", "project": "own"},
                ]}),
            )
        };
        let home = || {
            let d = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(contract::dir(d.path())).unwrap();
            stand_in(&contract::dir(d.path()), listed);
            d
        };
        // By its id now, or the one a list drawn before a message woke it still has.
        for agent in ["a1", "a0"] {
            assert_eq!(must_be_in(home().path(), "shared", agent), Ok(()));
        }
        for (project, agent) in [("shared", "b1"), ("own", "a0"), ("shared", "")] {
            let e = must_be_in(home().path(), project, agent).unwrap_err();
            assert!(e.contains("isn't one of yours"), "{project} {agent}: {e}");
        }
        assert_eq!(
            running_in(home().path(), "shared").unwrap(),
            [("a1".into(), "scout".into()), ("a2".into(), "probe".into())]
        );
        // With no node running there are none.
        let none = tempfile::tempdir().unwrap();
        assert_eq!(running_in(none.path(), "shared"), Ok(Vec::new()));
        // One that died can have left some running.
        let dead = tempfile::tempdir().unwrap();
        let h = dead.path();
        std::fs::create_dir_all(contract::dir(h)).unwrap();
        drop(UnixListener::bind(contract::dir(h).join(contract::CALL_SOCKET)).unwrap());
        std::fs::create_dir_all(plist_of(h).parent().unwrap()).unwrap();
        std::fs::write(plist_of(h), "").unwrap();
        assert_eq!(running_in(h, "shared"), Err(NOT_RUNNING.into()));
    }

    #[test]
    fn a_stop_that_leaves_processes_running_says_so_in_a_plain_sentence() {
        let said = |answer: fn(&str) -> Message| {
            let d = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(contract::dir(d.path())).unwrap();
            stand_in(&contract::dir(d.path()), answer);
            format!(
                "Atlas didn't stop: {}",
                stop_agent(d.path(), "a1").unwrap_err()
            )
        };
        assert_eq!(
            said(|id| Message::error(id, contract::STILL_RUNNING)),
            "Atlas didn't stop: some of its processes may still be running."
        );
        // A node from an older Yoke stays while agents run on it.
        assert_eq!(
            said(|id| Message::error(id, "some of its processes are still running.")),
            "Atlas didn't stop: some of its processes are still running."
        );

        // Any other refusal still says it came from the node.
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(contract::dir(d.path())).unwrap();
        stand_in(&contract::dir(d.path()), |id| {
            Message::error(id, "agent.stop names the agent")
        });
        let e = stop_agent(d.path(), "a1").unwrap_err();
        assert_eq!(
            e,
            "This Mac's Yoke node refused: agent.stop names the agent"
        );
    }

    #[test]
    fn ask_returns_the_answer_to_its_own_request_and_the_nodes_refusal() {
        let d = tempfile::tempdir().unwrap();
        stand_in(d.path(), |id| Message::ok(id, json!({"result": "a1"})));
        let body = ask(d.path(), "agent.start", json!({})).unwrap();
        assert_eq!(body["result"], "a1");

        let d = tempfile::tempdir().unwrap();
        stand_in(d.path(), |id| Message::error(id, "Everything is stopped."));
        let e = ask(d.path(), "agent.start", json!({})).unwrap_err();
        assert!(e.ends_with("Everything is stopped."), "{e}");

        let d = tempfile::tempdir().unwrap();
        assert!(ask(d.path(), "node.status", json!({}))
            .unwrap_err()
            .contains("isn't running"));
    }

    #[test]
    fn the_pairing_is_the_one_the_node_vouches_for_not_what_server_json_says() {
        // An agent rewrote server.json to name another of the person's Macs; the node, which
        // checks its signature, still reports its own.
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            crate::yoked::pairing::Paired::path(d.path()),
            json!({"server": "https://yoke.is", "user": "user_a", "node": "n-bbbbbbbbbbbbbbbb"})
                .to_string(),
        )
        .unwrap();
        assert_eq!(
            crate::yoked::pairing::Paired::unverified(d.path()).map(|p| p.node),
            Some("n-bbbbbbbbbbbbbbbb".into()),
            "the file names the other Mac"
        );
        stand_in(d.path(), |id| {
            Message::ok(
                id,
                json!({"paired": {"server": "https://yoke.is", "node": "n-aaaaaaaaaaaaaaaa"}}),
            )
        });
        // An older node names no account, and the file names another node: whose it is, isn't known.
        assert_eq!(
            paired(d.path()).unwrap(),
            Some(("https://yoke.is".into(), "n-aaaaaaaaaaaaaaaa".into(), None))
        );

        // A node that signed no pairing has none, whatever the file says.
        let d2 = tempfile::tempdir().unwrap();
        std::fs::copy(
            crate::yoked::pairing::Paired::path(d.path()),
            crate::yoked::pairing::Paired::path(d2.path()),
        )
        .unwrap();
        stand_in(d2.path(), |id| Message::ok(id, json!({"paired": null})));
        assert_eq!(paired(d2.path()).unwrap(), None);

        // A node that can't read its key can't check its pairing, so it isn't "not paired".
        let d4 = tempfile::tempdir().unwrap();
        stand_in(d4.path(), |id| {
            Message::ok(id, json!({"key": "locked", "paired": null}))
        });
        assert_eq!(paired(d4.path()).unwrap_err(), crate::yoked::server::LOCKED);
        let d5 = tempfile::tempdir().unwrap();
        stand_in(d5.path(), |id| {
            Message::ok(id, json!({"key": "failed", "paired": null}))
        });
        assert!(paired(d5.path())
            .unwrap_err()
            .contains("can't read its key"));

        // No node, no pairing to act on: nothing is revoked on the file's word.
        let d3 = tempfile::tempdir().unwrap();
        assert_eq!(paired(d3.path()).unwrap_err(), NOT_RUNNING);
    }

    #[test]
    fn this_macs_key_is_the_one_its_node_gives_and_none_is_an_error_not_a_guess() {
        let d = tempfile::tempdir().unwrap();
        // The node's pairing names nothing: the key alone says which Mac this is.
        stand_in_keyed(d.path(), Some("key-of-this-mac"), |id| {
            Message::ok(id, json!({"key": "ready", "paired": null}))
        });
        let started = std::cell::Cell::new(false);
        let key = this_key(d.path(), || {
            started.set(true);
            Ok(())
        });
        assert_eq!(key.unwrap(), "key-of-this-mac");
        assert!(started.get(), "the node is started first");

        let d = tempfile::tempdir().unwrap();
        stand_in(d.path(), |id| {
            Message::ok(id, json!({"key": "failed", "paired": null}))
        });
        assert_eq!(
            this_key(d.path(), || Ok(())).unwrap_err(),
            "Yoke couldn't tell which Mac this is, because its Yoke node has no key yet. Nothing was removed. Try again in a moment."
        );
        let d = tempfile::tempdir().unwrap();
        assert_eq!(this_key(d.path(), || Ok(())).unwrap_err(), NOT_RUNNING);
        assert_eq!(
            this_key(d.path(), || Err("couldn't start".into())).unwrap_err(),
            "couldn't start"
        );
    }

    #[test]
    fn this_macs_row_is_the_nodes_pairing_and_the_files_only_when_the_node_cant_say() {
        let row = |answer: Option<fn(&str) -> Message>, user: &str| {
            let d = tempfile::tempdir().unwrap();
            std::fs::write(
                crate::yoked::pairing::Paired::path(d.path()),
                json!({"server": "https://yoke.is", "user": "user_a", "node": "n-bbbbbbbbbbbbbbbb"})
                    .to_string(),
            )
            .unwrap();
            if let Some(answer) = answer {
                stand_in(d.path(), answer);
            }
            this_node(d.path(), user)
        };
        let to_b: fn(&str) -> Message = |id| {
            Message::ok(
                id,
                json!({"paired": {"server": "https://yoke.is", "node": "n-aaaaaaaaaaaaaaaa", "user": "user_b"}}),
            )
        };
        assert_eq!(
            row(Some(to_b), "user_b").as_deref(),
            Some("n-aaaaaaaaaaaaaaaa")
        );
        // Paired since by someone else: not this Mac on this account's list.
        assert_eq!(row(Some(to_b), "user_a"), None);
        let none = row(
            Some(|id| Message::ok(id, json!({"paired": null}))),
            "user_a",
        );
        assert_eq!(none, None, "a file left behind marks no Mac");
        assert_eq!(row(None, "user_a").as_deref(), Some("n-bbbbbbbbbbbbbbbb"));
        assert_eq!(row(None, "user_b"), None);
    }

    #[test]
    fn unpair_acts_only_on_the_signed_in_persons_pairing_and_starts_the_node_first() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().to_path_buf();
        // Not running: started, then asked.
        let started = std::cell::Cell::new(false);
        let found = to_unpair(&dir, "user_a", || {
            started.set(true);
            stand_in(&dir, |id| {
                Message::ok(
                    id,
                    json!({"paired": {"server": "https://yoke.is", "node": "n-aaaaaaaaaaaaaaaa", "user": "user_a"}}),
                )
            });
            Ok(())
        });
        assert!(started.get());
        assert_eq!(
            found.unwrap(),
            Some(("https://yoke.is".into(), "n-aaaaaaaaaaaaaaaa".into()))
        );
        // Paired last by someone else: refused, so their pairing stays.
        let d = tempfile::tempdir().unwrap();
        stand_in(d.path(), |id| {
            Message::ok(
                id,
                json!({"paired": {"server": "https://yoke.is", "node": "n-aaaaaaaaaaaaaaaa", "user": "user_b"}}),
            )
        });
        let refused = to_unpair(d.path(), "user_a", || Ok(()));
        assert_eq!(refused.unwrap_err(), PAIRED_TO_ANOTHER);
        // An older node names no account, and a file anyone can write isn't taken for it.
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            crate::yoked::pairing::Paired::path(d.path()),
            json!({"server": "https://yoke.is", "user": "user_a", "node": "n-aaaaaaaaaaaaaaaa"})
                .to_string(),
        )
        .unwrap();
        stand_in(d.path(), |id| {
            Message::ok(
                id,
                json!({"paired": {"server": "https://yoke.is", "node": "n-aaaaaaaaaaaaaaaa"}}),
            )
        });
        assert!(to_unpair(d.path(), "user_a", || Ok(()))
            .unwrap_err()
            .contains("can't say which account"));
        // A node that couldn't be started says why.
        let d = tempfile::tempdir().unwrap();
        let failed = to_unpair(d.path(), "user_a", || Err("Couldn't start it.".into()));
        assert_eq!(failed.unwrap_err(), "Couldn't start it.");
    }

    #[test]
    fn install_copies_the_node_and_loads_its_launchd_agent_with_no_pairing() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let bundled = h.join("bundled-yoked");
        std::fs::write(&bundled, "the node").unwrap();
        let launchctl = h.join("launchctl");
        let log = h.join("launchctl.log");
        std::fs::write(
            &launchctl,
            format!("#!/bin/sh\necho \"$@\" >> '{}'\n", log.display()),
        )
        .unwrap();
        std::fs::set_permissions(&launchctl, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The stand-in loads nothing, so no node answers: install says so after its wait.
        let e = install(h, &bundled, &launchctl, Duration::from_millis(300), false).unwrap_err();
        assert_eq!(e, "This Mac's Yoke node didn't start.");
        let bin = contract::binary(h);
        assert_eq!(std::fs::read_to_string(&bin).unwrap(), "the node");
        assert_eq!(
            std::fs::metadata(&bin).unwrap().permissions().mode() & 0o777,
            0o755
        );
        let plist = h.join("Library/LaunchAgents/is.yoke.yoked.plist");
        assert_eq!(
            std::fs::read_to_string(&plist).unwrap(),
            contract::launchd_plist(h)
        );
        // SAFETY: getuid has no preconditions.
        let uid = unsafe { libc::getuid() };
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            format!(
                "bootout gui/{uid}/is.yoke.yoked\nbootstrap gui/{uid} {}\n",
                plist.display()
            )
        );
        assert!(!contract::dir(h).join(contract::MACHINE_FILE).exists());
    }

    /// A home with version `node` of the node running, its agents as `agents.json` says, and a
    /// `launchctl` that logs its calls and, on `bootstrap`, has the app's own version run.
    struct Mac {
        home: tempfile::TempDir,
        bundled: PathBuf,
        launchctl: PathBuf,
    }

    impl Mac {
        fn running(node: &str, agents: Value) -> Mac {
            use std::os::unix::fs::PermissionsExt;
            let home = tempfile::tempdir().unwrap();
            let h = home.path().to_path_buf();
            std::fs::create_dir_all(contract::dir(&h)).unwrap();
            std::fs::write(h.join("version"), node).unwrap();
            let (bundled, launchctl) = (h.join("bundled-yoked"), h.join("launchctl"));
            std::fs::write(&bundled, "the new node").unwrap();
            std::fs::write(
                &launchctl,
                format!(
                    "#!/bin/sh\necho \"$1\" >> '{0}/log'\n[ \"$1\" = bootstrap ] && printf {VERSION} > '{0}/version'\nexit 0\n",
                    h.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&launchctl, std::fs::Permissions::from_mode(0o755)).unwrap();
            let l = UnixListener::bind(contract::dir(&h).join(contract::CALL_SOCKET)).unwrap();
            let mac = Mac {
                home,
                bundled,
                launchctl,
            };
            mac.set_agents(agents);
            mac.set_replace(json!({"replacing": true}));
            // one-shot: a test's stand-in node, which ends with the test process.
            std::thread::spawn(move || {
                for c in l.incoming().flatten() {
                    let mut out = c.try_clone().unwrap();
                    for line in BufReader::new(c).lines().map_while(Result::ok) {
                        let Ok(Message::Request { id, method, params }) = Message::parse(&line)
                        else {
                            continue;
                        };
                        let read = |f: &str| std::fs::read_to_string(h.join(f)).unwrap();
                        let body = match method.as_str() {
                            // An empty version stands for a node that names none.
                            "node.status" => match read("version") {
                                v if v.is_empty() => json!({}),
                                v => json!({"node": v}),
                            },
                            "agent.list" => {
                                json!({"agents": serde_json::from_str::<Value>(&read("agents")).unwrap()})
                            }
                            "node.replace" if params.get("cancel").is_some() => {
                                Mac::note(&h, "cancel");
                                json!({"replacing": false})
                            }
                            "node.replace" => {
                                Mac::note(&h, "replace");
                                let mut answers: Value =
                                    serde_json::from_str(&read("replace")).unwrap();
                                match answers.as_array_mut() {
                                    Some(next) if next.len() > 1 => {
                                        let first = next.remove(0);
                                        std::fs::write(h.join("replace"), answers.to_string())
                                            .unwrap();
                                        first
                                    }
                                    Some(next) => next[0].clone(),
                                    None => answers,
                                }
                            }
                            _ => json!({}),
                        };
                        let m = match body {
                            Value::Null => Message::error(&id, &contract::not_taken(&method)),
                            Value::String(why) => Message::error(&id, &why),
                            body => Message::ok(&id, body),
                        };
                        let _ = writeln!(out, "{}", m.to_line());
                    }
                }
            });
            mac
        }

        fn set_agents(&self, agents: Value) {
            std::fs::write(self.home.path().join("agents"), agents.to_string()).unwrap();
        }

        /// Note one `node.replace` the node was asked: `replace` or `cancel`.
        fn note(h: &Path, what: &str) {
            use std::io::Write as _;
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(h.join("asked"))
                .unwrap();
            writeln!(f, "{what}").unwrap();
        }

        /// Each `node.replace` the node was asked, in order.
        fn asked(&self) -> String {
            std::fs::read_to_string(self.home.path().join("asked")).unwrap_or_default()
        }

        /// What the node answers `node.replace`: a body, a string it refuses with, null for one
        /// that doesn't know it, or a list of those to answer in turn, the last for good.
        fn set_replace(&self, answer: Value) {
            std::fs::write(self.home.path().join("replace"), answer.to_string()).unwrap();
        }

        fn update(&self) -> bool {
            let wait = Duration::from_secs(5);
            update_from(self.home.path(), &self.bundled, &self.launchctl, wait)
        }

        fn ensure(&self) -> Result<(), String> {
            let wait = Duration::from_secs(5);
            ensure_from(self.home.path(), &self.bundled, &self.launchctl, wait)
        }

        /// `ask` until it has the node replaced. While a process of this Mac runs and can't be read
        /// (one slow to exit, say), it may be the unconfirmed agent, so an ask then rightly leaves
        /// the node alone; the app asks again every minute.
        fn until_replaced(&self, ask: impl Fn()) {
            until(|| {
                ask();
                self.did() != (String::new(), false)
            });
            assert_eq!(self.did(), (REPLACED.into(), true));
        }

        /// What was asked of launchd, and whether the app's node is the one installed.
        fn did(&self) -> (String, bool) {
            let log = std::fs::read_to_string(self.home.path().join("log")).unwrap_or_default();
            let bin = std::fs::read_to_string(contract::binary(self.home.path()));
            (log, bin.is_ok_and(|b| b == "the new node"))
        }
    }

    fn agent(life: &str, pid: Option<u32>) -> Value {
        json!({"id": "a1", "name": "a", "project": "p", "folder": "/", "runtime": "claude",
               "life": life, "pid": pid, "at": 1})
    }

    const REPLACED: &str = "bootout\nbootstrap\n";

    /// A reading of this Mac's processes, None when they can't be listed.
    type Listing = fn() -> Option<Vec<crate::yoked::tree::Proc>>;

    thread_local! {
        /// What `idle` reads this Mac's processes from on this test's thread, when set.
        pub(super) static LISTING: std::cell::Cell<Option<Listing>> =
            const { std::cell::Cell::new(None) };
    }

    #[test]
    fn an_older_node_isnt_replaced_while_its_processes_cant_tell_a_running_agent_ended() {
        let running = json!([agent("running", Some(999_999))]);
        LISTING.set(Some(|| None));
        // One whose spawn the node never confirmed may run too, as what carries its tag.
        for agents in [running.clone(), json!([agent("unconfirmed", None)])] {
            let mac = Mac::running("0.1.2", agents.clone());
            assert!(!mac.update(), "{agents}");
            assert_eq!(mac.did(), (String::new(), false));
            assert_eq!(mac.asked(), "", "the node was asked to be replaced");
        }
        // A listing that holds nothing of it: the agent ended, so the node is replaced.
        LISTING.set(Some(|| {
            Some(vec![crate::yoked::tree::Proc::new(1, 0, 1, 0)])
        }));
        let mac = Mac::running("0.1.2", running);
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));
        LISTING.set(None);
    }

    #[test]
    fn an_older_node_no_agent_runs_on_is_replaced_at_launch_or_by_a_start() {
        let ended = json!([agent("exited", Some(1)), agent("unconfirmed", None)]);
        let mac = Mac::running("0.1.2", ended.clone());
        mac.until_replaced(|| assert_eq!(mac.update(), mac.did().1));
        assert!(mac.update(), "the new one is current");
        assert_eq!(mac.did(), (REPLACED.into(), true));

        let mac = Mac::running("0.1.2", ended);
        mac.until_replaced(|| mac.ensure().unwrap());
    }

    #[test]
    fn a_start_isnt_sent_when_all_was_stopped_and_resumed_while_the_node_was_installed() {
        let d = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(d.path()));
        let start = |mac: &Mac, go_on: &dyn Fn() -> bool| {
            let (home, wait) = (mac.home.path(), Duration::from_secs(5));
            start_from(home, &mac.bundled, &mac.launchctl, wait, json!({}), go_on)
        };
        let mac = Mac::running("0.1.2", json!([]));
        let unstopped = stop.unstopped_since();
        let e = start(&mac, &|| {
            assert_eq!(mac.did(), (REPLACED.into(), true), "asked too early");
            stop.stop("test");
            stop.resume(&[]).unwrap();
            unstopped()
        });
        assert_eq!(
            e.unwrap_err(),
            "Everything was stopped before this agent was started, so it wasn't."
        );
        // One asked for after the Resume goes.
        start(&mac, &stop.unstopped_since()).unwrap();
    }

    #[test]
    fn the_older_node_has_the_last_word_unless_it_doesnt_know_the_question() {
        let mac = Mac::running("0.1.2", json!([]));
        mac.set_replace(json!({"replacing": false}));
        assert!(!mac.update());
        mac.ensure().unwrap();
        assert_eq!(mac.did(), (String::new(), false));
        // A refusal for any other reason isn't a node too old to ask.
        mac.set_replace(json!("This Mac's Yoke node is busy."));
        assert!(!mac.update());
        mac.ensure().unwrap();
        assert_eq!(mac.did(), (String::new(), false));
        mac.set_replace(Value::Null);
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn an_update_waits_while_a_start_holds_the_node() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path().to_path_buf();
        let (open, gate) = std::sync::mpsc::channel();
        // It says it is the app's own version, so an update that went ahead would find nothing
        // to replace and say it is done.
        let (seen, _) = node_without_count(&h, gate, "not_found");
        let at_home = h.clone();
        // one-shot: a test's start, joined below.
        let started = std::thread::spawn(move || start_on(&at_home, &|| true));
        until(|| seen.lock().unwrap().len() == 1);
        assert!(!update(&h), "an update ran while a start held the node");
        open.send(()).unwrap();
        started.join().unwrap().unwrap();
        // Other tests' starts hold the same lock now and then, so it is asked until it is free.
        let done = std::cell::Cell::new(false);
        until(|| {
            done.set(update(&h));
            done.get()
        });
        assert!(done.get(), "an update with nothing to replace isn't done");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "{seen:?}");
    }

    #[test]
    fn the_older_node_is_asked_again_just_before_it_is_taken_down() {
        let mac = Mac::running("0.1.2", json!([]));
        assert!(mac.update());
        assert_eq!(mac.asked(), "replace\nreplace\n");
        assert_eq!(mac.did(), (REPLACED.into(), true));

        // An agent started on it while the new node was copied: it stays, and is tried again.
        let mac = Mac::running("0.1.2", json!([]));
        mac.set_replace(json!([{"replacing": true}, {"replacing": false}]));
        assert!(!mac.update());
        assert_eq!(mac.did(), (String::new(), false));
        let left: Vec<_> = std::fs::read_dir(contract::binary(mac.home.path()).parent().unwrap())
            .unwrap()
            .collect();
        assert!(left.is_empty(), "the copy is cleaned up: {left:?}");
        mac.set_replace(json!([{"replacing": true}, {"replacing": false}]));
        mac.ensure().unwrap();
        assert_eq!(mac.did(), (String::new(), false));

        // One that refuses the second ask isn't said to be busy: it's an error, and the node
        // gets its starts back.
        let mac = Mac::running("0.1.2", json!([]));
        mac.set_replace(json!([{"replacing": true}, "This Mac's Yoke node is busy."]));
        let e = mac.ensure().unwrap_err();
        assert_eq!(
            e,
            "This Mac's Yoke node refused: This Mac's Yoke node is busy."
        );
        assert_eq!(mac.asked(), "replace\nreplace\ncancel\n");
        assert_eq!(mac.did(), (String::new(), false));
    }

    #[test]
    fn yoked_install_from_leaves_an_older_node_an_agent_started_on_meanwhile() {
        let wait = Duration::from_secs(5);
        let mac = Mac::running("0.1.2", json!([]));
        mac.set_replace(json!([{"replacing": true}, {"replacing": false}]));
        let e = install_with(mac.home.path(), &mac.bundled, &mac.launchctl, wait).unwrap_err();
        assert_eq!(e, "An agent started on this Mac's older node meanwhile, so it wasn't replaced. Stop its agents, then try again.");
        assert_eq!(mac.asked(), "replace\nreplace\n");
        assert_eq!(mac.did(), (String::new(), false));
    }

    #[test]
    fn a_node_installed_where_none_ran_goes_ahead_whatever_answers_meanwhile() {
        let mac = Mac::running("0.1.2", json!([]));
        mac.set_replace(json!("This Mac's Yoke node is still starting."));
        let wait = Duration::from_secs(5);
        install(mac.home.path(), &mac.bundled, &mac.launchctl, wait, false).unwrap();
        assert_eq!(mac.asked(), "");
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn an_install_that_stops_short_gives_the_older_node_its_starts_back() {
        use std::os::unix::fs::PermissionsExt;
        let mac = Mac::running("0.1.2", json!([]));
        std::fs::set_permissions(&mac.bundled, std::fs::Permissions::from_mode(0o000)).unwrap();
        let e = mac.ensure().unwrap_err();
        assert!(e.starts_with("couldn't copy the node"), "{e}");
        assert_eq!(mac.asked(), "replace\ncancel\n");
        assert_eq!(mac.did(), (String::new(), false));
    }

    #[test]
    fn an_agent_starts_on_the_runtime_picked_for_it_and_on_no_other_login() {
        let start = |runtime| start_params(json!({"name": "scout"}), runtime, None, None, None);
        assert_eq!(
            start("claude"),
            Ok(json!({"name": "scout", "runtime": "claude"}))
        );
        assert_eq!(
            start("codex"),
            Ok(json!({"name": "scout", "runtime": "codex"}))
        );
        assert_eq!(
            start_params(json!({}), "codex", Some("sol"), Some("high"), None),
            Ok(json!({"runtime": "codex", "model": "sol", "effort": "high"}))
        );
        for other in ["", "gemini", "Codex"] {
            assert_eq!(
                start(other).unwrap_err(),
                "This Mac's Yoke node runs Claude or Codex agents."
            );
        }
    }

    #[test]
    fn a_message_finds_the_agent_its_person_added_and_never_another_of_its_name() {
        let agents = json!([
            {"id": "b", "was": ["a", "a2"], "name": "scout", "runtime": "claude", "life": "exited", "project": "one"},
            {"id": "c", "name": "Scout", "runtime": "claude", "life": "running", "project": "two"},
            {"id": "d", "name": "probe", "runtime": "codex", "life": "exited", "project": "one"},
            {"id": "e", "name": "AD", "runtime": "claude", "role": "concierge", "project": "one"}
        ]);
        let find = |pinned: &str| own_run_of(&agents, pinned);
        let is = |id: &str, project: &str| Ok((id.to_string(), project.to_string()));
        assert_eq!(find("a"), is("b", "one"));
        assert_eq!(find("c"), is("c", "two"));
        assert!(find("gone").is_err());
        assert!(find("probe").is_err(), "a name isn't an id");
        assert!(find("e").is_err());
        // It is remembered by its first id, which its node keeps.
        assert_eq!(first_id(&agents[0]).as_deref(), Some("a"));
        assert_eq!(first_id(&agents[1]).as_deref(), Some("c"));
    }

    #[test]
    fn adding_an_agent_takes_the_running_one_of_that_name_and_refuses_when_two_run() {
        let agents = json!([
            {"id": "b", "was": ["a"], "name": "scout", "life": "running", "project": "one"},
            {"id": "c", "name": "Scout", "life": "exited", "project": "two"},
            {"id": "d", "name": "probe", "life": "running", "project": "one"},
            {"id": "e", "name": "Probe", "life": "running", "project": "two"}
        ]);
        assert_eq!(own_id_of(&agents, "SCOUT"), Ok(Some("a".into())));
        assert_eq!(own_id_of(&agents, "gone"), Ok(None));
        assert_eq!(
            own_id_of(&agents, "probe").unwrap_err(),
            "This Mac runs more than one agent named probe. Stop the others, then add it."
        );
    }

    #[test]
    fn adding_an_agent_that_ended_takes_it_unless_several_had_its_name() {
        let agents = json!([
            {"id": "b", "was": ["a"], "name": "scout", "runtime": "claude", "life": "exited", "session": "s1", "project": "one"},
            {"id": "f", "name": "scout", "runtime": "codex", "life": "exited", "project": "two"},
            {"id": "c", "name": "probe", "runtime": "codex", "life": "stopped", "session": "s2", "project": "one"},
            {"id": "d", "name": "Probe", "runtime": "claude", "life": "exited", "session": "s3", "project": "two"},
            {"id": "g", "name": "finch", "runtime": "claude", "life": "exited", "project": "one"},
            {"id": "e", "name": "AD", "runtime": "claude", "life": "exited", "role": "concierge", "project": "one"}
        ]);
        // A message wakes one that ended, so it can be added.
        assert_eq!(own_id_of(&agents, "Scout"), Ok(Some("a".into())));
        assert_eq!(
            to_add_of(&agents, "Scout"),
            [("scout".to_string(), "claude".to_string())]
        );
        assert_eq!(own_id_of(&agents, "AD"), Ok(None));
        assert_eq!(
            own_id_of(&agents, "probe").unwrap_err(),
            "This Mac has had more than one agent named probe, so Yoke can't tell which one to add. Add an agent with another name instead."
        );
        assert!(to_add_of(&agents, "probe").is_empty());
        // One that never began a conversation can't be woken.
        assert_eq!(
            own_id_of(&agents, "finch").unwrap_err(),
            "finch ended before it began a conversation, so no message can reach it. Start it again, then add it."
        );
    }

    #[test]
    fn adding_an_agent_starts_a_node_that_isnt_running_or_says_it_isnt_answering() {
        let mac = Mac::running(
            VERSION,
            json!([{"id": "a", "name": "scout", "runtime": "claude", "life": "running", "project": "one"}]),
        );
        let home = mac.home.path();
        let sock = contract::dir(home).join(contract::CALL_SOCKET);
        let away = sock.with_extension("away");
        std::fs::rename(&sock, &away).unwrap();
        assert_eq!(
            own_agent_id_from(home, "scout", || false).unwrap_err(),
            NODE_AWAY
        );
        let start = || std::fs::rename(&away, &sock).is_ok();
        assert_eq!(
            own_agent_id_from(home, "scout", start),
            Ok(Some("a".into()))
        );
        // One that answers isn't started again.
        assert_eq!(
            own_agent_id_from(home, "scout", || panic!("started again")),
            Ok(Some("a".into()))
        );
    }

    #[test]
    fn what_the_node_says_of_a_message_and_its_run_is_read_without_its_macs_details() {
        let no = |body: Value| Sent::Answer {
            ok: false,
            body: body.as_object().unwrap().clone(),
        };
        let yes = Sent::Answer {
            ok: true,
            body: Map::new(),
        };
        assert_eq!(taken(yes), Taken::Yes);
        assert_eq!(taken(no(json!({"error": "x", "busy": true}))), Taken::Later);
        assert_eq!(taken(Sent::NotTaken("x".into())), Taken::Later);
        let older = "This Mac's Yoke node doesn't take \"agent.message\".";
        assert_eq!(taken(no(json!({"error": older}))), Taken::Later);
        let why = |error: &str| taken(no(json!({"error": error})));
        assert_eq!(why(crate::yoked::caller::REFUSED), Taken::Later);
        assert_eq!(
            why("/Users/sam/secret-plan isn't a folder on this Mac."),
            Taken::No("it ran into a problem on its owner's Mac.".into())
        );
        let stopped = "It was stopped while it was starting.";
        assert_eq!(why(stopped), Taken::No(stopped.into()));
        assert_eq!(taken(Sent::Unanswered("x".into())), Taken::Waiting);

        let said = |v: Value| said_of(v.as_object().unwrap());
        let done = |outcome: &str, text: &str| {
            said(json!({"state": "done", "outcome": outcome, "text": text}))
        };
        assert_eq!(said(json!({"state": "working"})), Some(Said::Working));
        assert_eq!(done("completed", " hi "), Some(Said::Answer("hi".into())));
        assert_eq!(done("completed", ""), Some(Said::Nothing));
        assert_eq!(said(json!({"state": "ended"})), Some(Said::Nothing));
        for failed in [
            done("failed", "/Users/sam/secret"),
            said(json!({"state": "ended", "text": "/Users/sam/secret"})),
        ] {
            let Some(Said::Failed(why)) = failed else {
                panic!("{failed:?}")
            };
            assert!(!why.contains("sam"), "{why}");
        }
        assert_eq!(said(json!({"state": "new"})), None);
    }

    #[test]
    fn own_agents_are_those_that_may_run_once_per_name_without_a_concierge() {
        let agents = json!([
            {"name": "scout", "runtime": "claude", "life": "running", "project": "a"},
            {"name": "Scout", "runtime": "claude", "life": "running", "project": "b"},
            {"name": "probe", "runtime": "codex", "life": "starting", "project": "a"},
            {"name": "old", "runtime": "claude", "life": "exited", "project": "a"},
            {"name": "gone", "runtime": "claude", "life": "stopped", "project": "a"},
            {"name": "AD", "runtime": "claude", "life": "running", "role": "concierge", "project": "a"},
            {"name": "odd", "life": "running", "project": "a"}
        ]);
        assert_eq!(
            own_of(&agents),
            [
                ("scout".to_string(), "claude".to_string()),
                ("probe".to_string(), "codex".to_string())
            ]
        );
        assert!(own_of(&json!(null)).is_empty());
    }

    #[test]
    fn an_update_whose_install_failed_is_tried_again() {
        use std::os::unix::fs::PermissionsExt;
        let mac = Mac::running("0.1.2", json!([]));
        std::fs::set_permissions(&mac.bundled, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(!mac.update(), "a copy that failed is tried again");
        assert_eq!(mac.did(), (String::new(), false));
        std::fs::set_permissions(&mac.bundled, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));

        // launchd took the new node, yet the older one still answers.
        let mac = Mac::running("0.1.2", json!([]));
        std::fs::write(
            &mac.launchctl,
            format!(
                "#!/bin/sh\necho \"$1\" >> '{}/log'\nexit 0\n",
                mac.home.path().display()
            ),
        )
        .unwrap();
        assert!(
            !mac.update(),
            "an older node that still answers is tried again"
        );
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn an_update_launchd_didnt_start_loads_the_node_again_next_time() {
        use std::os::unix::fs::PermissionsExt;
        let mac = Mac::running("0.1.2", json!([]));
        let h = mac.home.path();
        let sock = contract::dir(h).join(contract::CALL_SOCKET);
        // launchd as `loaded` says: bootout unloads the node and takes its socket away; bootstrap,
        // unless told to fail, loads it and brings it back as the app's version.
        std::fs::write(
            &mac.launchctl,
            format!(
                "#!/bin/sh\n[ \"$1\" = print ] && {{ [ \"$2\" = '{l}' ] || exit 64; [ -e '{h}/loaded' ] || exit 113; exit 0; }}\necho \"$1\" >> '{h}/log'\ncase \"$1\" in\nbootout) rm -f '{h}/loaded'; mv '{s}' '{s}.away' 2>/dev/null; exit 0;;\nbootstrap) [ -e '{h}/fail' ] && exit 1; touch '{h}/loaded'; mv '{s}.away' '{s}' 2>/dev/null; printf {VERSION} > '{h}/version'; exit 0;;\nesac\n",
                h = h.display(),
                s = sock.display(),
                l = label(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&mac.launchctl, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(h.join("fail"), "").unwrap();
        assert!(!mac.update());
        assert_eq!(mac.did(), ("bootout\nbootstrap\nbootstrap\n".into(), true));
        std::fs::remove_file(h.join("fail")).unwrap();
        // Uninstalled before the next pass: it stays uninstalled.
        let (bin, plist) = (contract::binary(h), plist_of(h));
        let kept = (std::fs::read(&bin).unwrap(), std::fs::read(&plist).unwrap());
        std::fs::remove_file(&bin).unwrap();
        std::fs::remove_file(&plist).unwrap();
        assert!(mac.update());
        assert_eq!(mac.did(), ("bootout\nbootstrap\nbootstrap\n".into(), false));
        std::fs::write(&bin, kept.0).unwrap();
        std::fs::write(&plist, kept.1).unwrap();
        assert!(mac.update(), "the node launchd didn't load is loaded again");
        let reloaded = "bootout\nbootstrap\nbootstrap\nbootout\nbootstrap\n";
        assert_eq!(mac.did(), (reloaded.into(), true));

        // Loaded but not answering yet, as at login or while launchd restarts it: it is left to start.
        std::fs::rename(&sock, sock.with_extension("away")).unwrap();
        assert!(!mac.update());
        assert_eq!(mac.did(), (reloaded.into(), true));
        // launchctl failing for another reason isn't launchd saying it has no job for the node.
        std::fs::remove_file(h.join("loaded")).unwrap();
        let script = std::fs::read_to_string(&mac.launchctl).unwrap();
        std::fs::write(&mac.launchctl, script.replace("exit 113", "exit 112")).unwrap();
        assert!(!mac.update());
        assert_eq!(mac.did(), (reloaded.into(), true));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn launchd_is_asked_for_the_job_by_its_domain_and_label() {
        let launchctl = Path::new("/bin/launchctl");
        // Read-only, in the system domain every Mac has, with or without a login session.
        assert!(loaded(launchctl, "system/com.apple.notifyd"));
        assert!(!loaded(launchctl, "system/is.yoke.no-such-job"));
    }

    #[test]
    fn a_node_that_names_no_version_is_older() {
        let mac = Mac::running("", json!([]));
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn a_node_of_the_apps_version_or_newer_is_left_alone() {
        for version in [VERSION, "999.0.0"] {
            let mac = Mac::running(version, json!([]));
            assert!(mac.update());
            mac.ensure().unwrap();
            assert_eq!(mac.did(), (String::new(), false), "{version}");
        }
    }

    #[test]
    fn an_older_node_waits_until_no_agent_runs_on_it() {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("/bin/sleep");
        cmd.arg("60");
        // SAFETY: setsid is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let mut child = cmd.spawn().unwrap();
        let running = json!([agent("running", Some(child.id()))]);
        let mac = Mac::running("0.1.2", running.clone());
        // One starting, and a list the app can't read, may each be a running agent too.
        for agents in [
            running.clone(),
            json!([agent("starting", None)]),
            json!("?"),
        ] {
            mac.set_agents(agents.clone());
            assert!(!mac.update(), "{agents}");
            mac.ensure().unwrap();
            assert_eq!(mac.did(), (String::new(), false), "{agents}");
        }
        // Its process is gone, though the node still lists it as running.
        child.kill().unwrap();
        child.wait().unwrap();
        mac.set_agents(running);
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn yoked_install_from_installs_only_as_the_app_would_and_says_what_it_did() {
        let wait = Duration::from_secs(5);
        let mac = Mac::running("0.1.2", json!([]));
        let said = install_with(mac.home.path(), &mac.bundled, &mac.launchctl, wait).unwrap();
        assert!(said.starts_with("Installed "), "{said}");
        assert_eq!(mac.did(), (REPLACED.into(), true));
        // Now the app's own version runs: left as it is.
        let said = install_with(mac.home.path(), &mac.bundled, &mac.launchctl, wait).unwrap();
        assert_eq!(
            said,
            "This Mac's node is already as new as the app's; it was left as it is."
        );
        assert_eq!(mac.did(), (REPLACED.into(), true));

        let mac = Mac::running("0.1.2", json!([agent("starting", None)]));
        let e = install_with(mac.home.path(), &mac.bundled, &mac.launchctl, wait).unwrap_err();
        assert_eq!(e, "An agent runs on this Mac's older node, so it wasn't replaced. Stop its agents, then try again.");
        assert_eq!(mac.did(), (String::new(), false));
        let e = install_with(
            mac.home.path(),
            &mac.home.path().join("nope"),
            &mac.launchctl,
            wait,
        )
        .unwrap_err();
        assert!(e.ends_with("nope isn't a file."), "{e}");
    }

    #[test]
    fn yoked_uninstall_removes_the_node_and_its_agent_but_keeps_its_files_and_running_agents() {
        let wait = Duration::from_secs(5);
        let mac = Mac::running("0.1.2", json!([agent("starting", None)]));
        let h = mac.home.path();
        mac.set_agents(json!([]));
        install_with(h, &mac.bundled, &mac.launchctl, wait).unwrap();
        let plist = h.join("Library/LaunchAgents/is.yoke.yoked.plist");
        let kept = contract::dir(h).join("server.json");
        std::fs::write(&kept, "{}").unwrap();

        mac.set_agents(json!([agent("starting", None)]));
        let e = uninstall_with(h, &mac.launchctl).unwrap_err();
        assert_eq!(e, "An agent runs on this Mac's node, so it wasn't removed. Stop its agents, then try again.");
        assert!(plist.is_file() && contract::binary(h).is_file());
        assert_eq!(mac.did().0, REPLACED);

        mac.set_agents(json!([]));
        let said = uninstall_with(h, &mac.launchctl).unwrap();
        assert!(
            said.starts_with("Removed this Mac's node; its files in "),
            "{said}"
        );
        assert_eq!(mac.did().0, format!("{REPLACED}bootout\n"));
        assert!(!plist.exists() && !contract::binary(h).exists());
        assert!(kept.is_file(), "the node's files stay");
    }

    #[test]
    fn yoked_uninstall_keeps_a_node_launchd_didnt_stop_taking_starts_and_removes_one_not_running() {
        use std::os::unix::fs::PermissionsExt;
        let mac = Mac::running("0.1.2", json!([]));
        let h = mac.home.path();
        install_with(h, &mac.bundled, &mac.launchctl, Duration::from_secs(5)).unwrap();
        let refusing = h.join("launchctl-refuses");
        std::fs::write(&refusing, "#!/bin/sh\nexit 3\n").unwrap();
        std::fs::set_permissions(&refusing, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_file(h.join("asked"));
        let e = uninstall_with(h, &refusing).unwrap_err();
        assert_eq!(
            e,
            "launchd didn't stop this Mac's node, so it wasn't removed and still runs."
        );
        assert!(plist_of(h).is_file() && contract::binary(h).is_file());
        // The node it was left running takes starts again at once.
        assert_eq!(mac.asked(), "replace\ncancel\n");

        // No node answers: what's left of one is removed, even when launchd has nothing loaded.
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        std::fs::create_dir_all(plist_of(h).parent().unwrap()).unwrap();
        std::fs::write(plist_of(h), "plist").unwrap();
        let said = uninstall_with(h, &refusing).unwrap();
        assert!(said.starts_with("Removed this Mac's node"), "{said}");
        assert!(said.ends_with(" stay."), "no node ever ran: {said}");
        assert!(!plist_of(h).exists());
    }

    #[test]
    fn yoked_uninstall_says_agents_may_still_run_when_the_node_had_died() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        a_node_died(h);
        let nothing_loaded = Path::new("/usr/bin/false");
        let warning = ". The node wasn't running, so it couldn't say which agents it had started: some may still be running.";
        // A folder in the binary's place can't be removed as a file.
        std::fs::create_dir_all(contract::binary(h)).unwrap();
        for run in ["first", "second"] {
            let e = uninstall_with(h, nothing_loaded).unwrap_err();
            assert!(e.starts_with("couldn't remove "), "{run}: {e}");
            assert!(e.ends_with(warning), "{run}: {e}");
        }
        std::fs::remove_dir(contract::binary(h)).unwrap();
        let said = uninstall_with(h, nothing_loaded).unwrap();
        assert!(said.starts_with("Removed this Mac's node"), "{said}");
        assert!(said.ends_with(warning), "{said}");
        assert!(!plist_of(h).exists());
        let again = uninstall_with(h, nothing_loaded).unwrap();
        assert!(again.ends_with(" stay."), "uninstalled already: {again}");

        // One that ran no agent when it was stopped isn't taken for a dead one by the next run.
        let mac = Mac::running("0.1.2", json!([]));
        let h = mac.home.path();
        std::fs::create_dir_all(plist_of(h).parent().unwrap()).unwrap();
        std::fs::write(plist_of(h), "plist").unwrap();
        std::fs::create_dir_all(contract::binary(h)).unwrap();
        let e = uninstall_with(h, &mac.launchctl).unwrap_err();
        assert!(
            e.starts_with("couldn't remove ") && !e.contains("agents"),
            "{e}"
        );
        assert!(!died(h));
    }

    #[test]
    fn the_follower_updates_again_until_done_and_still_sends_stop() {
        let d = tempfile::tempdir().unwrap();
        let seen = recording(d.path());
        let (tx, calls) = std::sync::mpsc::channel();
        let mut left = 2;
        let f = Follower::new(
            d.path().to_path_buf(),
            move || {
                left -= 1;
                tx.send(()).unwrap();
                left == 0
            },
            |_| {},
        );
        let soon = Duration::from_secs(10);
        calls.recv_timeout(soon).unwrap();
        f.set(false);
        calls.recv_timeout(soon).unwrap();
        assert_eq!(*seen.lock().unwrap(), ["resume"]);
        f.set(false);
        let until = Instant::now() + soon;
        while seen.lock().unwrap().len() < 2 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(*seen.lock().unwrap(), ["resume", "resume"]);
        assert!(calls.try_recv().is_err(), "done is done");
    }

    #[test]
    fn a_stop_the_old_node_took_goes_again_to_the_node_an_update_installs() {
        let d = tempfile::tempdir().unwrap();
        let old = node(d.path(), |_, _| false, None);
        let (tx, calls) = std::sync::mpsc::channel();
        let dir = d.path().to_path_buf();
        let mut n = 0;
        // The first update finds the old node busy; the second replaces it.
        let f = Follower::new(
            d.path().to_path_buf(),
            move || {
                n += 1;
                let new = (n == 2).then(|| node(&dir, |_, _| false, None));
                tx.send(new).unwrap();
                n == 2
            },
            |_| {},
        );
        let soon = Duration::from_secs(10);
        assert!(calls.recv_timeout(soon).unwrap().is_none());
        f.set(true);
        let new = calls.recv_timeout(soon).unwrap().unwrap();
        let until = Instant::now() + soon;
        while new.lock().unwrap().is_empty() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(*old.lock().unwrap(), ["stop agents"]);
        assert_eq!(
            *new.lock().unwrap(),
            ["stop agents"],
            "the new node never took the Stop"
        );
    }

    #[test]
    fn the_update_still_runs_while_a_stop_waits_to_go_again() {
        let d = tempfile::tempdir().unwrap();
        // A node that crashed: its socket is left, and nothing listens on it.
        a_dead_socket(d.path());
        let (tx, calls) = std::sync::mpsc::channel();
        // Retries far apart, so the Stop is waiting to go again for the whole test.
        let retry = (Duration::from_secs(30), Duration::from_secs(60));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            move || {
                let _ = tx.send(());
                false
            },
            |_| {},
            |_| {},
            retry,
            Duration::from_millis(20),
        );
        f.set(true);
        let soon = Duration::from_secs(5);
        for _ in 0..4 {
            calls
                .recv_timeout(soon)
                .expect("a waiting Stop held the update back");
        }
    }

    #[test]
    fn a_resume_waiting_to_go_again_goes_to_the_node_an_update_installs_not_a_stop() {
        let d = tempfile::tempdir().unwrap();
        let old = node(d.path(), |method, _| method == "resume", None);
        let install: std::sync::Arc<std::sync::Mutex<Option<Seen>>> = Default::default();
        let (want_new, dir) = (
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            d.path().to_path_buf(),
        );
        let (flag, slot) = (want_new.clone(), install.clone());
        let f = Follower::retrying(
            d.path().to_path_buf(),
            move || {
                if !flag.load(std::sync::atomic::Ordering::SeqCst) {
                    return false;
                }
                *slot.lock().unwrap() = Some(node(&dir, |_, _| false, None));
                true
            },
            |_| {},
            |_| {},
            (Duration::from_millis(200), Duration::from_millis(400)),
            Duration::from_millis(20),
        );
        f.set(true);
        wait_for(|| !old.lock().unwrap().is_empty(), Duration::from_secs(5));
        f.set(false);
        wait_for(|| old.lock().unwrap().len() >= 2, Duration::from_secs(5));
        assert_eq!(*old.lock().unwrap(), ["stop agents", "resume"]);
        // The old node refused the Resume; an update installs a new node while it waits.
        want_new.store(true, std::sync::atomic::Ordering::SeqCst);
        wait_for(|| install.lock().unwrap().is_some(), Duration::from_secs(5));
        let new = install.lock().unwrap().clone().unwrap();
        wait_for(|| !new.lock().unwrap().is_empty(), Duration::from_secs(5));
        assert_eq!(*new.lock().unwrap(), ["resume"]);
    }

    #[test]
    fn an_agents_folder_is_the_projects_or_inside_it() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("p");
        std::fs::create_dir_all(p.join("sub")).unwrap();
        std::fs::create_dir_all(d.path().join("other")).unwrap();
        assert!(inside(&p, &p));
        assert!(inside(&p.join("sub"), &p));
        assert!(!inside(&p.join("sub/../.."), &p));
        assert!(!inside(&d.path().join("other"), &p));
        assert!(!inside(&p.join("missing"), &p));
    }

    type Seen = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

    /// A stand-in node for any number of connections, recording each request's method. It refuses
    /// the first stop.
    fn recording(dir: &Path) -> Seen {
        node(dir, |method, before| method == "stop" && before == 0, None)
    }

    /// A stand-in node recording each request's method. `refuse` says whether it refuses a request,
    /// from its method and how many came before it; with a `gate`, each answer waits for a send on
    /// it. It takes the socket a node that crashed left behind.
    fn node(
        dir: &Path,
        refuse: fn(&str, usize) -> bool,
        gate: Option<std::sync::mpsc::Receiver<()>>,
    ) -> Seen {
        let seen: Seen = Default::default();
        let l = crate::yoked::call::listen(dir).unwrap();
        let s = seen.clone();
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let mut out = c.try_clone().unwrap();
                for line in BufReader::new(c).lines().map_while(Result::ok) {
                    let Ok(Message::Request { id, method, params }) = Message::parse(&line) else {
                        continue;
                    };
                    let refused = if method == "connect" {
                        false
                    } else {
                        let only = params.get("agents_only") == Some(&Value::Bool(true));
                        let seen = if only {
                            format!("{method} agents")
                        } else {
                            method.clone()
                        };
                        let mut s = s.lock().unwrap();
                        let refused = refuse(&method, s.len());
                        s.push(seen);
                        drop(s);
                        if let Some(g) = &gate {
                            let _ = g.recv();
                        }
                        refused
                    };
                    let m = if refused {
                        Message::error(&id, "busy")
                    } else {
                        Message::ok(&id, json!({}))
                    };
                    writeln!(out, "{}", m.to_line()).unwrap();
                }
            }
        });
        seen
    }

    /// Wait up to 20 s, four retries, for `done`.
    fn until(done: impl Fn() -> bool) {
        let end = Instant::now() + 4 * RETRY;
        while !done() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn the_follower_sends_the_latest_state_again_until_the_node_takes_it() {
        let d = tempfile::tempdir().unwrap();
        let seen = recording(d.path());
        let f = quick(d.path(), |_| {});
        f.set(true);
        until(|| seen.lock().unwrap().len() >= 2);
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "stop agents"]);
        f.set(false);
        until(|| seen.lock().unwrap().len() >= 3);
        assert_eq!(
            *seen.lock().unwrap(),
            ["stop agents", "stop agents", "resume"]
        );
    }

    /// A stand-in for v0.1.29's node, in the home `h`. It answers a start only once `gate` lets it,
    /// as after a sign-in check, and refuses it only if everything is stopped then.
    fn node_without_count(
        h: &Path,
        gate: std::sync::mpsc::Receiver<()>,
        ended: &'static str,
    ) -> (Seen, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        node_starting(h, gate, ended, |id, stopped, _| {
            Some(if stopped {
                Message::error(id, crate::yoked::server::STOPPED)
            } else {
                Message::ok(id, json!({"result": id}))
            })
        })
    }

    /// A stand-in node in the home `h`. Once `gate` lets it, it answers a start with what `answer`
    /// says for its id, whether everything is stopped then, and how many starts came before; with
    /// none, it closes the connection. It records each request but `connect` and `node.status`,
    /// with the agent an `agent.stop` names, and answers `agent.stop` with `ended`.
    fn node_starting(
        h: &Path,
        gate: std::sync::mpsc::Receiver<()>,
        ended: &'static str,
        answer: fn(&str, bool, usize) -> Option<Message>,
    ) -> (Seen, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
        use std::sync::Arc;
        let dir = contract::dir(h);
        std::fs::create_dir_all(&dir).unwrap();
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        let (seen, stopped) = (Seen::default(), Arc::new(AtomicBool::new(false)));
        let (s, st) = (seen.clone(), Arc::clone(&stopped));
        let gate = Arc::new(Mutex::new(gate));
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let (s, st, gate) = (s.clone(), Arc::clone(&st), gate.clone());
                // one-shot: one connection to it.
                std::thread::spawn(move || {
                    let mut out = c.try_clone().unwrap();
                    for line in BufReader::new(c).lines().map_while(Result::ok) {
                        let Ok(Message::Request { id, method, params }) = Message::parse(&line)
                        else {
                            continue;
                        };
                        let note = |what: String| s.lock().unwrap().push(what);
                        let m = match method.as_str() {
                            "connect" => Message::ok(&id, json!({})),
                            "node.status" => Message::ok(&id, json!({"node": VERSION})),
                            "agent.start" => {
                                let starts = |s: &&String| s.starts_with("start ");
                                let before = s.lock().unwrap().iter().filter(starts).count();
                                note(format!("start {id}"));
                                let _ = gate.lock().unwrap().recv();
                                match answer(&id, st.load(SeqCst), before) {
                                    Some(m) => m,
                                    None => return,
                                }
                            }
                            "agent.stop" => {
                                note(format!("end {}", params["agent"].as_str().unwrap()));
                                Message::ok(&id, json!({"result": ended}))
                            }
                            other => {
                                st.store(other == "stop", SeqCst);
                                note(other.into());
                                Message::ok(&id, json!({}))
                            }
                        };
                        let _ = writeln!(out, "{}", m.to_line());
                    }
                });
            }
        });
        (seen, stopped)
    }

    fn start_on(h: &Path, go_on: &dyn Fn() -> bool) -> Result<Map<String, Value>, String> {
        let none = h.join("none");
        start_from(h, &none, &none, Duration::from_secs(5), json!({}), go_on)
    }

    #[test]
    fn a_start_and_a_message_at_any_level_go_to_a_node_that_cant_ask() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let (open, gate) = std::sync::mpsc::channel();
        drop(open);
        let (seen, _) = node_without_count(h, gate, "not_found");
        let none = h.join("none");
        let params = json!({"autonomy": "yolo"});
        start_from(h, &none, &none, Duration::from_secs(5), params, &|| true).unwrap();
        let params = json!({"agent": "a1", "text": "hi", "autonomy": "yolo"});
        let sent = send_message(&contract::dir(h), "m1", params);
        assert_eq!(sent, Taken::Yes);
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn a_message_the_node_never_answers_holds_up_no_start_and_soon_lets_go() {
        let home = tempfile::tempdir().unwrap();
        let dir = contract::dir(home.path());
        std::fs::create_dir_all(&dir).unwrap();
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        let (asked, heard) = std::sync::mpsc::channel();
        // one-shot: a test's stand-in node, which never answers a message.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let asked = asked.clone();
                // one-shot: one connection to it.
                std::thread::spawn(move || {
                    let mut out = c.try_clone().unwrap();
                    for line in BufReader::new(c).lines().map_while(Result::ok) {
                        match Message::parse(&line) {
                            Ok(Message::Request { method, .. }) if method == "agent.message" => {
                                asked.send(()).unwrap();
                            }
                            Ok(Message::Request { id, .. }) => {
                                let ok = Message::ok(&id, json!({}));
                                let _ = writeln!(out, "{}", ok.to_line());
                            }
                            _ => {}
                        }
                    }
                });
            }
        });
        let at = dir.clone();
        let sent = std::thread::spawn(move || {
            let held = NODE.lock().unwrap_or_else(|e| e.into_inner());
            let params = json!({"agent": "a1", "text": "hi", "autonomy": "teammate"});
            let began = Instant::now();
            (
                message_from(held, &at, "m1", params, &|| true),
                began.elapsed(),
            )
        });
        heard.recv_timeout(Duration::from_secs(20)).unwrap();
        // The lock a start needs is free meanwhile, and the node isn't taken away.
        let held = NODE.lock().unwrap_or_else(|e| e.into_inner());
        assert!(starting(&dir), "it held up every start until it let go");
        drop(held);
        let (taken, took) = sent.join().unwrap();
        assert_eq!(taken, Taken::Waiting);
        assert!(took < Duration::from_secs(30), "{took:?}");
    }

    #[test]
    fn a_node_isnt_resumed_while_it_has_a_start_from_before_the_stop() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path().to_path_buf();
        let (open, gate) = std::sync::mpsc::channel();
        let (seen, _) = node_without_count(&h, gate, "not_found");
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&h));
        wired(&contract::dir(&h), &stop);
        let go_on = stop.unstopped_since();
        // one-shot: a test's start, joined below.
        let started = std::thread::spawn(move || start_on(&h, &go_on));
        until(|| seen.lock().unwrap().len() == 1);
        stop.stop("test");
        until(|| seen.lock().unwrap().len() == 2);
        stop.resume(&[]).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(seen.lock().unwrap()[1..], ["stop"], "resumed too early");
        // A Stop that comes meanwhile goes at once.
        stop.stop("test");
        until(|| seen.lock().unwrap().len() == 3);
        assert_eq!(seen.lock().unwrap()[1..], ["stop", "stop"]);
        stop.resume(&[]).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(seen.lock().unwrap()[1..], ["stop", "stop"]);
        open.send(()).unwrap();
        assert_eq!(
            started.join().unwrap().unwrap_err(),
            "Everything was stopped while this agent was starting, so it isn't running."
        );
        until(|| seen.lock().unwrap().len() == 4);
        assert_eq!(seen.lock().unwrap()[1..], ["stop", "stop", "resume"]);
    }

    #[test]
    fn a_resume_held_for_a_start_from_before_the_stop_reaches_the_node_an_update_installs() {
        use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
        use std::sync::Arc;
        let home = tempfile::tempdir().unwrap();
        let h = home.path().to_path_buf();
        let dir = contract::dir(&h);
        let (open, gate) = std::sync::mpsc::channel();
        let (old, _) = node_without_count(&h, gate, "not_found");
        // As the app's own Stop says: no once anything has been stopped since the start was asked.
        let stopped = Arc::new(AtomicBool::new(false));
        let since = stopped.clone();
        let go_on = move || !since.load(SeqCst);
        let at_home = h.clone();
        // one-shot: a test's start, joined by the update below.
        let start = std::thread::spawn(move || start_on(&at_home, &go_on));
        until(|| old.lock().unwrap().len() == 1);
        let replace = Arc::new(AtomicBool::new(false));
        let new: Arc<Mutex<Option<Seen>>> = Default::default();
        let (go, slot, at) = (replace.clone(), new.clone(), dir.clone());
        let mut start = Some(start);
        let f = Follower::retrying(
            dir.clone(),
            // On the follower's own thread: the held start is answered, and then the older node
            // is replaced before the follower looks at its held Resume again.
            move || {
                if !go.load(SeqCst) {
                    return false;
                }
                open.send(()).unwrap();
                let said = start.take().unwrap().join().unwrap();
                assert!(said.is_err(), "{said:?}");
                assert!(!start_before_stop(&at));
                *slot.lock().unwrap() = Some(node(&at, |_, _| false, None));
                true
            },
            |_| {},
            |_| {},
            (Duration::from_secs(30), Duration::from_secs(60)),
            Duration::from_millis(20),
        );
        stopped.store(true, SeqCst);
        f.set(true);
        until(|| old.lock().unwrap().len() == 2);
        assert_eq!(old.lock().unwrap()[1..], ["stop"]);
        f.set(false);
        // Once the follower has taken the Resume, it holds it for the start.
        until(|| f.want.0.lock().unwrap().is_none());
        assert!(
            f.want.0.lock().unwrap().is_none(),
            "the Resume wasn't taken"
        );
        assert!(start_before_stop(&dir));
        replace.store(true, SeqCst);
        until(|| {
            new.lock()
                .unwrap()
                .as_ref()
                .is_some_and(|s| !s.lock().unwrap().is_empty())
        });
        let new = new
            .lock()
            .unwrap()
            .clone()
            .expect("no update replaced the node");
        assert_eq!(
            *new.lock().unwrap(),
            ["resume"],
            "the new node was stopped though the person resumed"
        );
        assert_eq!(old.lock().unwrap()[1..], ["stop"]);
    }

    #[test]
    fn two_starts_go_to_the_node_at_once_and_a_stop_between_them_reaches_both() {
        for wire in [true, false] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path().to_path_buf();
            let (open, gate) = std::sync::mpsc::channel();
            let (seen, _) = node_without_count(&h, gate, "cancelled");
            let stop = std::sync::Arc::new(crate::stop::Stop::load(&h));
            if wire {
                wired(&contract::dir(&h), &stop);
            }
            let start = || {
                let (h, go_on) = (h.clone(), stop.unstopped_since());
                // one-shot: a test's start, joined below.
                std::thread::spawn(move || start_on(&h, &go_on))
            };
            let (first, second) = (start(), start());
            until(|| seen.lock().unwrap().len() == 2);
            let starts = seen.lock().unwrap().clone();
            assert_eq!(starts.len(), 2, "one waited for the other: {starts:?}");
            stop.stop("test");
            if wire {
                until(|| seen.lock().unwrap().len() == 3);
            }
            stop.resume(&[]).unwrap();
            let said = "Everything was stopped while this agent was starting, so it ";
            open.send(()).unwrap();
            until(|| first.is_finished() || second.is_finished());
            if wire {
                // One has answered; the node still has the other from before the Stop.
                std::thread::sleep(Duration::from_millis(500));
                assert_eq!(seen.lock().unwrap()[2..], ["stop"], "resumed too early");
            }
            open.send(()).unwrap();
            for start in [first, second] {
                let e = start.join().unwrap().unwrap_err();
                assert!(e.starts_with(said), "{e}");
            }
            if wire {
                until(|| seen.lock().unwrap().len() == 4);
                assert_eq!(seen.lock().unwrap()[2..], ["stop", "resume"]);
            } else {
                // Nothing told the node, so it ran both, and both are ended.
                let mut ended = seen.lock().unwrap()[2..].to_vec();
                let mut want: Vec<_> = starts
                    .iter()
                    .map(|s| s.replacen("start", "end", 1))
                    .collect();
                ended.sort();
                want.sort();
                assert_eq!(ended, want);
            }
        }
    }

    #[test]
    fn a_start_asked_for_after_resume_waits_out_one_from_before_the_stop() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path().to_path_buf();
        let (open, gate) = std::sync::mpsc::channel();
        let (seen, _) = node_without_count(&h, gate, "not_found");
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&h));
        wired(&contract::dir(&h), &stop);
        let start = |wait| {
            let (h, go_on) = (h.clone(), stop.unstopped_since());
            // one-shot: a test's start, joined below.
            std::thread::spawn(move || {
                let none = h.join("none");
                start_from(&h, &none, &none, wait, json!({}), &go_on)
            })
        };
        let old = start(Duration::from_secs(5));
        until(|| seen.lock().unwrap().len() == 1);
        stop.stop("test");
        until(|| seen.lock().unwrap().len() == 2);
        stop.resume(&[]).unwrap();
        // The old start is held for longer than the new one waits for a Resume to reach the node.
        let new = start(Duration::from_secs(2));
        std::thread::sleep(Duration::from_secs(3));
        assert!(!new.is_finished(), "{:?}", new.join());
        assert_eq!(seen.lock().unwrap()[1..], ["stop"]);
        drop(open);
        old.join().unwrap().unwrap_err();
        new.join().unwrap().unwrap();
    }

    #[test]
    fn a_node_with_a_start_under_way_isnt_replaced_by_another_start() {
        let mac = Mac::running("0.1.2", json!([]));
        // Too old to say it can't be replaced, and it lists no agent until its sign-in check ends.
        mac.set_replace(Value::Null);
        let dir = contract::dir(mac.home.path());
        let at = AtNode::new(&dir);
        mac.ensure().unwrap();
        assert_eq!(mac.did(), (String::new(), false));
        assert_eq!(mac.asked(), "", "starts were refused meanwhile");
        // A start on another node is no reason to wait.
        let elsewhere = AtNode::new(Path::new("/elsewhere"));
        drop(at);
        mac.ensure().unwrap();
        assert_eq!(mac.did(), (REPLACED.into(), true));
        drop(elsewhere);
    }

    #[test]
    fn a_crashed_node_with_a_start_to_go_again_is_left_to_launchd() {
        let mac = Mac::running(VERSION, json!([]));
        let dir = contract::dir(mac.home.path());
        std::fs::remove_file(dir.join(contract::CALL_SOCKET)).unwrap();
        let bin = contract::binary(mac.home.path());
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, "the crashed node").unwrap();
        let ensure = || {
            let wait = Duration::from_millis(300);
            ensure_from(mac.home.path(), &mac.bundled, &mac.launchctl, wait)
        };
        let at = AtNode::new(&dir);
        assert_eq!(ensure().unwrap_err(), DIDNT_START);
        assert_eq!(mac.did(), ("print\n".into(), false));
        // Back, it is used as it is.
        let _seen = node(&dir, |_, _| false, None);
        ensure().unwrap();
        assert!(!mac.did().1);
        drop(at);
    }

    #[test]
    fn a_start_the_node_ran_though_all_was_stopped_since_is_ended() {
        for (ended, said) in [
            ("cancelled", "Everything was stopped while this agent was starting, so it was ended."),
            ("not_found", "Everything was stopped while this agent was starting, and this Mac's Yoke node didn't confirm that it ended. If it shows in the project's agents, stop it there."),
        ] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path().to_path_buf();
            let (open, gate) = std::sync::mpsc::channel();
            let (seen, _) = node_without_count(&h, gate, ended);
            // Nothing carries this Stop to the node.
            let stop = std::sync::Arc::new(crate::stop::Stop::load(&h));
            let go_on = stop.unstopped_since();
            // one-shot: a test's start, joined below.
            let started = std::thread::spawn(move || start_on(&h, &go_on));
            until(|| seen.lock().unwrap().len() == 1);
            stop.stop("test");
            stop.resume(&[]).unwrap();
            open.send(()).unwrap();
            assert_eq!(started.join().unwrap().unwrap_err(), said);
            let seen = seen.lock().unwrap();
            let id = seen[0].strip_prefix("start ").unwrap();
            assert_eq!(seen[1..], [format!("end {id}")]);
        }
    }

    #[test]
    fn a_start_that_got_no_answer_goes_again_under_its_id() {
        let home = tempfile::tempdir().unwrap();
        let (open, gate) = std::sync::mpsc::channel();
        drop(open);
        let (seen, _) = node_starting(home.path(), gate, "not_found", |id, _, before| {
            (before > 0).then(|| Message::ok(id, json!({"result": id})))
        });
        let body = start_on(home.path(), &|| true).unwrap();
        let sent = format!("start {}", body["result"].as_str().unwrap());
        assert_eq!(*seen.lock().unwrap(), [sent.clone(), sent]);
    }

    #[test]
    fn a_start_the_node_may_have_run_is_ended_after_a_stop_and_only_then_is_the_node_resumed() {
        let lost: fn(&str, bool, usize) -> Option<Message> = |_, _, _| None;
        let cant_say: fn(&str, bool, usize) -> Option<Message> = |id, _, _| {
            let mut m = Message::error(id, "It ended.");
            if let Message::Response { body, .. } = &mut m {
                body.insert("state".into(), "unknown".into());
            }
            Some(m)
        };
        for answer in [lost, cant_say] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path().to_path_buf();
            let (open, gate) = std::sync::mpsc::channel();
            let (seen, _) = node_starting(&h, gate, "cancelled", answer);
            let stop = std::sync::Arc::new(crate::stop::Stop::load(&h));
            wired(&contract::dir(&h), &stop);
            let go_on = stop.unstopped_since();
            // one-shot: a test's start, joined below.
            let started = std::thread::spawn(move || start_on(&h, &go_on));
            until(|| seen.lock().unwrap().len() == 1);
            stop.stop("test");
            until(|| seen.lock().unwrap().len() == 2);
            stop.resume(&[]).unwrap();
            std::thread::sleep(Duration::from_millis(500));
            assert_eq!(seen.lock().unwrap()[1..], ["stop"], "resumed too soon");
            open.send(()).unwrap();
            // A start sent again would find it open.
            drop(open);
            assert_eq!(
                started.join().unwrap().unwrap_err(),
                "Everything was stopped while this agent was starting, so it was ended."
            );
            until(|| seen.lock().unwrap().len() == 4);
            let seen = seen.lock().unwrap();
            let id = seen[0].strip_prefix("start ").unwrap();
            assert_eq!(seen[1..], ["stop", &format!("end {id}"), "resume"]);
        }
    }

    #[test]
    fn a_start_with_no_answer_then_put_off_is_still_ended_after_a_stop() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path().to_path_buf();
        let (open, gate) = std::sync::mpsc::channel();
        let (seen, _) = node_starting(&h, gate, "cancelled", |id, _, before| {
            let mut m = Message::error(id, "It is being replaced.");
            if let Message::Response { body, .. } = &mut m {
                body.insert("retry".into(), true.into());
            }
            (before > 0).then_some(m)
        });
        let going = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let g = going.clone();
        // one-shot: a test's start, joined below.
        let started = std::thread::spawn(move || {
            start_on(&h, &|| g.load(std::sync::atomic::Ordering::SeqCst))
        });
        until(|| seen.lock().unwrap().len() == 1);
        open.send(()).unwrap();
        until(|| seen.lock().unwrap().len() == 2);
        // Stopped before the second is put off, so there is no third.
        going.store(false, std::sync::atomic::Ordering::SeqCst);
        open.send(()).unwrap();
        assert_eq!(
            started.join().unwrap().unwrap_err(),
            "Everything was stopped while this agent was starting, so it was ended."
        );
        let seen = seen.lock().unwrap();
        let id = seen[0].strip_prefix("start ").unwrap();
        assert_eq!(seen[1..], [seen[0].clone(), format!("end {id}")]);
    }

    #[test]
    fn a_start_asked_for_after_resume_waits_for_the_node_to_hear_of_it() {
        let home = tempfile::tempdir().unwrap();
        let (open, gate) = std::sync::mpsc::channel();
        let (seen, stopped) = node_without_count(home.path(), gate, "not_found");
        drop(open);
        stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        let (s, tries) = (stopped.clone(), seen.clone());
        // one-shot: resumes the stand-in once it has refused a start.
        std::thread::spawn(move || {
            until(|| tries.lock().unwrap().len() >= 3);
            s.store(false, std::sync::atomic::Ordering::SeqCst);
        });
        let none = home.path().join("none");
        let start = |wait| start_from(home.path(), &none, &none, wait, json!({}), &|| true);
        assert_eq!(
            start(Duration::ZERO).unwrap_err(),
            "This Mac's Yoke node is still stopped, so this agent wasn't started. Try again in a moment."
        );
        let body = start(Duration::from_secs(5)).unwrap();
        let last = seen.lock().unwrap().last().unwrap().clone();
        assert_eq!(last, format!("start {}", body["result"].as_str().unwrap()));
    }

    #[test]
    fn stops_status_names_the_node_until_it_takes_the_stop() {
        use std::sync::Arc;
        let d = tempfile::tempdir().unwrap();
        let (open, gate) = std::sync::mpsc::channel();
        let seen = node(
            d.path(),
            |method, before| method == "stop" && before == 0,
            Some(gate),
        );
        let home = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(home.path()));
        wired(d.path(), &stop);
        let shown: Arc<std::sync::Mutex<Vec<bool>>> = Default::default();
        let (w, s) = (shown.clone(), Arc::downgrade(&stop));
        stop.watch(move || {
            if let Some(s) = s.upgrade() {
                w.lock().unwrap().push(s.state().node_unconfirmed);
            }
        });
        stop.stop("key");
        until(|| !seen.lock().unwrap().is_empty());
        // The stand-in refuses the first stop; the second, sent again, waits at the gate, so the
        // bar is read after the refusal and before anything was taken.
        open.send(()).unwrap();
        until(|| seen.lock().unwrap().len() >= 2);
        assert!(
            stop.state().node_unconfirmed,
            "a refused stop keeps the bar naming the node"
        );
        open.send(()).unwrap();
        until(|| !stop.state().node_unconfirmed);
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "stop agents"]);
        assert!(stop.state().stopped);
        assert!(shown.lock().unwrap().contains(&true));
        assert_eq!(shown.lock().unwrap().last(), Some(&false));
    }

    /// A follower wired to `stop` as the app wires it, retrying within milliseconds.
    fn wired(dir: &Path, stop: &std::sync::Arc<crate::stop::Stop>) {
        let told = std::sync::Arc::downgrade(stop);
        let f = quick(dir, move |missed| {
            if let Some(stop) = told.upgrade() {
                stop.set_node_unconfirmed(missed);
            }
        });
        stop.subscribe(move |stopped| f.set(stopped));
    }

    /// A follower that retries a missed Stop after 40 ms rather than the app's 5 s, so a test
    /// of a retry doesn't wait out real seconds and lean on its deadline on a loaded Mac.
    fn quick(dir: &Path, missed: impl Fn(bool) + Send + 'static) -> Follower {
        quick_logging(dir, missed, |_| {})
    }

    /// The test's retry waits: the first and the longest.
    const QUICK: (Duration, Duration) = (Duration::from_millis(40), Duration::from_millis(160));

    /// [`quick`], writing its log lines with `log`.
    fn quick_logging(
        dir: &Path,
        missed: impl Fn(bool) + Send + 'static,
        log: impl Fn(&str) + Send + 'static,
    ) -> Follower {
        Follower::retrying(dir.to_path_buf(), || true, missed, log, QUICK, UPDATE_EVERY)
    }

    #[test]
    fn stops_status_names_the_node_while_it_is_still_ending_its_agents() {
        let d = tempfile::tempdir().unwrap();
        let (open, gate) = std::sync::mpsc::channel();
        let seen = node(d.path(), |_, _| false, Some(gate));
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        wired(d.path(), &stop);
        stop.stop("key");
        until(|| !seen.lock().unwrap().is_empty());
        // The node has the Stop but hasn't answered: its agents may still run.
        assert!(stop.state().node_unconfirmed);
        open.send(()).unwrap();
        until(|| !stop.state().node_unconfirmed);
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
    }

    #[test]
    fn a_failed_resume_names_no_node() {
        let d = tempfile::tempdir().unwrap();
        let seen = node(d.path(), |method, _| method == "resume", None);
        let told: Seen = Default::default();
        let t = told.clone();
        let f = Follower::new(
            d.path().to_path_buf(),
            || true,
            move |missed| t.lock().unwrap().push(missed.to_string()),
        );
        f.set(true);
        until(|| told.lock().unwrap().len() >= 2);
        f.set(false);
        until(|| told.lock().unwrap().len() >= 3);
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "resume"]);
        assert_eq!(*told.lock().unwrap(), ["true", "false", "false"]);
    }

    #[test]
    fn a_stop_names_a_node_that_crashed_logs_once_and_reaches_it_when_it_is_back() {
        let d = tempfile::tempdir().unwrap();
        // A node that crashed: its socket is left, and nothing listens on it.
        a_dead_socket(d.path());
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        let logged: Seen = Default::default();
        let (l, told) = (logged.clone(), std::sync::Arc::downgrade(&stop));
        let f = quick_logging(
            d.path(),
            move |missed| {
                if let Some(stop) = told.upgrade() {
                    stop.set_node_unconfirmed(missed);
                }
            },
            move |line| l.lock().unwrap().push(line.to_string()),
        );
        stop.subscribe(move |stopped| f.set(stopped));
        stop.stop("key");
        until(|| !logged.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        // While the node is down, the bar names it: its agents may have outlived it.
        assert!(stop.state().node_unconfirmed);
        let seen = node(d.path(), |_, _| false, None);
        until(|| !stop.state().node_unconfirmed);
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
        assert_eq!(
            *logged.lock().unwrap(),
            [
                "this Mac's node isn't running; stop goes to it within 0 s of its coming back",
                "this Mac's node is back and took stop"
            ],
            "one line while it retries, one when it is taken"
        );
        // The app's own wait, which this test shortens, is the one the line names there.
        assert_eq!(
            stop_retry_line((RETRY, RETRY_CAP)),
            "this Mac's node isn't running; stop goes to it within 5 s of its coming back"
        );
    }

    #[test]
    fn a_resume_reaches_a_node_that_crashed_when_it_is_back() {
        let d = tempfile::tempdir().unwrap();
        // A node that crashed: its socket is left, and nothing listens on it. It keeps a Stop it
        // took in its folder, so it comes back stopped.
        a_dead_socket(d.path());
        let f = quick_logging(d.path(), |_| {}, |_| {});
        f.set(false);
        std::thread::sleep(Duration::from_millis(200));
        let seen = node(d.path(), |_, _| false, None);
        until(|| !seen.lock().unwrap().is_empty());
        assert_eq!(*seen.lock().unwrap(), ["resume"]);
    }

    #[test]
    fn a_stop_names_no_node_where_none_ever_ran() {
        let d = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        let (told, logged): (Seen, Seen) = Default::default();
        let (t, l, s) = (
            told.clone(),
            logged.clone(),
            std::sync::Arc::downgrade(&stop),
        );
        let f = quick_logging(
            d.path(),
            move |missed| {
                t.lock().unwrap().push(missed.to_string());
                if let Some(stop) = s.upgrade() {
                    stop.set_node_unconfirmed(missed);
                }
            },
            move |line| l.lock().unwrap().push(line.to_string()),
        );
        stop.subscribe(move |stopped| f.set(stopped));
        stop.stop("key");
        // The first try, then one after each wait, for as long as the app is stopped: none names
        // the node, even for a moment.
        until(|| told.lock().unwrap().len() >= 2);
        let told = told.lock().unwrap().clone();
        assert!(told.len() >= 2, "{told:?}");
        assert!(told.iter().all(|missed| missed == "false"), "{told:?}");
        assert!(!stop.state().node_unconfirmed);
        assert!(logged.lock().unwrap().is_empty());
    }

    #[test]
    fn a_node_too_old_to_save_work_says_nothing_of_it_and_any_other_refusal_is_an_error() {
        for (why, says) in [
            ("This Mac's Yoke node doesn't take \"work.backup\".", Ok(())),
            // It refuses what it doesn't know as it does the rest, while everything is stopped.
            (crate::yoked::server::STOPPED, Ok(())),
            ("busy", Err(())),
        ] {
            let d = tempfile::tempdir().unwrap();
            let dir = contract::dir(d.path());
            std::fs::create_dir_all(&dir).unwrap();
            let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
            // one-shot: a test's stand-in node, which ends with the test process.
            std::thread::spawn(move || {
                for c in l.incoming().flatten() {
                    let mut out = c.try_clone().unwrap();
                    for line in BufReader::new(c).lines().map_while(Result::ok) {
                        let Ok(Message::Request { id, method, .. }) = Message::parse(&line) else {
                            continue;
                        };
                        let m = if method == "connect" {
                            Message::ok(&id, json!({"version": 1}))
                        } else {
                            Message::error(&id, why)
                        };
                        writeln!(out, "{}", m.to_line()).unwrap();
                    }
                }
            });
            let got = backup(d.path(), "p");
            assert_eq!(got.as_ref().map(|_| ()).map_err(|_| ()), says, "{got:?}");
            if let Ok(v) = got {
                assert_eq!(v, Value::Null);
            }
        }
    }

    #[test]
    fn the_audit_log_names_the_owner_the_remote_and_the_answer() {
        let remote = "https://example.com/x.git";
        let said = |allow| {
            let f = backup_answer("Ada", remote, allow);
            assert_eq!((&*f.actor.name, &*f.actor.kind), ("Ada", "person"));
            assert!(f.at > 1_700_000_000_000, "not in milliseconds: {}", f.at);
            (f.kind, f.action)
        };
        let yes = "Let agents' commits be saved to https://example.com/x.git, where anyone may be able to read them";
        assert_eq!(said(true), ("share".into(), yes.into()));
        let no = "Chose not to save agents' commits to https://example.com/x.git";
        assert_eq!(said(false), ("stop".into(), no.into()));
    }

    #[test]
    fn a_retry_waits_twice_as_long_as_the_last_up_to_a_minute() {
        let waits: Vec<u64> = (1..=8)
            .map(|n| retry_after(n, (RETRY, RETRY_CAP)).as_secs())
            .collect();
        assert_eq!(waits, [5, 10, 20, 40, 60, 60, 60, 60]);
        assert_eq!(retry_after(u32::MAX, (RETRY, RETRY_CAP)), RETRY_CAP);
    }

    /// A stand-in node that refuses every stop and takes everything else, recording each request's
    /// method and when it came.
    fn refusing_stops(dir: &Path) -> std::sync::Arc<std::sync::Mutex<Vec<(String, Instant)>>> {
        let at: std::sync::Arc<std::sync::Mutex<Vec<(String, Instant)>>> = Default::default();
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        let a = at.clone();
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let mut out = c.try_clone().unwrap();
                for line in BufReader::new(c).lines().map_while(Result::ok) {
                    let Ok(Message::Request { id, method, .. }) = Message::parse(&line) else {
                        continue;
                    };
                    let m = if method == "connect" {
                        Message::ok(&id, json!({"version": 1}))
                    } else {
                        a.lock().unwrap().push((method.clone(), Instant::now()));
                        if method == "stop" {
                            Message::error(&id, "busy")
                        } else {
                            Message::ok(&id, json!({}))
                        }
                    };
                    writeln!(out, "{}", m.to_line()).unwrap();
                }
            }
        });
        at
    }

    fn sent(
        at: &std::sync::Arc<std::sync::Mutex<Vec<(String, Instant)>>>,
        method: &str,
    ) -> Vec<Instant> {
        let at = at.lock().unwrap();
        at.iter()
            .filter(|(m, _)| m == method)
            .map(|(_, t)| *t)
            .collect()
    }

    fn wait_for(done: impl Fn() -> bool, within: Duration) {
        let end = Instant::now() + within;
        while !done() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn a_stop_the_node_keeps_refusing_goes_again_less_and_less_often() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let retry = (Duration::from_millis(40), Duration::from_millis(160));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            || true,
            |_| {},
            |_| {},
            retry,
            UPDATE_EVERY,
        );
        f.set(true);
        wait_for(|| sent(&at, "stop").len() >= 6, Duration::from_secs(10));
        let tries = sent(&at, "stop");
        assert!(tries.len() >= 6, "{} tries", tries.len());
        // Each wait is at least the backoff's: 40, 80, 160 ms, then the 160 ms cap.
        let least = [40, 80, 160, 160, 160].map(Duration::from_millis);
        for (n, pair) in tries.windows(2).take(5).enumerate() {
            let waited = pair[1] - pair[0];
            assert!(
                waited >= least[n],
                "try {}: waited {waited:?}, under {:?}",
                n + 2,
                least[n]
            );
        }
        // And no wait is far past the cap.
        let longest = tries.windows(2).map(|p| p[1] - p[0]).max().unwrap();
        assert!(longest < Duration::from_secs(3), "waited {longest:?}");
    }

    #[test]
    fn a_stop_waiting_to_go_again_leaves_nothing_queued() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let retry = (Duration::from_secs(30), Duration::from_secs(60));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            || true,
            |_| {},
            |_| {},
            retry,
            UPDATE_EVERY,
        );
        f.set(true);
        wait_for(|| !sent(&at, "stop").is_empty(), Duration::from_secs(10));
        // The follower is between tries: whatever runs while nothing is queued (a node update)
        // isn't held back by a Stop the node hasn't taken.
        let queued = || *f.want.0.lock().unwrap();
        wait_for(|| queued().is_none(), Duration::from_secs(2));
        assert_eq!(queued(), None, "the Stop still sits in the queue");
        assert_eq!(sent(&at, "stop").len(), 1);
    }

    #[test]
    fn a_stop_reaches_a_node_that_is_back_without_waiting_out_its_backoff() {
        let d = tempfile::tempdir().unwrap();
        // A node that crashed: its socket is left, and nothing listens on it.
        a_dead_socket(d.path());
        let tries: std::sync::Arc<std::sync::atomic::AtomicUsize> = Default::default();
        let t = tries.clone();
        let retry = (Duration::from_millis(20), Duration::from_secs(60));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            || true,
            move |_| {
                t.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            },
            |_| {},
            retry,
            UPDATE_EVERY,
        );
        f.set(true);
        // The flag before the first try, then one per try: after 8 tries the next waits 2.56 s.
        let count = || tries.load(std::sync::atomic::Ordering::SeqCst);
        wait_for(|| count() >= 9, Duration::from_secs(20));
        let back = Instant::now();
        let seen = node(d.path(), |_, _| false, None);
        wait_for(|| !seen.lock().unwrap().is_empty(), Duration::from_secs(10));
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
        assert!(
            back.elapsed() < Duration::from_millis(1500),
            "the node got the Stop {:?} after it was back",
            back.elapsed()
        );
    }

    #[test]
    fn a_refusal_the_node_repeats_is_logged_once() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let logged: Seen = Default::default();
        let l = logged.clone();
        let retry = (Duration::from_millis(10), Duration::from_millis(20));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            || true,
            |_| {},
            move |line| l.lock().unwrap().push(line.to_string()),
            retry,
            UPDATE_EVERY,
        );
        f.set(true);
        wait_for(|| sent(&at, "stop").len() >= 4, Duration::from_secs(10));
        assert!(sent(&at, "stop").len() >= 4);
        assert_eq!(
            *logged.lock().unwrap(),
            ["this Mac's node didn't take stop: This Mac's Yoke node refused: busy"]
        );
    }

    #[test]
    fn a_new_state_goes_at_once_and_starts_its_own_backoff() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let retry = (Duration::from_millis(100), Duration::from_secs(60));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            || true,
            |_| {},
            |_| {},
            retry,
            UPDATE_EVERY,
        );
        f.set(true);
        // Tries after 100, 200, 400 and 800 ms: the next would wait 1.6 s.
        wait_for(|| sent(&at, "stop").len() >= 5, Duration::from_secs(10));
        assert_eq!(sent(&at, "stop").len(), 5);
        let asked = Instant::now();
        f.set(false);
        wait_for(|| !sent(&at, "resume").is_empty(), Duration::from_secs(10));
        let resumed = sent(&at, "resume")[0];
        assert!(
            resumed - asked < Duration::from_secs(1),
            "the Resume waited out the Stop's backoff: {:?}",
            resumed - asked
        );
        // A Stop after it starts again from the first wait, not from the last one's 1.6 s.
        f.set(true);
        wait_for(|| sent(&at, "stop").len() >= 7, Duration::from_secs(10));
        let stops = sent(&at, "stop");
        assert!(
            stops[6] - stops[5] < Duration::from_secs(1),
            "the new Stop's first retry waited {:?}",
            stops[6] - stops[5]
        );
    }

    #[test]
    fn the_app_lists_every_agent_that_may_run_and_the_latest_that_ended() {
        let agent = |id: &str, project: &str, life: &str, at: u64| json!({"id": id, "project": project, "life": life, "at": at});
        let mut all = vec![
            agent("old-run", "p1", "running", 1),
            agent("other", "p2", "running", 50),
            agent("unsure", "p1", "unconfirmed", 2),
        ];
        all.extend((0..7).map(|i| agent(&format!("e{i}"), "p1", "exited", 10 + i)));
        let ids: Vec<String> = shown(&Value::Array(all), &["p1".into()])
            .iter()
            .map(|a| a["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, ["unsure", "old-run", "e6", "e5", "e4", "e3", "e2"]);
    }

    /// Leave in `dir` the socket of a node that crashed: nothing listens on it.
    fn a_dead_socket(dir: &Path) {
        let socket = dir.join(contract::CALL_SOCKET);
        drop(UnixListener::bind(&socket).unwrap());
        // A process another test is starting can hold the listener open for a moment more.
        let until = std::time::Instant::now() + Duration::from_secs(30);
        while std::os::unix::net::UnixStream::connect(&socket).is_ok() {
            assert!(
                std::time::Instant::now() < until,
                "the socket still answers"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// What a node installed in `h` leaves when it dies: its launchd agent, and its socket with
    /// nothing listening on it.
    fn a_node_died(h: &Path) {
        let dir = contract::dir(h);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(plist_of(h).parent().unwrap()).unwrap();
        std::fs::write(plist_of(h), "plist").unwrap();
        a_dead_socket(&dir);
    }

    #[test]
    fn a_node_that_died_is_a_failed_read_of_what_it_saved_until_it_is_uninstalled() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        assert_eq!(backup(h, "p1"), Ok(Value::Null), "no node ever ran");
        a_node_died(h);
        assert_eq!(backup(h, "p1"), Err(NOT_RUNNING.to_string()));
        std::fs::remove_file(plist_of(h)).unwrap();
        assert_eq!(backup(h, "p1"), Ok(Value::Null), "uninstalled");
    }

    #[test]
    fn a_node_that_died_is_a_failed_read_of_its_agents_until_it_is_uninstalled() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let reads = || [live_agents(h), list_agents(h, "p1")];
        assert_eq!(reads(), [Ok(vec![]), Ok(vec![])], "no node ever ran");
        a_node_died(h);
        let failed = || Err(NOT_RUNNING.to_string());
        assert_eq!(reads(), [failed(), failed()]);
        let socket = contract::dir(h).join(contract::CALL_SOCKET);
        std::fs::remove_file(&socket).unwrap();
        assert_eq!(reads(), [Ok(vec![]), Ok(vec![])], "installed, never ran");
        a_node_died(h);
        std::fs::remove_file(plist_of(h)).unwrap();
        assert_eq!(reads(), [Ok(vec![]), Ok(vec![])], "uninstalled");
    }

    #[test]
    fn request_ids_are_valid_and_never_repeat() {
        let (a, b) = (new_id("start"), new_id("start"));
        assert_ne!(a, b);
        assert!(contract::valid_id(&a), "{a}");
    }

    #[test]
    fn a_read_of_the_live_agents_gives_up_on_a_node_that_never_answers() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(live_agents(home.path()), Ok(Vec::new()), "no node runs");
        let dir = contract::dir(home.path());
        std::fs::create_dir_all(&dir).unwrap();
        // Takes connections, since it listens, and answers none.
        let _node =
            std::os::unix::net::UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        let from = Instant::now();
        assert_eq!(
            live_within(home.path(), Duration::from_millis(200)),
            Err("This Mac's Yoke node didn't answer in time.".into())
        );
        assert!(from.elapsed() < Duration::from_secs(30), "waited in full");
    }
}
