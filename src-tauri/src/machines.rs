//! Pairing another Mac with Yoke's node (`yoked`) over the SSH connection Yoke already has.
//!
//! Over SSH, pairing copies `yoked` and checks its hash, writes its settings (naming this Mac's
//! node key as its owner), loads the launchd agent, and waits for its `welcome`, which names the
//! other node's key. That key is pinned with the Mac's row the first time it is seen, so another
//! Mac can't take its place. Each step on the other Mac is saved with the row before it runs, so a
//! pairing that fails, or hasn't finished in ten minutes, is undone in reverse even after Yoke
//! restarts. Unpair forgets the pinned key here and, when SSH answers, removes the agent and its
//! folder there. No relay and no token take part: SSH does the encryption.
//!
//! State is `machines.json` in the app folder; every pair, update and unpair is a line in
//! `machines.jsonl` with its undo. What talks to the other Mac, to `yoked` and to the Keychain
//! goes through the `Remote`, `Yoked` and `Keys` traits.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::yoked;

pub const STATE_FILE: &str = "machines.json";
pub const LOG_FILE: &str = "machines.jsonl";

/// A pairing with no `welcome` by then is undone.
pub const DEADLINE: Duration = Duration::from_secs(10 * 60);
/// After this long without `welcome`, the row shows why `yoked` waits, if it wrote why.
pub const ERR_AFTER: Duration = Duration::from_secs(30);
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

/// What a `welcome` says that pairing acts on.
#[derive(Clone, Debug, PartialEq)]
pub struct Welcome {
    pub version: String,
    /// Whether the node speaks a protocol version this app does.
    pub compatible: bool,
    /// The node's public key.
    pub key: String,
    /// The node key of the Mac it runs for, from its settings.
    pub owner: String,
}

/// Whether `key` is an Ed25519 public key in unpadded base64url.
fn valid_key(key: &str) -> bool {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(key)
        .is_ok_and(|raw| raw.len() == 32)
}

/// Why a `welcome` can't be taken from a node this Mac paired, if it can't.
fn refuse(w: &Welcome, owner: &str) -> Option<String> {
    if w.owner != owner {
        Some("The node there runs for another Mac".into())
    } else if !valid_key(&w.key) {
        Some("The node answered without a valid key".into())
    } else {
        None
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
    /// Why the node waits, if it wrote why in `file` (in its folder).
    fn why_waiting(&self, host: &str, file: &str) -> Result<Option<String>, String>;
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
    /// The node refused what this Mac sent: it doesn't run for this Mac.
    Refused,
    /// The node's binary is there but can't run.
    CantRun,
}

/// What of `yoked` is still settling: its binary, its settings, and the frames `yoked call`
/// exchanges. Its folder, launchd agent and `yoked call`'s exit codes come from
/// `yoked::contract`.
pub trait Yoked: Send + Sync {
    /// The `yoked` bundled in this app.
    fn binary(&self) -> Result<Vec<u8>, String>;
    fn version(&self) -> String;
    /// `machine.json`, naming `owner`, this Mac's node key, as the node's owner.
    fn settings(&self, owner: &str) -> String;
    /// The file in its folder where the node says why it waits.
    fn waiting_file(&self) -> &'static str;
    /// What this Mac sends `yoked call` to be told the node's `welcome`.
    fn hello(&self) -> Result<String, String>;
    /// The `welcome` in what `yoked call` answered.
    fn read_welcome(&self, answer: &str) -> Result<Welcome, String>;
}

/// The launchd agent for a Mac whose home is `home`, as `yoked` defines its label and arguments:
/// started at login, and started again whenever it exits, except after a clean exit (a node with
/// no settings exits 0 and stays down).
pub fn plist(home: &Path) -> String {
    let xml = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let args: String = yoked::contract::program_arguments(home)
        .iter()
        .map(|a| format!("\t\t<string>{}</string>\n", xml(a)))
        .collect();
    let err = xml(&yoked::contract::dir(home)
        .join("yoked.log")
        .to_string_lossy());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n<dict>\n\
\t<key>Label</key>\n\t<string>{label}</string>\n\
\t<key>ProgramArguments</key>\n\t<array>\n{args}\t</array>\n\
\t<key>RunAtLoad</key>\n\t<true/>\n\
\t<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>\n\
\t<key>StandardErrorPath</key>\n\t<string>{err}</string>\n\
</dict>\n</plist>\n",
        label = xml(yoked::contract::LAUNCHD_LABEL)
    )
}

/// Ask the Mac's node for its `welcome` with `yoked call`. `Ok(None)` while no node answers
/// yet (not running, or not reachable this time); `Err` for what waiting won't change: it
/// refuses this Mac, answers in a form this app can't read, or this Mac can't ask.
fn ask(ends: &Ends, host: &str) -> Result<Option<Welcome>, String> {
    let hello = ends.yoked.hello()?;
    match ends.remote.call(host, &hello) {
        // `yoked call` exits 0 only once it wrote a whole answer, so one it can't read is final.
        Ok(Call::Answered(out)) => ends.yoked.read_welcome(&out).map(Some).map_err(|_| {
            "Yoke's node there answered in a form this version of Yoke can't read".to_string()
        }),
        Ok(Call::Refused) => Err("The node there runs for another Mac".into()),
        Ok(Call::CantRun) => Err("Yoke's node is on the Mac but can't run there".into()),
        Ok(Call::NotRunning) | Err(_) => Ok(None),
    }
}

