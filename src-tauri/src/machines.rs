//! Pairing another Mac with Yoke's node (`yoked`) over the SSH connection Yoke already has.
//!
//! Over SSH, pairing makes this Mac's node key if it has none, copies `yoked` and checks its
//! hash, writes its `machine.json`, loads its launchd agent, and sends `connect` through
//! `yoked call` until the node answers. Where the node lives, its agent, its settings and its
//! messages are `yoked::contract`'s. Which Mac answers is what SSH says: the bridge runs ssh
//! with `StrictHostKeyChecking=yes`, so a Mac whose host key changed isn't reached at all. Nodes
//! show no key of their own yet (that comes with their own key exchange), so the pin below waits:
//! a node's key is pinned with the Mac's row the first time a node shows one, and from then on
//! another key is refused. Each step on the other Mac is saved
//! with the row before it runs, so a pairing that fails, or hasn't finished in ten minutes, is
//! undone in reverse even after Yoke restarts. Unpair forgets the pinned key here and, when SSH
//! answers, removes the agent and its folder there.
//!
//! State is `machines.json` in the app folder; every pair, update and unpair is a line in
//! `machines.jsonl` with its undo. What talks to the other Mac, what this app gives the node, and
//! the Keychain go through the `Remote`, `Yoked` and `Keys` traits.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::yoked::contract;

pub const STATE_FILE: &str = "machines.json";
pub const LOG_FILE: &str = "machines.jsonl";

/// A pairing with no `welcome` by then is undone.
pub const DEADLINE: Duration = Duration::from_secs(10 * 60);
pub const POLL_EVERY: Duration = Duration::from_secs(2);
/// A `welcome` from an older node starts an update at most this often.
pub const UPDATE_EVERY: u64 = 60 * 60;

/// A step of pairing, in the order it runs. The row names the one that failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    Key,
    Copy,
    Settings,
    Agent,
    Welcome,
}

impl Step {
    /// What the step does, as the row says it failed: "Couldn't {label}".
    pub fn label(self) -> &'static str {
        match self {
            Step::Key => "read this Mac's node key",
            Step::Copy => "copy Yoke's node to the Mac",
            Step::Settings => "write the node's settings",
            Step::Agent => "start Yoke's node",
            Step::Welcome => "hear from Yoke's node",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum State {
    Unpaired,
    /// Under way; `reason` is what holds it up (as `yoked` wrote it), if anything.
    Pairing {
        step: Step,
        reason: Option<String>,
    },
    Paired {
        version: String,
    },
    /// `yoked` speaks no protocol version this app does: the app keeps to SSH for this Mac until
    /// Update.
    NeedsUpdate {
        version: String,
    },
    /// The node answered with a key other than the one pinned at pairing: the app refuses it
    /// until the person unpairs and pairs again.
    KeyChanged,
    Failed {
        step: Step,
        reason: String,
    },
    /// Unpaired here, but its node is still to remove from the Mac. Unpair tries again.
    Leftover {
        reason: String,
    },
}

/// One Mac's row in `machines.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Machine {
    pub host: String,
    #[serde(flatten)]
    pub state: State,
    /// The other node's public key, pinned the first time it answered.
    #[serde(default)]
    pub key: Option<String>,
    /// The steps done and not yet undone, in order: what a failed pairing undoes in reverse.
    #[serde(default)]
    pub done: Vec<Step>,
    /// When the pairing started, in seconds since the epoch.
    #[serde(default)]
    pub started: u64,
    /// Why the last update didn't go, while the Mac keeps its older node.
    #[serde(default)]
    pub problem: Option<String>,
    /// When an update was last tried, in seconds since the epoch.
    #[serde(default)]
    pub tried: u64,
}

impl Machine {
    fn unpaired(host: &str) -> Machine {
        Machine {
            host: host.into(),
            state: State::Unpaired,
            key: None,
            done: Vec::new(),
            started: 0,
            problem: None,
            tried: 0,
        }
    }
}

/// What the node's answer to `connect` says that pairing acts on.
#[derive(Clone, Debug, PartialEq)]
pub struct Welcome {
    /// The node's build.
    pub version: String,
    /// Whether the node speaks a protocol version this app does.
    pub compatible: bool,
    /// The node's public key, once a node shows one; pinned the first time it does.
    pub key: Option<String>,
}

/// Whether `key` is an Ed25519 public key in unpadded base64url.
fn valid_key(key: &str) -> bool {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(key)
        .is_ok_and(|raw| raw.len() == 32)
}

/// Whether `w` can come from the node pinned as `pinned`. Only a key shown and different from
/// the pin says it can't: until a key is pinned there is nothing to compare, and an answer
/// through `yoked call` shows none, since SSH has already checked which Mac it reached.
fn same_node(pinned: Option<&str>, w: &Welcome) -> bool {
    match (pinned, w.key.as_deref()) {
        (Some(p), Some(k)) => p == k,
        _ => true,
    }
}

/// The other Mac, over SSH.
pub trait Remote: Send + Sync {
    /// Copy `binary` to the Mac and check its SHA-256 there; leave nothing if it doesn't match.
    fn install(&self, host: &str, binary: &[u8], sha256: &str) -> Result<(), String>;
    fn remove_binary(&self, host: &str) -> Result<(), String>;
    fn write_settings(&self, host: &str, json: &str) -> Result<(), String>;
    fn remove_settings(&self, host: &str) -> Result<(), String>;
    /// Write and load the agent. `plist` names the other Mac's home `@HOME@`: put its home there.
    fn load_agent(&self, host: &str, plist: &str) -> Result<(), String>;
    fn unload_agent(&self, host: &str) -> Result<(), String>;
    /// Restart the loaded agent, after a new binary.
    fn restart_agent(&self, host: &str) -> Result<(), String>;
    /// Unload the agent and remove its folder, keeping `log/` aside for a day.
    fn remove_all(&self, host: &str) -> Result<(), String>;
    /// Run `yoked call` there with `input` on its stdin.
    fn call(&self, host: &str, input: &str) -> Result<Call, String>;
}

/// How `yoked call` answered.
#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    /// Its stdout.
    Answered(String),
    /// No node runs there.
    NotRunning,
    /// The node's binary is there but can't run.
    CantRun,
}

