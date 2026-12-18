//! Pairing another Mac with Yoke's server (`yoked`) over the SSH connection Yoke already has.
//!
//! Pairing makes a machine room on the relay, a room key and a machine token, then over SSH
//! copies `yoked` and checks its hash, writes its settings and the handoff file holding the key
//! and token, loads the launchd agent, and waits for `welcome`. Each step done is saved with the
//! Mac's row, so a pairing that fails, or that hasn't finished in ten minutes, is undone in
//! reverse even after Yoke restarts. Unpair revokes the token first, which alone cuts `yoked`
//! off, then deletes the key here and, when SSH answers, removes the agent and its folder.
//!
//! State is `machines.json` in the app folder; every pair, update and unpair is a line in
//! `machines.jsonl` with its undo. What talks to the relay, to the other Mac and to `yoked`
//! goes through the `Relay`, `Remote` and `Yoked` traits.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;
use std::time::{Duration, Instant};

pub const STATE_FILE: &str = "machines.json";
pub const LOG_FILE: &str = "machines.jsonl";

/// The launchd label of `yoked`, and the folder it lives in on the other Mac.
pub const LABEL: &str = "is.yoke.yoked";
pub const FOLDER: &str = ".yoke/yoked";

/// A pairing with no `welcome` by then is undone.
pub const DEADLINE: Duration = Duration::from_secs(10 * 60);
/// After this long without `welcome`, the row shows `handoff.err` if `yoked` wrote one.
pub const ERR_AFTER: Duration = Duration::from_secs(30);
pub const POLL_EVERY: Duration = Duration::from_secs(2);

/// A step of pairing, in the order it runs. The row names the one that failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    Room,
    Key,
    Token,
    Copy,
    Settings,
    Handoff,
    Agent,
    Welcome,
}

impl Step {
    /// What the step does, as the row says it failed: "Couldn't {label}".
    pub fn label(self) -> &'static str {
        match self {
            Step::Room => "make the Mac's room on the relay",
            Step::Key => "save the Mac's key here",
            Step::Token => "get the Mac's token from the relay",
            Step::Copy => "copy Yoke's server to the Mac",
            Step::Settings => "write the server's settings",
            Step::Handoff => "hand the key and token to the Mac",
            Step::Agent => "start Yoke's server",
            Step::Welcome => "hear from Yoke's server",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum State {
    Unpaired,
    /// Under way; `reason` is what holds it up (from `handoff.err`), if anything.
    Pairing {
        step: Step,
        reason: Option<String>,
    },
    Paired {
        version: String,
    },
    /// `yoked` speaks another protocol major: the app keeps to SSH for this Mac until Update.
    NeedsUpdate {
        version: String,
    },
    Failed {
        step: Step,
        reason: String,
    },
    /// Unpaired: its token is revoked, but this Mac's key or the other Mac's server folder is
    /// still to remove. Unpair tries again.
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
    /// The machine room, once made.
    #[serde(default)]
    pub room: Option<String>,
    /// The steps done and not yet undone, in order: what a failed pairing undoes in reverse.
    #[serde(default)]
    pub done: Vec<Step>,
    /// When the pairing started, in seconds since the epoch.
    #[serde(default)]
    pub started: u64,
    /// Why the last update didn't go, while the Mac keeps its older server.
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
            room: None,
            done: Vec::new(),
            started: 0,
            problem: None,
            tried: 0,
        }
    }
}

/// A `welcome` from an older server starts an update at most this often.
pub const UPDATE_EVERY: u64 = 60 * 60;

/// What `welcome` says that pairing acts on.
#[derive(Clone, Debug, PartialEq)]
pub struct Welcome {
    pub version: String,
    pub protocol: u32,
}

/// The relay's machine rooms and tokens.
pub trait Relay: Send + Sync {
    fn create_room(&self) -> Result<String, String>;
    fn make_token(&self, room: &str) -> Result<String, String>;
    fn revoke_token(&self, room: &str) -> Result<(), String>;
}