/// This Mac's own node key.
pub trait Keys: Send + Sync {
    /// Its public half, made the first time it is asked for. Only pairing makes one.
    fn own(&self) -> Result<String, String>;
    /// Its public half, `None` while there is none.
    fn existing(&self) -> Result<Option<String>, String>;
}

/// The node key a paired Mac's node must run for: an update or a welcome needs the one it was
/// paired with, and never makes a new one.
fn paired_owner(ends: &Ends) -> Result<String, String> {
    ends.keys.existing()?.ok_or_else(|| {
        "This Mac's node key is gone from the Keychain. Unpair, then pair again".to_string()
    })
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

    fn existing(&self) -> Result<Option<String>, String> {
        let refused = |code| format!("the Keychain refused this Mac's node key ({code})");
        crate::keychain::get(KEY_SERVICE, KEY_ACCOUNT)
            .map_err(refused)?
            .map(|doc| public_of(&doc))
            .transpose()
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
    pub err_after: Duration,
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
            m.key = Some(w.key);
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
    let mut owner = String::new();
    step(rows, m, Step::Key, |_| {
        owner = ends.keys.own()?;
        Ok(())
    })?;
    step(rows, m, Step::Copy, |_| {
        ends.remote.install(&host, &binary, &sha256_hex(&binary))
    })?;
    step(rows, m, Step::Settings, |_| {
        ends.remote
            .write_settings(&host, &ends.yoked.settings(&owner))
    })?;
    step(rows, m, Step::Agent, |_| {
        ends.remote.load_agent(&host, &plist(Path::new("@HOME@")))
    })?;
    m.state = State::Pairing {
        step: Step::Welcome,
        reason: None,
    };
    rows.put(m).map_err(|e| (Step::Welcome, e))?;
    let w = wait_welcome(ends, rows, m, started, stopped)?;
    if let Some(why) = refuse(&w, &owner) {
        return Err((Step::Welcome, why));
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
        let next = wait_welcome(ends, rows, m, started, stopped)?;
        if next.key != w.key {
            return Err((Step::Welcome, "The node answered with another key".into()));
        }
        if let Some(why) = refuse(&next, &owner) {
            return Err((Step::Welcome, why));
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
    rows: &Machines,
    m: &mut Machine,
    started: Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<Welcome, (Step, String)> {
    let waiting = Instant::now();
    let mut read_why = false;
    loop {
        if stopped() {
            return Err((Step::Welcome, "Everything was stopped".into()));
        }
        match ask(ends, &m.host) {
            Ok(Some(w)) => return Ok(w),
            Err(why) => return Err((Step::Welcome, why)),
            Ok(None) => {}
        }
        if started.elapsed() >= ends.deadline {
            let why = match &m.state {
                State::Pairing {
                    reason: Some(r), ..
                } => r.clone(),
                _ => "No answer in 10 minutes".into(),
            };
            return Err((Step::Welcome, why));
        }
        if !read_why && waiting.elapsed() >= ends.err_after {
            if let Ok(Some(reason)) = ends.remote.why_waiting(&m.host, ends.yoked.waiting_file()) {
                read_why = true;
                m.state = State::Pairing {
                    step: Step::Welcome,
                    reason: Some(reason),
                };
                let _ = rows.put(m);
            }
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
    if m.key.as_deref() != Some(w.key.as_str()) {
        return refused(&rows, m, "refused: another key");
    }
    // The owner is the node's own word for whose settings it runs with: it catches a node left
    // set up for another Mac, not one that lies; the pinned key is what keeps another Mac out.
    // When this Mac can't read its own key, that is a problem here, not a sign the node changed.
    match paired_owner(ends) {
        Err(e) => {
            m.problem = Some(e);
            let _ = rows.put(&m);
            return m;
        }
        Ok(owner) if owner != w.owner => {
            return refused(&rows, m, "refused: runs for another Mac");
        }
        Ok(_) => {}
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
    // A node as new as this app's, checked against this Mac's key, leaves nothing to say; an
    // older one keeps what its last update said until the next one.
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
    let pinned = m.key.clone().unwrap_or_default();
    let result = (|| {
        let owner = paired_owner(ends)?;
        let binary = ends.yoked.binary()?;
        ends.remote.install(host, &binary, &sha256_hex(&binary))?;
        ends.remote.restart_agent(host)?;
        let deadline = Instant::now() + ends.deadline;
        loop {
            if stopped() {
                return Err("Everything was stopped".to_string());
            }
            if let Some(w) = ask(ends, host)? {
                if w.key != pinned {
                    return Err("The node answered with another key".to_string());
                }
                if let Some(why) = refuse(&w, &owner) {
                    return Err(why);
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