/// What this app gives a node: its binary and build, and the settings it runs with on `host`.
pub trait Yoked: Send + Sync {
    /// The `yoked` bundled in this app.
    fn binary(&self) -> Result<Vec<u8>, String>;
    fn version(&self) -> String;
    /// `machine.json` for the node on `host`: who paired it, and the projects it serves.
    fn machine(&self, host: &str) -> Result<contract::Machine, String>;
}

/// `machine.json` for the node on `host`.
fn settings(ends: &Ends, host: &str) -> Result<String, String> {
    serde_json::to_string(&ends.yoked.machine(host)?).map_err(|e| e.to_string())
}

/// The id of pairing's `connect` request; each `yoked call` is a connection of its own.
const CONNECT_ID: &str = "pair-connect";

/// The line pairing sends `yoked call`: `connect`, with the versions this app speaks.
fn connect_line(app: &str) -> String {
    let c = contract::Connect {
        versions: [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX],
        client: app.into(),
    };
    let params = serde_json::to_value(c).expect("serializable");
    format!(
        "{}\n",
        contract::Message::request(CONNECT_ID, "connect", params).to_line()
    )
}

/// The node's answer to `connect` in what `yoked call` printed.
fn read_connected(out: &str) -> Result<Welcome, String> {
    let ours = [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX];
    for line in out.lines() {
        let Ok(contract::Message::Response { id, ok, body }) = contract::Message::parse(line)
        else {
            continue;
        };
        if id != CONNECT_ID {
            continue;
        }
        let body = serde_json::Value::Object(body);
        if ok {
            let c: contract::Connected = serde_json::from_value(body).map_err(|e| e.to_string())?;
            return Ok(Welcome {
                compatible: contract::negotiate(ours, c.versions).is_some(),
                version: c.node,
                key: None,
            });
        }
        // No version in common: the node says which it speaks, `[oldest, newest]`.
        if serde_json::from_value::<[u64; 2]>(body["versions"].clone()).is_ok() {
            return Ok(Welcome {
                version: "unknown".into(),
                compatible: false,
                key: None,
            });
        }
        return Err("the node refused connect".into());
    }
    Err("no answer to connect".into())
}