/// The other Mac, over SSH.
pub trait Remote: Send + Sync {
    /// Copy `binary` to the Mac and check its SHA-256 there; leave nothing if it doesn't match.
    fn install(&self, host: &str, binary: &[u8], sha256: &str) -> Result<(), String>;
    fn remove_binary(&self, host: &str) -> Result<(), String>;
    fn write_settings(&self, host: &str, json: &str) -> Result<(), String>;
    fn remove_settings(&self, host: &str) -> Result<(), String>;
    /// Write the handoff file, mode 0600, with its body on stdin only.
    fn write_handoff(&self, host: &str, body: &str) -> Result<(), String>;
    fn remove_handoff(&self, host: &str) -> Result<(), String>;
    /// Write and load the agent. `plist` names the other Mac's home `@HOME@`: put its home there.
    fn load_agent(&self, host: &str, plist: &str) -> Result<(), String>;
    fn unload_agent(&self, host: &str) -> Result<(), String>;
    /// Restart the loaded agent, after a new binary.
    fn restart_agent(&self, host: &str) -> Result<(), String>;
    /// `handoff.err`'s reason, if `yoked` wrote one.
    fn handoff_err(&self, host: &str) -> Result<Option<String>, String>;
    /// Unload the agent and remove its folder, keeping `log/` aside for a day.
    fn remove_all(&self, host: &str) -> Result<(), String>;
}

/// What `yoked` itself defines: its binary, its files' formats and `welcome`.
pub trait Yoked: Send + Sync {
    /// The `yoked` bundled in this app.
    fn binary(&self) -> Result<Vec<u8>, String>;
    fn version(&self) -> String;
    fn protocol(&self) -> u32;
    /// The launchd agent's `ProgramArguments`; `~` is the other Mac's home.
    fn program(&self) -> Vec<String>;
    fn settings(&self, room: &str) -> String;
    fn handoff(&self, key: &[u8; 32], token: &str) -> String;
    /// Ask the Mac's `yoked` for its `welcome`; `None` while none answers.
    fn welcome(&self, host: &str, key: &[u8; 32], room: &str) -> Result<Option<Welcome>, String>;
}

/// The machine rooms' keys on this Mac.
pub trait Keys: Send + Sync {
    fn set(&self, host: &str, key: &[u8; 32]) -> Result<(), String>;
    fn get(&self, host: &str) -> Result<Option<[u8; 32]>, String>;
    fn delete(&self, host: &str) -> Result<(), String>;
}

/// The login Keychain, one item per paired Mac.
pub struct Keychain;

const KEY_SERVICE: &str = "is.yoke.machines";

impl Keys for Keychain {
    fn set(&self, host: &str, key: &[u8; 32]) -> Result<(), String> {
        crate::keychain::set(KEY_SERVICE, host, key)
            .map_err(|code| format!("the Keychain refused the key ({code})"))
    }
    fn get(&self, host: &str) -> Result<Option<[u8; 32]>, String> {
        let got = crate::keychain::get(KEY_SERVICE, host)
            .map_err(|code| format!("the Keychain refused the key ({code})"))?;
        got.map(|k| {
            <[u8; 32]>::try_from(k.as_slice())
                .map_err(|_| "the Keychain's key for this Mac isn't 32 bytes".to_string())
        })
        .transpose()
    }
    fn delete(&self, host: &str) -> Result<(), String> {
        crate::keychain::delete(KEY_SERVICE, host)
            .map_err(|code| format!("the Keychain refused to delete the key ({code})"))
    }
}