/// Ask the Mac's node with `connect` through `yoked call`. `Ok(None)` while no node answers
/// yet (not running, or not reachable this time); `Err` for what waiting won't change: it
/// answers in a form this app can't read, or can't run.
fn ask(ends: &Ends, host: &str) -> Result<Option<Welcome>, String> {
    match ends.remote.call(host, &connect_line(&ends.yoked.version())) {
        // `yoked call` exits 0 only once it answered every request, so one it can't read is final.
        Ok(Call::Answered(out)) => read_connected(&out).map(Some).map_err(|_| {
            "Yoke's node there answered in a form this version of Yoke can't read".to_string()
        }),
        Ok(Call::CantRun) => Err("Yoke's node is on the Mac but can't run there".into()),
        Ok(Call::NotRunning) | Err(_) => Ok(None),
    }
}

/// This Mac's own node key.
pub trait Keys: Send + Sync {
    /// Its public half, made the first time it is asked for.
    fn own(&self) -> Result<String, String>;
}

/// This Mac's node key in the login Keychain: an Ed25519 key, kept as its PKCS#8 document.
pub struct Keychain;

const KEY_SERVICE: &str = "is.yoke.node";
const KEY_ACCOUNT: &str = "node";

impl Keys for Keychain {
    fn own(&self) -> Result<String, String> {
        // Two pairings at once must not each make a key, the later one replacing the first.
        static MAKING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _held = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        let refused = |code| format!("the Keychain refused this Mac's node key ({code})");
        let doc = match crate::keychain::get(KEY_SERVICE, KEY_ACCOUNT).map_err(refused)? {
            Some(doc) => doc,
            None => {
                let doc = new_key()?;
                crate::keychain::set(KEY_SERVICE, KEY_ACCOUNT, &doc).map_err(refused)?;
                doc
            }
        };
        public_of(&doc)
    }
}

/// A new Ed25519 key as a PKCS#8 document.
fn new_key() -> Result<Vec<u8>, String> {
    let rng = ring::rand::SystemRandom::new();
    ring::signature::Ed25519KeyPair::generate_pkcs8(&rng)
        .map(|doc| doc.as_ref().to_vec())
        .map_err(|_| "couldn't make a node key".to_string())
}

/// The public half of a PKCS#8 Ed25519 key, in unpadded base64url.
fn public_of(doc: &[u8]) -> Result<String, String> {
    use base64::Engine;
    use ring::signature::KeyPair;
    let pair = ring::signature::Ed25519KeyPair::from_pkcs8(doc)
        .map_err(|_| "this Mac's node key isn't a valid Ed25519 key".to_string())?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()))
}

/// Everything pairing talks to, and how long it waits.
pub struct Ends {
    pub remote: Box<dyn Remote>,
    pub yoked: Box<dyn Yoked>,
    pub keys: Box<dyn Keys>,
    pub deadline: Duration,
    pub poll_every: Duration,
}

/// The rows and the log, in the app folder.
pub struct Machines<'a> {
    dir: &'a Path,
}

impl<'a> Machines<'a> {
    pub fn new(dir: &'a Path) -> Self {
        Machines { dir }
    }

    pub fn all(&self) -> BTreeMap<String, Machine> {
        crate::store::read_json(&self.dir.join(STATE_FILE))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    pub fn get(&self, host: &str) -> Machine {
        self.all()
            .remove(host)
            .unwrap_or_else(|| Machine::unpaired(host))
    }

    fn put(&self, m: &Machine) -> Result<(), String> {
        // Pairings of two Macs at once each rewrite the whole file.
        static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.all();
        if m.state == State::Unpaired && m.done.is_empty() {
            all.remove(&m.host);
        } else {
            all.insert(m.host.clone(), m.clone());
        }
        crate::store::write_json(&self.dir.join(STATE_FILE), &all)
            .map_err(|e| format!("Couldn't save {STATE_FILE}: {e}"))
    }

    /// A line in `machines.jsonl`: what was done to which Mac, how it ended, and its undo.
    fn log(&self, action: &str, m: &Machine, outcome: &str, undo: Option<&str>) {
        let line = serde_json::json!({
            "at": now_secs(),
            "action": action,
            "host": m.host,
            "key": m.key,
            "outcome": outcome,
            "undo": undo,
        });
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join(LOG_FILE))
            .and_then(|mut f| writeln!(f, "{line}"));
    }
}

/// The Macs being paired or updated by a thread of this app now.
static BUSY: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

/// Held while a thread pairs or updates `host`; `None` when one already does.
pub struct Busy(String);

impl Busy {
    pub fn take(host: &str) -> Option<Busy> {
        let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        busy.insert(host.to_string())
            .then(|| Busy(host.to_string()))
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

/// The ends pairing uses in the app: SSH through the bridge and this Mac's Keychain. The bundled
/// `yoked` and its formats aren't in this build yet, so until they are, pairing says so and
/// starts nothing.
pub fn app_ends(bridge: std::sync::Arc<crate::bridge::KitchenBridge>) -> Result<Ends, String> {
    drop(bridge);
    Err("Keeping agents connected isn't in this version of Yoke yet.".into())
}

/// `Remote` through the bridge's SSH connection to each Mac.
pub fn over_ssh(bridge: std::sync::Arc<crate::bridge::KitchenBridge>) -> ssh::Ssh {
    ssh::Ssh::new(
        Box::new(move |host, script, timeout| {
            let out = bridge
                .ssh(host, script, timeout)
                .map_err(|e| e.to_string())?;
            Ok((out.code.unwrap_or(-1), out.stdout, out.stderr))
        }),
        ssh::Layout::node(),
    )
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Whether dotted version `a` is older than `b`; parts that aren't numbers count as 0.
pub fn older(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.trim_start_matches('v')
            .split(['.', '-', '+'])
            .take(3)
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    };
    parts(a) < parts(b)
}

/// Run one step: record it as under way, do it, and add it to `done`. A step on the other Mac
/// can stop partway (a dropped connection leaves half a file), so it is in `done` before it
/// runs and undone even when it fails; its undo is harmless when there is nothing to undo.
fn step(
    rows: &Machines,
    m: &mut Machine,
    s: Step,
    f: impl FnOnce(&mut Machine) -> Result<(), String>,
) -> Result<(), (Step, String)> {
    let on_mac = matches!(s, Step::Copy | Step::Settings | Step::Agent);
    m.state = State::Pairing {
        step: s,
        reason: None,
    };
    if on_mac {
        m.done.push(s);
    }
    rows.put(m).map_err(|e| (s, e))?;
    f(m).map_err(|e| (s, e))?;
    if !on_mac {
        m.done.push(s);
    }
    rows.put(m).map_err(|e| (s, e))
}

/// Undo `m`'s done steps in reverse, keeping any that couldn't be undone for a later try.
/// Returns what didn't undo. This Mac's own node key stays: it is this Mac's, not the pairing's.
fn undo(ends: &Ends, m: &mut Machine) -> Vec<String> {
    let mut left = Vec::new();
    let mut failed = Vec::new();
    while let Some(s) = m.done.pop() {
        let host = m.host.as_str();
        let r = match s {
            Step::Key | Step::Welcome => Ok(()),
            Step::Copy => ends.remote.remove_binary(host),
            Step::Settings => ends.remote.remove_settings(host),
            Step::Agent => ends.remote.unload_agent(host),
        };
        if let Err(e) = r {
            failed.push(format!("{}: {e}", s.label()));
            left.push(s);
        }
    }
    left.reverse();
    m.done = left;
    failed
}

/// Pair `host`. Blocks until it is paired or undone; `stopped` ends the wait as a failure.
pub fn pair(ends: &Ends, dir: &Path, host: &str, stopped: &dyn Fn() -> bool) -> Machine {
    let rows = Machines::new(dir);
    let mut m = rows.get(host);
    if !matches!(m.state, State::Unpaired | State::Failed { .. }) {
        return m;
    }
    // What an earlier failed pairing couldn't undo goes first.
    if !m.done.is_empty() && !undo(ends, &mut m).is_empty() {
        let _ = rows.put(&m);
        return m;
    }
    m = Machine::unpaired(host);
    m.started = now_secs();
    let started = Instant::now();
    match pair_steps(ends, &rows, &mut m, started, stopped) {
        Ok(w) => {
            m.state = State::Paired { version: w.version };
            m.key = w.key;
            let _ = rows.put(&m);
            rows.log("pair", &m, "paired", Some("unpair"));
        }
        Err((s, reason)) => fail(ends, &rows, &mut m, s, reason),
    }
    m
}

fn fail(ends: &Ends, rows: &Machines, m: &mut Machine, s: Step, reason: String) {
    let stuck = undo(ends, m);
    let reason = if stuck.is_empty() {
        reason
    } else {
        format!("{reason}. Not undone yet: {}", stuck.join("; "))
    };
    m.state = State::Failed { step: s, reason };
    m.key = None;
    let _ = rows.put(m);
    rows.log("pair", m, &format!("failed: {}", s.label()), None);
}

fn pair_steps(
    ends: &Ends,
    rows: &Machines,
    m: &mut Machine,
    started: Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<Welcome, (Step, String)> {
    let host = m.host.clone();
    let binary = ends.yoked.binary().map_err(|e| (Step::Copy, e))?;
    // This Mac's node key is made now, while a person is pairing, so it is there before
    // anything needs it; nodes meet it once they exchange keys.
    step(rows, m, Step::Key, |_| ends.keys.own().map(drop))?;
    step(rows, m, Step::Copy, |_| {
        ends.remote.install(&host, &binary, &sha256_hex(&binary))
    })?;
    step(rows, m, Step::Settings, |_| {
        ends.remote.write_settings(&host, &settings(ends, &host)?)
    })?;
    step(rows, m, Step::Agent, |_| {
        ends.remote
            .load_agent(&host, &contract::launchd_plist(Path::new("@HOME@")))
    })?;
    m.state = State::Pairing {
        step: Step::Welcome,
        reason: None,
    };
    rows.put(m).map_err(|e| (Step::Welcome, e))?;
    let w = wait_welcome(ends, &host, started, stopped)?;
    if w.key.as_deref().is_some_and(|k| !valid_key(k)) {
        return Err((
            Step::Welcome,
            "The node answered without a valid key".into(),
        ));
    }
    if current(ends, &w) {
        return Ok(w);
    }
    // An older `yoked` already on the Mac answered first: install again and wait for the new one,
    // which must show the same key.
    ends.remote
        .install(&host, &binary, &sha256_hex(&binary))
        .and_then(|()| ends.remote.restart_agent(&host))
        .map_err(|e| (Step::Copy, e))?;
    loop {
        let next = wait_welcome(ends, &host, started, stopped)?;
        if !same_node(w.key.as_deref(), &next) {
            return Err((Step::Welcome, "The node answered with another key".into()));
        }
        if current(ends, &next) {
            return Ok(next);
        }
        if started.elapsed() >= ends.deadline {
            return Err((Step::Welcome, "The Mac still runs an older node".into()));
        }
        std::thread::sleep(ends.poll_every);
    }
}

/// Whether `w` is from a node as new as this app's, in a protocol this app speaks.
fn current(ends: &Ends, w: &Welcome) -> bool {
    w.compatible && !older(&w.version, &ends.yoked.version())
}

fn wait_welcome(
    ends: &Ends,
    host: &str,
    started: Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<Welcome, (Step, String)> {
    loop {
        if stopped() {
            return Err((Step::Welcome, "Everything was stopped".into()));
        }
        match ask(ends, host) {
            Ok(Some(w)) => return Ok(w),
            Err(why) => return Err((Step::Welcome, why)),
            Ok(None) => {}
        }
        if started.elapsed() >= ends.deadline {
            return Err((Step::Welcome, "No answer in 10 minutes".into()));
        }
        std::thread::sleep(ends.poll_every);
    }
}

/// What a `welcome` from a paired Mac means for its row. A key other than the pinned one is
/// refused. An older node is updated, at most once an hour; one that speaks no protocol this
/// app does waits for the person's Update. Blocks while it updates, so a caller runs it off any
/// thread that must answer quickly.
pub fn on_welcome(
    ends: &Ends,
    dir: &Path,
    host: &str,
    w: &Welcome,
    stopped: &dyn Fn() -> bool,
) -> Machine {
    let rows = Machines::new(dir);
    let mut m = rows.get(host);
    if !matches!(m.state, State::Paired { .. } | State::NeedsUpdate { .. }) {
        return m;
    }
    if !same_node(m.key.as_deref(), w) {
        return refused(&rows, m, "refused: another key");
    }
    if m.key.is_none() {
        if let Some(k) = w.key.as_ref().filter(|k| valid_key(k)) {
            m.key = Some(k.clone());
            rows.log("welcome", &m, "pinned its key", None);
        }
    }
    m.state = if w.compatible {
        State::Paired {
            version: w.version.clone(),
        }
    } else {
        State::NeedsUpdate {
            version: w.version.clone(),
        }
    };
    // A node as new as this app's leaves nothing to say; an older one keeps what its last update
    // said until the next one.
    if !older(&w.version, &ends.yoked.version()) {
        m.problem = None;
    }
    let _ = rows.put(&m);
    let due = now_secs().saturating_sub(m.tried) >= UPDATE_EVERY;
    if w.compatible && older(&w.version, &ends.yoked.version()) && due && !stopped() {
        return update(ends, dir, host, stopped);
    }
    m
}

fn refused(rows: &Machines, mut m: Machine, why: &str) -> Machine {
    m.state = State::KeyChanged;
    let _ = rows.put(&m);
    rows.log("welcome", &m, why, None);
    m
}

/// Install the bundled `yoked` on a paired Mac again and wait for its new `welcome`, from the
/// pinned key. When it doesn't go, the row keeps its state and says why.
pub fn update(ends: &Ends, dir: &Path, host: &str, stopped: &dyn Fn() -> bool) -> Machine {
    let rows = Machines::new(dir);
    let mut m = rows.get(host);
    if !matches!(m.state, State::Paired { .. } | State::NeedsUpdate { .. }) {
        return m;
    }
    m.tried = now_secs();
    let _ = rows.put(&m);
    let pinned = m.key.clone();
    let result = (|| {
        let binary = ends.yoked.binary()?;
        ends.remote.install(host, &binary, &sha256_hex(&binary))?;
        ends.remote.restart_agent(host)?;
        let deadline = Instant::now() + ends.deadline;
        loop {
            if stopped() {
                return Err("Everything was stopped".to_string());
            }
            if let Some(w) = ask(ends, host)? {
                if !same_node(pinned.as_deref(), &w) {
                    return Err("The node answered with another key".to_string());
                }
                if current(ends, &w) {
                    return Ok(w.version);
                }
            }
            if Instant::now() >= deadline {
                return Err("The Mac didn't start the new node".to_string());
            }
            std::thread::sleep(ends.poll_every);
        }
    })();
    match result {
        Ok(v) => {
            m.state = State::Paired { version: v };
            m.problem = None;
            let _ = rows.put(&m);
            rows.log("update", &m, "updated", None);
        }
        Err(e) => {
            rows.log("update", &m, &format!("failed: {e}"), None);
            m.problem = Some(e);
            let _ = rows.put(&m);
        }
    }
    m
}

/// Unpair `host`: forget its pinned key here, so this app no longer takes it, then remove the
/// agent and its folder over SSH. Removing the settings is what keeps the node down: without
/// them it exits cleanly, and launchd doesn't start it again. When SSH doesn't answer, the row
/// stays as `Leftover` for Unpair to try again.
pub fn unpair(ends: &Ends, dir: &Path, host: &str) -> Result<Machine, String> {
    let rows = Machines::new(dir);
    let mut m = rows.get(host);
    match m.state {
        State::Pairing { .. } => return Err(format!("{host} is still pairing")),
        // Never pairing's files removed from a Mac Yoke didn't pair.
        State::Unpaired => return Err(format!("{host} isn't paired")),
        _ => {}
    }
    let pinned = m.key.take();
    m.done.clear();
    m.problem = None;
    let removed = ends.remote.remove_all(host);
    m.state = match &removed {
        Ok(()) => State::Unpaired,
        Err(e) => State::Leftover {
            reason: format!("its node keeps running until {host} is reachable: {e}"),
        },
    };
    // Logged before the row is saved, so a node removed is logged even when saving fails. Pairing
    // again is its undo only once the node is gone; until then Unpair is what's left to do.
    let mut line = m.clone();
    line.key = pinned.clone();
    let forgot = if pinned.is_some() {
        "forgot its key; "
    } else {
        ""
    };
    if let State::Leftover { reason } = &m.state {
        rows.log("unpair", &line, &format!("{forgot}{reason}"), None);
    } else {
        rows.log(
            "unpair",
            &line,
            &format!("{forgot}removed its node"),
            Some("pair"),
        );
    }
    rows.put(&m)?;
    Ok(m)
}

/// Pairings that no thread of this app is running (Yoke quit while they were under way): undo
/// them and mark them failed.
pub fn settle_interrupted(ends: &Ends, dir: &Path) {
    let rows = Machines::new(dir);
    for host in rows.all().into_keys() {
        let Some(_busy) = Busy::take(&host) else {
            continue;
        };
        // Read again now that no thread can change it: one may have just finished.
        let mut m = rows.get(&host);
        match m.state.clone() {
            State::Pairing { step: s, .. } => {
                fail(ends, &rows, &mut m, s, "Yoke quit while pairing".into())
            }
            State::Failed { step: s, reason } if !m.done.is_empty() => {
                fail(ends, &rows, &mut m, s, reason)
            }
            _ => {}
        }
    }
}

pub mod ssh;

#[cfg(test)]
mod tests;