/// Everything pairing talks to, and how long it waits.
pub struct Ends {
    pub relay: Box<dyn Relay>,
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
            "room": m.room,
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

/// The ends pairing uses in the app: SSH through the bridge. The relay's machine rooms and the
/// bundled `yoked` aren't in this build yet, so until they are, pairing says so and starts nothing.
pub fn app_ends(bridge: std::sync::Arc<crate::bridge::KitchenBridge>) -> Result<Ends, String> {
    drop(bridge);
    Err("Keeping agents connected isn't in this version of Yoke yet.".into())
}

/// `Remote` through the bridge's SSH connection to each Mac.
pub fn over_ssh(bridge: std::sync::Arc<crate::bridge::KitchenBridge>) -> ssh::Ssh {
    ssh::Ssh::new(Box::new(move |host, script, timeout| {
        let out = bridge
            .ssh(host, script, timeout)
            .map_err(|e| e.to_string())?;
        Ok((out.code.unwrap_or(-1), out.stdout, out.stderr))
    }))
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

/// The launchd agent. `KeepAlive` restarts `yoked` after a crash but not after a clean exit,
/// which is how it leaves when the relay revokes its token, so an Unpair that can't reach the
/// Mac over SSH leaves no `yoked` relaunching.
pub fn plist(program: &[String], home: &str) -> String {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let home = esc(home);
    let args: String = program
        .iter()
        .map(|a| {
            let a = match a.strip_prefix("~/") {
                Some(rest) => format!("{home}/{rest}"),
                None => a.clone(),
            };
            format!("    <string>{}</string>\n", esc(&a))
        })
        .collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{args}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardErrorPath</key>
  <string>{home}/{FOLDER}/yoked.err</string>
</dict>
</plist>
"#
    )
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
    let partway = matches!(s, Step::Copy | Step::Settings | Step::Handoff | Step::Agent);
    m.state = State::Pairing {
        step: s,
        reason: None,
    };
    if partway {
        m.done.push(s);
    }
    rows.put(m).map_err(|e| (s, e))?;
    f(m).map_err(|e| (s, e))?;
    if !partway {
        m.done.push(s);
    }
    rows.put(m).map_err(|e| (s, e))
}

/// Undo `m`'s done steps in reverse, keeping any that couldn't be undone for a later try.
/// Returns what didn't undo.
fn undo(ends: &Ends, m: &mut Machine) -> Vec<String> {
    let mut left = Vec::new();
    let mut failed = Vec::new();
    while let Some(s) = m.done.pop() {
        let host = m.host.as_str();
        let r = match s {
            Step::Room | Step::Welcome => Ok(()),
            Step::Key => ends.keys.delete(host),
            Step::Token => match &m.room {
                Some(room) => ends.relay.revoke_token(room),
                None => Ok(()),
            },
            Step::Copy => ends.remote.remove_binary(host),
            Step::Settings => ends.remote.remove_settings(host),
            Step::Handoff => ends.remote.remove_handoff(host),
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
    let result = pair_steps(ends, &rows, &mut m, started, stopped);
    match result {
        Ok(version) => {
            m.state = State::Paired { version };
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
    let _ = rows.put(m);
    rows.log("pair", m, &format!("failed: {}", s.label()), None);
}

fn pair_steps(
    ends: &Ends,
    rows: &Machines,
    m: &mut Machine,
    started: Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<String, (Step, String)> {
    let host = m.host.clone();
    let binary = ends.yoked.binary().map_err(|e| (Step::Copy, e))?;
    step(rows, m, Step::Room, |m| {
        m.room = Some(ends.relay.create_room()?);
        Ok(())
    })?;
    let room = m.room.clone().unwrap_or_default();
    let mut key = [0u8; 32];
    getrandom::getrandom(&mut key).map_err(|e| (Step::Key, e.to_string()))?;
    step(rows, m, Step::Key, |_| ends.keys.set(&host, &key))?;
    let mut token = String::new();
    step(rows, m, Step::Token, |_| {
        token = ends.relay.make_token(&room)?;
        Ok(())
    })?;
    step(rows, m, Step::Copy, |_| {
        ends.remote.install(&host, &binary, &sha256_hex(&binary))
    })?;
    step(rows, m, Step::Settings, |_| {
        ends.remote
            .write_settings(&host, &ends.yoked.settings(&room))
    })?;
    step(rows, m, Step::Handoff, |_| {
        ends.remote
            .write_handoff(&host, &ends.yoked.handoff(&key, &token))
    })?;
    drop(token);
    step(rows, m, Step::Agent, |_| {
        ends.remote
            .load_agent(&host, &plist(&ends.yoked.program(), "@HOME@"))
    })?;
    m.state = State::Pairing {
        step: Step::Welcome,
        reason: None,
    };
    rows.put(m).map_err(|e| (Step::Welcome, e))?;
    let w = wait_welcome(ends, rows, m, &key, &room, started, stopped)?;
    if w.protocol != ends.yoked.protocol() || older(&w.version, &ends.yoked.version()) {
        // An older `yoked` already on the Mac answered first: install again and wait for the new one.
        ends.remote
            .install(&host, &binary, &sha256_hex(&binary))
            .and_then(|()| ends.remote.restart_agent(&host))
            .map_err(|e| (Step::Copy, e))?;
        let w = wait_newer(ends, rows, m, &key, &room, started, stopped)?;
        return Ok(w.version);
    }
    Ok(w.version)
}

fn wait_welcome(
    ends: &Ends,
    rows: &Machines,
    m: &mut Machine,
    key: &[u8; 32],
    room: &str,
    started: Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<Welcome, (Step, String)> {
    let waiting = Instant::now();
    let mut read_err = false;
    loop {
        if stopped() {
            return Err((Step::Welcome, "Everything was stopped".into()));
        }
        if let Ok(Some(w)) = ends.yoked.welcome(&m.host, key, room) {
            return Ok(w);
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
        if !read_err && waiting.elapsed() >= ends.err_after {
            if let Ok(Some(reason)) = ends.remote.handoff_err(&m.host) {
                read_err = true;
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

fn wait_newer(
    ends: &Ends,
    rows: &Machines,
    m: &mut Machine,
    key: &[u8; 32],
    room: &str,
    started: Instant,
    stopped: &dyn Fn() -> bool,
) -> Result<Welcome, (Step, String)> {
    loop {
        let w = wait_welcome(ends, rows, m, key, room, started, stopped)?;
        if w.protocol == ends.yoked.protocol() && !older(&w.version, &ends.yoked.version()) {
            return Ok(w);
        }
        if started.elapsed() >= ends.deadline {
            return Err((Step::Welcome, "The Mac still runs an older server".into()));
        }
        std::thread::sleep(ends.poll_every);
    }
}

/// What a `welcome` from a paired Mac means for its row: an older `yoked` is updated, at most
/// once an hour; another protocol major waits for the person's Update. Blocks while it updates,
/// so a caller runs it off any thread that must answer quickly.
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
    let same = w.protocol == ends.yoked.protocol();
    m.state = if same {
        State::Paired {
            version: w.version.clone(),
        }
    } else {
        State::NeedsUpdate {
            version: w.version.clone(),
        }
    };
    let _ = rows.put(&m);
    let due = now_secs().saturating_sub(m.tried) >= UPDATE_EVERY;
    if same && older(&w.version, &ends.yoked.version()) && due && !stopped() {
        return update(ends, dir, host, stopped);
    }
    m
}

/// Install the bundled `yoked` on a paired Mac again and wait for its new `welcome`. When it
/// doesn't go, the row keeps its state and says why.
pub fn update(ends: &Ends, dir: &Path, host: &str, stopped: &dyn Fn() -> bool) -> Machine {
    let rows = Machines::new(dir);
    let mut m = rows.get(host);
    if !matches!(m.state, State::Paired { .. } | State::NeedsUpdate { .. }) {
        return m;
    }
    m.tried = now_secs();
    let _ = rows.put(&m);
    let room = m.room.clone().unwrap_or_default();
    let result = (|| {
        let key = ends
            .keys
            .get(host)?
            .ok_or_else(|| "This Mac's key is missing here".to_string())?;
        let binary = ends.yoked.binary()?;
        ends.remote.install(host, &binary, &sha256_hex(&binary))?;
        ends.remote.restart_agent(host)?;
        let deadline = Instant::now() + ends.deadline;
        loop {
            if stopped() {
                return Err("Everything was stopped".to_string());
            }
            if let Ok(Some(w)) = ends.yoked.welcome(host, &key, &room) {
                if w.protocol == ends.yoked.protocol() && !older(&w.version, &ends.yoked.version())
                {
                    return Ok(w.version);
                }
            }
            if Instant::now() >= deadline {
                return Err("The Mac didn't start the new server".to_string());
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

/// Unpair `host`: revoke its token first, then delete the key here, then remove the agent and
/// its folder over SSH if the Mac answers. A relay that won't revoke leaves it paired; a key or
/// folder that stays leaves the row as `Leftover`, for Unpair to try again.
pub fn unpair(ends: &Ends, dir: &Path, host: &str) -> Result<Machine, String> {
    let rows = Machines::new(dir);
    let mut m = rows.get(host);
    match m.state {
        State::Pairing { .. } => return Err(format!("{host} is still pairing")),
        // Never pairing's files removed from a Mac Yoke didn't pair.
        State::Unpaired => return Err(format!("{host} isn't paired")),
        _ => {}
    }
    if let Some(room) = &m.room {
        ends.relay
            .revoke_token(room)
            .map_err(|e| format!("The relay didn't revoke {host}'s token: {e}"))?;
    }
    let mut left = Vec::new();
    if let Err(e) = ends.keys.delete(host) {
        left.push(e);
    }
    if let Err(e) = ends.remote.remove_all(host) {
        left.push(format!("its server stays until {host} is reachable: {e}"));
    }
    m.done.clear();
    m.problem = None;
    if left.is_empty() {
        m.state = State::Unpaired;
        rows.log("unpair", &m, "unpaired", Some("pair"));
        m.room = None;
    } else {
        let reason = left.join("; ");
        rows.log("unpair", &m, &format!("unpaired; {reason}"), Some("pair"));
        m.state = State::Leftover { reason };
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
