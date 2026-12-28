//! Brings back a project's kitchen that a Mac restart ended: tmux ends, every kitchen's
//! supervisor with it, and nothing starts them again.
//!
//! Kitchen can't say how a kitchen went down: `kitchen status` on one the person suspended and on
//! one whose tmux ended both fail with "is not open; run kitchen open --resume", and `kitchen ls`
//! lists both as not running. Only a closed kitchen differs (its agents are gone, so the hint is a
//! plain `kitchen open`). So Yoke goes by restarts: it remembers, in `kitchens-seen.json`, each
//! kitchen it saw running and when the Mac running it last booted (`kern.boottime`), and reopens
//! a remembered kitchen it finds "not open" only when that Mac has booted since. It reopens it
//! once, with `kitchen open --resume` (`KitchenBridge::reopen_kitchen`, the path Resume takes),
//! on whichever Mac runs it. A kitchen that went down with no restart (a `kitchen suspend` in
//! Terminal) stays down and is forgotten, so a later restart doesn't bring it back either; so
//! does one when the boot time can't be read, unless it crashed.
//!
//! A crash is what `kitchen ls` can show on a Kitchen that has `resume-only`: the kitchen was last
//! asked to run, and the supervisor Yoke saw running it is gone (`crashed`). That one is started
//! with `agents_start`, at most `STARTS` times in `STARTS_IN`. Its waiting work goes out only once
//! Yoke releases it (`hand_out`), which it still owes after a lost connection or a quit.
//!
//! A boot time that moved by less than `RESTART_GAP` is a clock change, not a restart. Yoke forgets
//! a kitchen when it suspends one itself (Stop), so Stop, a restart, then a Resume that leaves that
//! project unticked keeps it down. A failed reopen stays failed until it is seen running: nothing
//! offers another try, because `open --resume` can replace a saved agent. The file is read once per
//! run and kept in memory after, so an edit to it while Yoke runs is overwritten.

use crate::bridge::{BridgeError, KitchenBridge, KitchenInfo};
use crate::store::KitchenRef;
use crate::{
    agents_start::{self, Progress, Started},
    stop::Stop,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const FILE: &str = "kitchens-seen.json";

/// How long a reopened kitchen may still read "not open" before Yoke says it didn't come back.
const STARTING_FOR: Duration = Duration::from_secs(180);

/// Every read and write of the file, so two status reads at once start one reopen, not two.
static LOCK: Mutex<()> = Mutex::new(());

/// The file as last read or written, by app folder, so a status poll reads no file.
static CACHE: Mutex<Option<HashMap<PathBuf, Vec<Seen>>>> = Mutex::new(None);

/// How far a Mac's boot time must move to count as a restart. `kern.boottime` is the clock less
/// the time since boot, so setting the clock moves it too; a restart moves it by the whole time
/// the Mac was up, longer than this. The limits: a Mac that restarts again within this of the
/// boot Yoke recorded keeps that swarm down, and a clock set forward by more than this while a
/// swarm is suspended in Terminal reopens it.
const RESTART_GAP: u64 = 120;

/// How long a boot time read while the kitchen runs is reused. One read when it is found down is
/// always fresh.
const BOOT_FRESH_FOR: Duration = Duration::from_secs(600);

/// How often Yoke starts one kitchen again by itself after crashes: this many times in
/// `STARTS_IN`. One that keeps crashing then stays down until a person starts it.
const STARTS: usize = 2;
const STARTS_IN: Duration = Duration::from_secs(900);

/// How often `look` runs, for crashes while no window reads the status.
pub const LOOK_EVERY: Duration = Duration::from_secs(60);

/// The least time between two tries to hand out one kitchen's waiting work.
const HAND_OUT_EVERY: Duration = Duration::from_secs(30);

/// `sysctl` on a Mac, run on the Mac that runs the kitchen.
const SYSCTL: &str = "/usr/sbin/sysctl";

/// Each Mac's boot time as last read, and when a read last failed, by (app folder, host).
type Boots = HashMap<(PathBuf, String), (u64, Instant)>;
static BOOTS: Mutex<Option<Boots>> = Mutex::new(None);
static FAILED: Mutex<Option<HashMap<(PathBuf, String), Instant>>> = Mutex::new(None);

/// When something was last done for a kitchen, by (app folder, host, name).
type Times = Mutex<Option<HashMap<(PathBuf, String, String), Instant>>>;
/// When its supervisor was last read while it ran.
static LOOKED: Times = Mutex::new(None);
/// When its waiting work was last handed out, or tried.
static HANDED: Times = Mutex::new(None);

fn done_within(times: &Times, dir: &Path, k: &KitchenRef, within: Duration) -> bool {
    let times = times.lock().unwrap_or_else(|e| e.into_inner());
    let key = (dir.to_path_buf(), k.host.clone(), k.name.clone());
    times
        .as_ref()
        .and_then(|t| t.get(&key))
        .is_some_and(|at| at.elapsed() < within)
}

fn done_now(times: &Times, dir: &Path, k: &KitchenRef) {
    times
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .insert(
            (dir.to_path_buf(), k.host.clone(), k.name.clone()),
            Instant::now(),
        );
}

/// It is done again the next time, however lately it was.
fn undone(times: &Times, dir: &Path, k: &KitchenRef) {
    if let Some(t) = times.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        t.remove(&(dir.to_path_buf(), k.host.clone(), k.name.clone()));
    }
}

/// Tests' stand-in for `sysctl`, by app folder.
#[cfg(test)]
static SYSCTL_FOR: Mutex<Option<HashMap<PathBuf, String>>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
enum Phase {
    Running,
    /// Asked to reopen at `since` (milliseconds since the epoch); not yet seen running.
    Reopening {
        since: u64,
    },
    Failed {
        problem: String,
    },
    /// Down, and not Yoke's to start. Kept only for `starts` and `release_due`.
    Left,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Seen {
    host: String,
    /// As the project names it (a name or an id).
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    /// When the Mac running it had last booted while Yoke saw it running, in seconds since the
    /// epoch; unknown when that couldn't be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    boot: Option<u64>,
    /// The id `kitchen ls` gave the supervisor Yoke saw running it; none from an older Kitchen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    supervisor: Option<String>,
    /// When Yoke started it again after a crash, in milliseconds since the epoch.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    starts: Vec<u64>,
    /// Yoke started it, and hasn't yet confirmed that its waiting work was released.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    release_due: bool,
    #[serde(flatten)]
    phase: Phase,
}

impl Seen {
    fn is(&self, k: &KitchenRef) -> bool {
        self.host == k.host
            && !k.name.is_empty()
            && (self.name == k.name || self.id.as_deref() == Some(k.name.as_str()))
    }

    fn kitchen(&self) -> KitchenRef {
        KitchenRef {
            host: self.host.clone(),
            name: self.name.clone(),
        }
    }
}

/// What a project's status shows while its kitchen is down.
#[derive(Debug)]
pub enum Down {
    /// Not one to reopen: the error as kitchen gave it.
    Error(BridgeError),
    /// Reopening; its agents are starting again.
    Starting,
    /// The reopen failed: kitchen's own words, for details.
    Failed(String),
    /// It stays down with its agents saved: kitchen's own words.
    NotRunning(String),
}

/// `Some(true)` when `e` says the kitchen is down with its agents saved (`open --resume`),
/// `Some(false)` when it is down with none (closed), `None` for any other error.
pub fn not_open(e: &BridgeError) -> Option<bool> {
    match e {
        BridgeError::Failed(m)
            if m.contains("supervisor unavailable")
                && m.contains(" is not open; run kitchen open") =>
        {
            Some(m.contains("run kitchen open --resume"))
        }
        _ => None,
    }
}

fn load(dir: &Path) -> Vec<Seen> {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache
        .get_or_insert_with(HashMap::new)
        .entry(dir.to_path_buf())
        .or_insert_with(|| {
            std::fs::read(dir.join(FILE))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default()
        })
        .clone()
}

/// Whether it reached the disk; what this run goes by changes either way.
fn save(dir: &Path, seen: &[Seen]) -> bool {
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .insert(dir.to_path_buf(), seen.to_vec());
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join(format!("{FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(seen)?)?;
        std::fs::rename(tmp, dir.join(FILE))
    };
    let written = write();
    if let Err(e) = &written {
        eprintln!("yoke: couldn't save which kitchens run: {e}");
    }
    written.is_ok()
}

/// The kitchen at `i` stays down: it is forgotten, apart from its recent starts and a release
/// still owed, which going down doesn't clear.
fn leave(seen: &mut Vec<Seen>, i: usize) {
    let s = &mut seen[i];
    drop_old(&mut s.starts);
    if s.starts.is_empty() && !s.release_due {
        seen.remove(i);
    } else {
        (s.phase, s.boot, s.supervisor) = (Phase::Left, None, None);
    }
}

fn drop_old(starts: &mut Vec<u64>) {
    let now = now_ms();
    starts.retain(|at| now.saturating_sub(*at) < STARTS_IN.as_millis() as u64);
}

/// Kitchen `id` as `kitchen ls` on `host` shows it now, null when it lists none, and whether that
/// Kitchen can bring it back safely. None when it couldn't be asked.
fn listed(b: &KitchenBridge, host: &str, id: &str) -> Option<(serde_json::Value, bool)> {
    let ls = b.kitchen_call(host, "", &["ls"]).map_err(|e| e.to_string());
    let ls = ls.and_then(|t| serde_json::from_str(&t).map_err(|e| e.to_string()));
    let ls: serde_json::Value = ls
        .map_err(|e| eprintln!("yoke: couldn't list the kitchens on {host}: {e}"))
        .ok()?;
    let all = |of: &str| ls[of].as_array().cloned().unwrap_or_default();
    let operations = all("operations");
    let can = |op: &str| operations.iter().any(|o| o == op);
    let kitchen = all("kitchens").into_iter().find(|k| k["id"] == id);
    Some((
        kitchen.unwrap_or_default(),
        can("resume-only") && can("start-delivery"),
    ))
}

/// Whether `s`, found down, crashed: it was last asked to run, its agents can come back, and the
/// very supervisor Yoke saw running it is gone. None when that can't be told now.
fn crashed(b: &KitchenBridge, s: &Seen) -> Option<bool> {
    let (Some(id), Some(supervisor)) = (&s.id, &s.supervisor) else {
        return Some(false);
    };
    let (k, can_resume) = listed(b, &s.host, id)?;
    Some(
        can_resume
            && k["running"] == false
            && k["lifecycle"] == "running"
            && k["resumable"] == true
            && k["supervisor"]["id"] == supervisor.as_str()
            && k["supervisor"]["alive"] == false,
    )
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// The seconds in `sysctl -n kern.boottime`'s `{ sec = 1766271234, usec = 5 } …`.
fn parse_boot(out: &str) -> Option<u64> {
    let after = out.split("sec =").nth(1)?.trim_start();
    after
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()
}

/// When `host` last booted, read on that Mac now; None when it can't be read.
fn read_boot(b: &KitchenBridge, host: &str) -> Option<u64> {
    #[cfg(test)]
    let sysctl = SYSCTL_FOR
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(b.store().dir()).cloned())
        .unwrap_or_else(|| SYSCTL.into());
    #[cfg(not(test))]
    let sysctl = SYSCTL.to_string();
    let argv = [sysctl, "-n".into(), "kern.boottime".into()];
    let boot = b
        .run(host, None, &argv, crate::bridge::CALL_TIMEOUT)
        .ok()
        .filter(|o| o.success())
        .and_then(|o| parse_boot(&o.stdout));
    let key = (b.store().dir().to_path_buf(), host.to_string());
    let mut failed = FAILED.lock().unwrap_or_else(|e| e.into_inner());
    let failed = failed.get_or_insert_with(HashMap::new);
    match boot {
        Some(at) => {
            failed.remove(&key);
            BOOTS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_or_insert_with(HashMap::new)
                .insert(key, (at, Instant::now()));
        }
        None => {
            failed.insert(key, Instant::now());
        }
    }
    boot
}

/// The last good read of `host`'s boot time within `BOOT_FRESH_FOR`.
fn kept_boot(b: &KitchenBridge, host: &str) -> Option<u64> {
    let key = (b.store().dir().to_path_buf(), host.to_string());
    BOOTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(&key).copied())
        .filter(|(_, read)| read.elapsed() < BOOT_FRESH_FOR)
        .map(|(boot, _)| boot)
}

/// A read of `host`'s boot time failed within `BOOT_FRESH_FOR`.
fn failed_lately(b: &KitchenBridge, host: &str) -> bool {
    let key = (b.store().dir().to_path_buf(), host.to_string());
    FAILED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(&key))
        .is_some_and(|at| at.elapsed() < BOOT_FRESH_FOR)
}

/// `k` answered its status as kitchen `id`: it runs, and a later outage after its Mac restarts is
/// one to reopen.
pub fn seen_running(b: &KitchenBridge, k: &KitchenRef, id: &str) {
    if k.name.is_empty() {
        return;
    }
    let dir = b.store().dir();
    if !id.is_empty() {
        keep_id(dir, k, id);
    }
    // Read fresh when it starts being remembered, or comes back: a boot time kept from before a
    // restart would make the next suspend look like one.
    let running = load(dir)
        .into_iter()
        .find(|s| s.is(k) && s.phase == Phase::Running);
    // One already Running reuses a recent read, which leaves a window of `BOOT_FRESH_FOR` after
    // an unseen restart, and isn't asked again on every poll after a read failed: it keeps the
    // boot it has. A new one, or one back from a reopen (which carries the boot `on_down` read),
    // is read fresh.
    let booted = match (&running, kept_boot(b, &k.host)) {
        (Some(s), Some(boot)) if s.boot.is_some() => Some(boot),
        (Some(_), _) if failed_lately(b, &k.host) => None,
        _ => read_boot(b, &k.host),
    };
    // Asked as seldom as the boot time: a supervisor that took over unseen since then isn't the
    // one saved, so its crash leaves the kitchen down.
    let known = running.as_ref().and_then(|s| s.supervisor.clone());
    let fresh = running.is_some() && done_within(&LOOKED, dir, k, BOOT_FRESH_FOR);
    let supervisor = if id.is_empty() || fresh {
        known
    } else {
        let read = listed(b, &k.host, id);
        // With none known yet, the next status asks again.
        if read.is_some() || known.is_some() {
            done_now(&LOOKED, dir, k);
        } else {
            undone(&LOOKED, dir, k);
        }
        match read {
            Some((k, _)) => k["supervisor"]["id"].as_str().map(str::to_string),
            // The one saved still has to match before anything is started.
            None => known,
        }
    };
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = load(dir);
    let id = (!id.is_empty()).then(|| id.to_string());
    match seen.iter_mut().find(|s| s.is(k)) {
        Some(s)
            if s.phase == Phase::Running
                && s.id == id
                && s.supervisor == supervisor
                && (booted.is_none() || s.boot == booted) =>
        {
            return;
        }
        Some(s) => {
            s.phase = Phase::Running;
            s.id = id.or(s.id.take());
            s.boot = booted.or(s.boot);
            s.supervisor = supervisor;
        }
        None => seen.push(Seen {
            host: k.host.clone(),
            name: k.name.clone(),
            id,
            boot: booted,
            supervisor,
            starts: Vec::new(),
            release_due: false,
            phase: Phase::Running,
        }),
    }
    save(dir, &seen);
}

/// The id each kitchen had when Yoke last saw it running, by host and then by the name its project
/// has for it. Unlike `FILE`, an entry stays when the kitchen goes down. It decides nothing about
/// reopening: it is how a start knows the kitchen is still the same one (`agents_start`).
const IDS_FILE: &str = "kitchen-ids.json";
type Ids = std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>;

/// `IDS_FILE` as last read or written, by app folder.
static IDS: Mutex<Option<HashMap<PathBuf, Ids>>> = Mutex::new(None);

fn with_ids<T>(dir: &Path, f: impl FnOnce(&mut Ids) -> T) -> T {
    let mut all = IDS.lock().unwrap_or_else(|e| e.into_inner());
    let ids = all
        .get_or_insert_with(HashMap::new)
        .entry(dir.to_path_buf())
        .or_insert_with(|| {
            std::fs::read(dir.join(IDS_FILE))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default()
        });
    f(ids)
}

fn keep_id(dir: &Path, k: &KitchenRef, id: &str) {
    with_ids(dir, |ids| {
        let names = ids.entry(k.host.clone()).or_default();
        if names.get(&k.name).is_some_and(|kept| kept == id) {
            return;
        }
        names.insert(k.name.clone(), id.into());
        if let Err(e) = crate::store::write_json(&dir.join(IDS_FILE), ids) {
            eprintln!("yoke: couldn't save which kitchen {} is: {e}", k.name);
        }
    });
}

/// The id `k` had when Yoke last saw it running, whether or not it runs now. One seen before
/// `IDS_FILE` was kept is only in `FILE`.
pub fn last_id(dir: &Path, k: &KitchenRef) -> Option<String> {
    with_ids(dir, |ids| ids.get(&k.host)?.get(&k.name).cloned())
        .or_else(|| load(dir).into_iter().find(|s| s.is(k))?.id)
}

/// Yoke is suspending kitchen `id` on `host` (Stop does): it goes down on purpose, so it stays
/// down even when its Mac restarts, until whoever stopped it brings it back.
pub fn forget(dir: &Path, host: &str, id: &str) {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = load(dir);
    let before = seen.clone();
    for i in (0..seen.len()).rev() {
        if seen[i].host == host && (seen[i].id.as_deref() == Some(id) || seen[i].name == id) {
            leave(&mut seen, i);
        }
    }
    if seen != before {
        save(dir, &seen);
    }
}

/// `k`, the kitchen of `project`, failed its status with `e`. It is started again only when its
/// Mac has booted since Yoke saw it running, or when it crashed, and never while the person keeps
/// it down (everything stopped, or a swarm the stop suspended).
pub fn on_down(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    project: &str,
    k: &KitchenRef,
    e: BridgeError,
) -> Down {
    let held = stop.is_stopped() || stop.suspended(k);
    let dir = b.store().dir().to_path_buf();
    let Some(saved) = not_open(&e) else {
        return Down::Error(e);
    };
    // Read outside the lock (on another Mac it takes a while), and only for an outage that may be
    // one to reopen.
    let remembered = load(&dir).into_iter().find(|s| s.is(k));
    let booted_now = match &remembered {
        Some(s) if saved && !held && s.phase == Phase::Running => read_boot(b, &k.host),
        _ => None,
    };
    let restarted = |was: Option<u64>| match (was, booted_now) {
        (Some(was), Some(now)) => now > was + RESTART_GAP,
        _ => false,
    };
    let gone = match remembered
        .filter(|s| saved && !held && s.phase == Phase::Running && !restarted(s.boot))
    {
        Some(s) => match crashed(b, &s) {
            Some(yes) => s.supervisor.filter(|_| yes),
            // A later read decides.
            None => return Down::NotRunning(e.to_string()),
        },
        None => None,
    };
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = load(&dir);
    let Some(i) = seen.iter().position(|s| s.is(k)) else {
        return if saved {
            Down::NotRunning(e.to_string())
        } else {
            Down::Error(e)
        };
    };
    if !saved {
        // Closed: its agents are gone, and it isn't Yoke's to open again.
        seen.remove(i);
        save(&dir, &seen);
        return Down::Error(e);
    }
    if held {
        // A swarm the stop suspended is Stop's and Resume's to bring back: a status read that
        // raced the suspend may have remembered it again, and a restart while stopped must not
        // make it Yoke's to reopen once Resume leaves it out.
        // One that crashed before the stop is still Yoke's to start after Resume: `crashed` tells
        // it from one the stop suspended. Without its boot time, a restart alone doesn't.
        if stop.suspended(k) {
            if seen[i].phase == Phase::Running && seen[i].supervisor.is_some() {
                seen[i].boot = None;
            } else {
                leave(&mut seen, i);
            }
            save(&dir, &seen);
        }
        return Down::NotRunning(e.to_string());
    }
    match seen[i].phase.clone() {
        Phase::Running => {
            if !restarted(seen[i].boot) {
                let before = seen[i].clone();
                drop_old(&mut seen[i].starts);
                if gone.is_some() && gone == before.supervisor && seen[i].starts.len() < STARTS {
                    let since = now_ms();
                    seen[i].starts.push(since);
                    seen[i].release_due = true;
                    seen[i].phase = Phase::Reopening { since };
                    // Unsaved, a quit would forget that it counts.
                    if save(&dir, &seen) {
                        start_later(b, stop, project, seen[i].clone(), before);
                        return Down::Starting;
                    }
                    seen[i] = before;
                }
                // Down on purpose, crashed too often, or a clock change: it stays down, and a
                // later restart doesn't bring it back either. So does one Yoke can't tell about.
                leave(&mut seen, i);
                save(&dir, &seen);
                return Down::NotRunning(e.to_string());
            }
            let was = seen[i].boot;
            seen[i].boot = booted_now;
            seen[i].phase = Phase::Reopening { since: now_ms() };
            save(&dir, &seen);
            reopen_later(b, stop, &seen[i], Phase::Running, was);
            Down::Starting
        }
        Phase::Reopening { since } => {
            let down = still_starting(since, &e.to_string());
            if let Down::Failed(problem) = &down {
                seen[i].phase = Phase::Failed {
                    problem: problem.clone(),
                };
                save(&dir, &seen);
            }
            down
        }
        Phase::Failed { problem } => Down::Failed(problem),
        Phase::Left => Down::NotRunning(e.to_string()),
    }
}

/// How one asked to start at `since` reads while it isn't up: `why` once that took too long.
fn still_starting(since: u64, why: &str) -> Down {
    if now_ms().saturating_sub(since) < STARTING_FOR.as_millis() as u64 {
        return Down::Starting;
    }
    Down::Failed(format!(
        "It was asked to start again but still isn't running after {} minutes: {why}",
        STARTING_FOR.as_secs() / 60
    ))
}

/// Enter in `project`'s audit log what Yoke did by itself.
fn log(dir: &Path, project: &str, action: &str) {
    let yoke = crate::audit::Actor {
        name: "Yoke".into(),
        kind: "yoke".into(),
        id: None,
    };
    let fact = crate::audit::Fact::new(now_ms(), "restart", action.into(), yoke);
    if let Err(e) = crate::audit::record(dir, project, &[fact]) {
        crate::applog::write(&format!("A restart's audit entry wasn't kept: {e}"));
    }
}

/// Start `s`, the kitchen of `project`, after a crash, off the caller's thread. `before` is how it
/// was remembered until then.
fn start_later(b: &Arc<KitchenBridge>, stop: &Arc<Stop>, project: &str, s: Seen, before: Seen) {
    let (b, stop, project) = (Arc::clone(b), Arc::clone(stop), project.to_string());
    crate::stop::spawn("kitchen-restart", move || {
        let k = s.kitchen();
        let dir = b.store().dir().to_path_buf();
        log(
            &dir,
            &project,
            "Starting this project's agents again after they crashed. Stop suspends them.",
        );
        let started = agents_start::start(&b, &stop, &project);
        log(
            &dir,
            &project,
            match &started {
                Started::Up { .. } => "The agents are back after a crash. Stop suspends them.",
                Started::Busy { .. } => "The agents were already being started after a crash.",
                Started::Stopped => "Everything was stopped, so the crashed agents stay down.",
                Started::Unknown { .. } => "Couldn't confirm that the crashed agents came back.",
                _ => "The agents couldn't be started again after a crash.",
            },
        );
        {
            let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut seen = load(&dir);
            let Some(i) = seen.iter().position(|x| x.is(&k)) else {
                return;
            };
            // A status that answered, or a Stop, may have moved it on meanwhile.
            let ours = seen[i].phase == s.phase;
            match &started {
                Started::Up { .. } | Started::Unknown { .. } => {}
                // Whoever is starting it hands out its work.
                Started::Busy { attempt } => seen[i].release_due &= attempt.is_none(),
                // Resume, or that Mac answering again, makes it one to start once more.
                Started::Stopped if ours => {
                    (seen[i].phase, seen[i].starts) = (before.phase, before.starts);
                }
                // Nothing was started.
                Started::Unreachable { .. } if ours => seen[i] = before,
                Started::Refused { code, text } => {
                    seen[i].release_due = before.release_due;
                    if ours && matches!(code.as_str(), "suspended" | "closed" | "stopped") {
                        leave(&mut seen, i);
                    } else if ours {
                        seen[i].phase = Phase::Failed {
                            problem: text.clone(),
                        };
                    }
                }
                Started::Mismatch { problem } | Started::Failed { problem } if ours => {
                    // `Failed` may be a stop whose Mac hasn't confirmed it: that one came up.
                    if matches!(started, Started::Mismatch { .. }) {
                        seen[i].release_due = before.release_due;
                    }
                    seen[i].phase = Phase::Failed {
                        problem: problem.clone(),
                    };
                }
                Started::Unsupported if ours => {
                    seen[i].release_due = before.release_due;
                    leave(&mut seen, i);
                }
                _ => {}
            }
            save(&dir, &seen);
        }
        if matches!(started, Started::Up { .. }) {
            // Seen running now, so that a crash before the next look is a crash too. The same read
            // hands out its work.
            undone(&HANDED, &dir, &k);
            if let Ok(p) = b.store().get_project(&project) {
                let _ = status(&b, &stop, &p);
            }
        }
    });
}

/// Release the work that waits in `k` since Yoke started it. Everything stopped meanwhile: its
/// agents are suspended instead, and nothing goes out. Asked again while it is owed: Kitchen
/// releases one start's work once, however often it is asked.
fn hand_out(b: &KitchenBridge, stop: &Stop, project: &str, k: &KitchenRef) {
    let dir = b.store().dir();
    done_now(&HANDED, dir, k);
    // Which start this release is for: one after another crash is owed its own.
    let newest = |seen: &[Seen]| seen.iter().find(|s| s.is(k))?.starts.last().copied();
    let start = newest(&load(dir));
    let Some(id) = last_id(dir, k) else { return };
    if stop.is_stopped() {
        stop.suspend_started(k, &id);
        return;
    }
    let released = match agents_start::progress(b, project) {
        Ok(Progress::Up { attempt: None }) => true,
        Ok(Progress::Up { attempt: Some(a) }) => {
            let args = ["start-delivery", &a, "--kitchen-id", &id];
            match stop.unless_stopped_in_turn(k, || b.kitchen_call(&k.host, "", &args)) {
                Some(Ok(answer)) => serde_json::from_str::<serde_json::Value>(&answer)
                    .is_ok_and(|v| v["code"] == "released"),
                Some(Err(e)) => {
                    eprintln!("yoke: couldn't release the work of kitchen {}: {e}", k.name);
                    false
                }
                None => false,
            }
        }
        _ => false,
    };
    if released {
        let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut seen = load(dir);
        if newest(&seen) != start {
            return;
        }
        if let Some(s) = seen.iter_mut().find(|s| s.is(k)) {
            s.release_due = false;
            save(dir, &seen);
        }
    }
}

/// `k` answered its status while Yoke still owes it a release. A supervisor answers before its
/// Concierge is back, which isn't started yet; once it is, the release is asked for again.
fn owed(
    b: &Arc<KitchenBridge>,
    stop: &Arc<Stop>,
    project: &str,
    s: &Seen,
    st: &crate::bridge::KitchenStatus,
) -> Option<Down> {
    let up = st
        .sous()
        .is_some_and(|a| !matches!(a.state.as_str(), "exited" | "starting"));
    // While everything is stopped, `hand_out` suspends it, up or on its way.
    if !up && !stop.is_stopped() {
        return match &s.phase {
            Phase::Reopening { since } => {
                Some(still_starting(*since, "its Concierge didn't come back"))
            }
            Phase::Failed { problem } => Some(Down::Failed(problem.clone())),
            _ => None,
        };
    }
    let k = s.kitchen();
    if !done_within(&HANDED, b.store().dir(), &k, HAND_OUT_EVERY) {
        done_now(&HANDED, b.store().dir(), &k);
        let (b, stop, project) = (Arc::clone(b), Arc::clone(stop), project.to_string());
        crate::stop::spawn("kitchen-release", move || hand_out(&b, &stop, &project, &k));
    }
    None
}

/// `look` every `every`, on its own thread, while `hosting`. Stop doesn't end it: a start on another
/// Mac can outlive Yoke and end after Stop found those agents down, and this then suspends them.
pub fn watch(
    b: &Arc<KitchenBridge>,
    stop: &Arc<Stop>,
    every: Duration,
    hosting: impl Fn() -> bool + Send + Sync + 'static,
) -> Arc<crate::presence::PresenceLoop> {
    let (b, stop) = (Arc::clone(b), Arc::clone(stop));
    let watch = crate::presence::PresenceLoop::new(every, move || {
        if hosting() {
            look(&b, &stop);
        }
    });
    watch.start();
    watch
}

/// Read the status of each kitchen Yoke may have to start or owes a release, as a window would: one
/// that is hidden reads none. While everything is stopped, only of those it owes a release.
fn look(b: &Arc<KitchenBridge>, stop: &Arc<Stop>) {
    let projects = b.store().load_projects().ok().flatten().unwrap_or_default();
    let seen = load(b.store().dir());
    let stopped = stop.is_stopped();
    for s in seen.iter().filter(|s| {
        s.release_due || (!stopped && matches!(s.phase, Phase::Running | Phase::Reopening { .. }))
    }) {
        if let Some(p) = projects.iter().find(|p| s.is(&p.kitchen)) {
            let _ = status(b, stop, p);
        }
    }
}

/// A project's status as the window reads it: a status that answers marks its kitchen running;
/// one down is handled by `on_down`, held while everything is stopped or the stop suspended it.
pub fn status(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    project: &crate::store::Project,
) -> Result<crate::bridge::KitchenStatus, Down> {
    let read = b.status(project);
    // As saved once `status` has looked it up, so a kitchen not yet named is named here.
    let kitchen = b
        .store()
        .get_project(&project.id)
        .map_or_else(|_| project.kitchen.clone(), |p| p.kitchen);
    match read {
        Ok(st) => {
            // Asked even of one the stop calls suspended: a start that outlived Yoke brings it up
            // after the stop's pass found it down.
            let due = load(b.store().dir())
                .into_iter()
                .find(|s| s.release_due && s.is(&kitchen));
            let down = due.and_then(|s| owed(b, stop, &project.id, &s, &st));
            // A read that answers while the stop holds this swarm (one begun before its
            // suspend) doesn't make it Yoke's to reopen.
            if !stop.suspended(&kitchen) {
                if let Some(down) = down {
                    return Err(down);
                }
                seen_running(b, &kitchen, &st.kitchen_id);
            }
            Ok(st)
        }
        Err(e) => Err(on_down(b, stop, &project.id, &kitchen, e)),
    }
}

/// Reopen `s` off the caller's thread: a reopen on another Mac can take a while. It takes Stop's
/// kitchen turn and checks Stop again there, so a Stop pressed meanwhile opens nothing (`s` goes
/// back to `before` and `boot_before`, so the restart still counts after Resume), and a Stop
/// pressed while it opens waits for it, then suspends what it
/// opened. That pass waits at most the open's call timeout (30 s) and, when the open fails, one
/// listing's, as it does for Resume's own reopens.
fn reopen_later(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    s: &Seen,
    before: Phase,
    boot_before: Option<u64>,
) {
    let (b, stop, s) = (Arc::clone(b), Arc::clone(stop), s.clone());
    crate::stop::spawn("kitchen-revive", move || {
        let k = s.kitchen();
        let answer = stop.unless_stopped_in_turn(&k, || {
            eprintln!(
                "yoke: kitchen {} on {} is not open; starting it again",
                k.name, k.host
            );
            match b.reopen_kitchen(&k, s.id.as_deref()) {
                // Opened meanwhile by someone else (kitchen refuses a second open): that's the
                // outcome wanted, not a failure.
                Err(e) if running(&b.list_kitchens(&k.host), &s) => {
                    eprintln!("yoke: kitchen {} on {} runs already: {e}", k.name, k.host);
                    Ok(())
                }
                r => r,
            }
        });
        let dir = b.store().dir().to_path_buf();
        let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut seen = load(&dir);
        let Some(answer) = answer else {
            eprintln!(
                "yoke: not starting kitchen {} on {} again: everything was stopped",
                k.name, k.host
            );
            if let Some(e) = seen.iter_mut().find(|x| x.is(&k)) {
                // Only the reopen this thread was asked for: a later one's stays.
                if e.phase == s.phase {
                    e.phase = before;
                    e.boot = boot_before;
                    save(&dir, &seen);
                }
            }
            return;
        };
        if let Some(e) = seen.iter_mut().find(|x| x.is(&k)) {
            if let (Err(err), Phase::Reopening { .. }) = (&answer, &e.phase) {
                eprintln!(
                    "yoke: couldn't start kitchen {} on {} again: {err}",
                    k.name, k.host
                );
                e.phase = Phase::Failed {
                    problem: err.to_string(),
                };
                save(&dir, &seen);
            }
        }
    });
}

fn running(listed: &Result<Vec<KitchenInfo>, BridgeError>, s: &Seen) -> bool {
    listed.as_ref().is_ok_and(|l| {
        l.iter().any(|i| {
            i.running
                && match s.id.as_deref() {
                    Some(id) => i.id == id,
                    None => i.name == s.name,
                }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;
    use std::time::Instant;

    /// The rig's folder, its bridge to share with reopen threads, and its call log.
    struct Fake {
        dir: tempfile::TempDir,
        b: Arc<KitchenBridge>,
        /// The global stop, finding and suspending kitchens through `b` as the app's does.
        stop: Arc<crate::stop::Stop>,
    }

    impl Fake {
        fn path(&self, name: &str) -> std::path::PathBuf {
            self.dir.path().join(name)
        }

        fn calls(&self) -> Vec<Vec<String>> {
            fs::read_to_string(self.path("kitchen.log"))
                .unwrap_or_default()
                .split('\x1e')
                .filter(|l| !l.is_empty())
                .map(|l| {
                    l.split('\0')
                        .filter(|a| !a.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .collect()
        }

        fn opens(&self) -> usize {
            self.calls().iter().filter(|c| c[0] == "open").count()
        }

        /// The Mac restarts: tmux, and the kitchen with it, are gone, and it booted an hour later.
        fn restart(&self) {
            let _ = fs::remove_file(self.path("up"));
            self.boot_moves(3600);
        }

        /// Its boot time moves by `by` seconds, as a restart or a clock change moves it.
        fn boot_moves(&self, by: u64) {
            let was: u64 = fs::read_to_string(self.path("boot"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            fs::write(self.path("boot"), (was + by).to_string()).unwrap();
        }

        fn project(&self, host: &str) {
            self.b
                .store()
                .add_project("P", "/work/chef", kitchen(host))
                .unwrap();
        }
    }

    /// A fake kitchen `chef` (id i1) that runs while `up` exists in the rig's folder. `open`
    /// brings it up, unless `open-fails` exists; `already` makes `open` refuse as one that runs;
    /// `closed` makes it one closed, with no agents saved.
    fn fake() -> Fake {
        let rig = Rig::new();
        rig.kitchen_cases(
            r#"  status)
    root=$(dirname "$0")
    if [ -e "$root/closed" ]; then
      echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open in /work/chef" >&2; exit 1
    fi
    [ -e "$root/up" ] && exit 99
    echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1 ;;
  open)
    root=$(dirname "$0")
    if [ -e "$root/open-block" ]; then : > "$root/opening"; while [ -e "$root/open-block" ]; do sleep 0.05; done; fi
    if [ -e "$root/already" ]; then : > "$root/up"; echo "kitchen chef is already open" >&2; exit 1; fi
    if [ -e "$root/open-fails" ]; then echo "Claude is not logged in" >&2; exit 1; fi
    : > "$root/up"; exit 0 ;;
  suspend) rm -f "$(dirname "$0")/up"; exit 0 ;;
  ls)
    root=$(dirname "$0")
    if [ -e "$root/up" ]; then echo '{"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":true}]}'
    else echo '{"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":false}]}'; fi ;;"#,
        );
        let Rig { dir, bridge } = rig;
        // `sysctl -n kern.boottime` as a Mac prints it, from the boot time in `boot`; it fails
        // while `boot` is missing.
        let sysctl = dir.path().join("sysctl");
        fs::write(
            &sysctl,
            "#!/bin/sh\nroot=$(dirname \"$0\")\n[ \"$1 $2\" = \"-n kern.boottime\" ] || exit 2\necho read >> \"$root/sysctl.log\"\nb=$(cat \"$root/boot\") || exit 1\necho \"{ sec = $b, usec = 250000 } Sun Dec 20 09:00:00 2026\"\n",
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&sysctl, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(dir.path().join("boot"), "1766000000").unwrap();
        let b = Arc::new(bridge);
        SYSCTL_FOR
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(
                b.store().dir().to_path_buf(),
                sysctl.to_str().unwrap().to_string(),
            );
        let stop = Arc::new(crate::stop::Stop::load(&dir.path().join("stop")));
        stop.set_kitchens(Arc::clone(&b) as Arc<dyn crate::stop::Kitchens>);
        Fake { dir, b, stop }
    }

    /// One status read as the window makes it.
    fn read(f: &Fake, k: &KitchenRef) -> Result<(), Down> {
        let p =
            f.b.store()
                .load_projects()
                .unwrap()
                .unwrap_or_default()
                .into_iter()
                .find(|p| p.kitchen.host == k.host)
                .unwrap();
        status(&f.b, &f.stop, &p).map(drop)
    }

    fn until(what: &str, f: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !f() {
            assert!(Instant::now() < end, "timed out waiting until {what}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn phase(b: &KitchenBridge, k: &KitchenRef) -> Option<Phase> {
        load(b.store().dir())
            .into_iter()
            .find(|s| s.is(k))
            .map(|s| s.phase)
    }

    fn kitchen(host: &str) -> KitchenRef {
        KitchenRef {
            host: host.into(),
            name: "chef".into(),
        }
    }

    /// A restart ended a kitchen that was running: exactly one resume, then a normal status.
    fn restart_reopens_once(host: &str) {
        let f = fake();
        let k = kitchen(host);
        f.project(host);
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        // The Mac restarts: tmux, and the kitchen with it, are gone.
        f.restart();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        // Another read while it starts (another view, the lights) asks for no second reopen.
        let again = read(&f, &k);
        assert!(matches!(again, Ok(()) | Err(Down::Starting)), "{again:?}");
        until("the kitchen is reopened", || f.path("up").exists());
        read(&f, &k).unwrap();
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));
        assert_eq!(f.opens(), 1, "{:?}", f.calls());
        let open = f.calls().into_iter().find(|c| c[0] == "open").unwrap();
        assert_eq!(
            open,
            [
                "open",
                "--kitchen-id",
                "i1",
                "--resume",
                "--detach",
                "--no-wait"
            ]
        );
    }

    #[test]
    fn a_kitchen_a_restart_ended_is_resumed_once_then_reads_normally() {
        restart_reopens_once("local");
    }

    #[test]
    fn a_kitchen_on_another_mac_a_restart_ended_is_resumed_once_too() {
        restart_reopens_once("box");
    }

    #[test]
    fn readers_at_once_start_one_reopen() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.restart();
        let readers: Vec<_> = (0..4)
            .map(|_| {
                let (b, stop) = (Arc::clone(&f.b), Arc::clone(&f.stop));
                let p = f.b.store().load_projects().unwrap().unwrap()[0].clone();
                std::thread::spawn(move || {
                    let _ = status(&b, &stop, &p);
                })
            })
            .collect();
        readers.into_iter().for_each(|r| r.join().unwrap());
        until("the kitchen is reopened", || f.path("up").exists());
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 1, "{:?}", f.calls());
    }

    #[test]
    fn a_kitchen_someone_else_opened_meanwhile_counts_as_reopened() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.restart();
        fs::write(f.path("already"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the kitchen runs", || f.path("up").exists());
        std::thread::sleep(Duration::from_millis(300));
        assert!(matches!(phase(&f.b, &k), Some(Phase::Reopening { .. })));
        read(&f, &k).unwrap();
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));
    }

    #[test]
    fn a_stopped_suspended_or_closed_kitchen_is_left_alone() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();

        // Everything stopped: the stop suspends it, and it stays down until Resume.
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        assert!(!f.path("up").exists(), "the stop suspended it");
        for _ in 0..3 {
            assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
        // Resume reopens it (its own path, once), and nothing else asks again.
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        until("Resume reopens it", || read(&f, &k).is_ok());
        assert_eq!(f.opens(), 1, "{:?}", f.calls());
        // Nothing holds it once resumed: the read that answers records it running again.
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));

        // Suspended by Yoke on another path (another Mac's Stop, the node): never reopened, even
        // with nothing stopped.
        f.b.suspend_kitchen("local", "i1").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));

        // Closed: kitchen's hint is a plain `open`, so its agents are gone.
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        fs::remove_file(f.path("up")).unwrap();
        fs::write(f.path("closed"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Error(_))));
        fs::remove_file(f.path("closed")).unwrap();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 1, "only Resume's: {:?}", f.calls());
    }

    #[test]
    fn a_kitchen_the_stop_never_reached_stays_down_while_stopped() {
        // Everything is stopped, but the stop couldn't reach this kitchen (its Mac was asleep),
        // so Yoke still remembers it running; then a restart ends it.
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        let unreached = Arc::new(crate::stop::Stop::load(&f.path("other-stop")));
        unreached.stop("key");
        f.restart();
        let p = f.b.store().load_projects().unwrap().unwrap()[0].clone();
        for _ in 0..3 {
            assert!(matches!(
                status(&f.b, &unreached, &p),
                Err(Down::NotRunning(_))
            ));
        }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
        // Once nothing is stopped, the outage is one to start again.
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
    }

    #[test]
    fn suspends_in_terminal_stay_suspended_every_time() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        for _ in 0..2 {
            fs::write(f.path("up"), "").unwrap();
            read(&f, &k).unwrap();
            // `kitchen suspend` in Terminal: down, and the Mac didn't restart.
            fs::remove_file(f.path("up")).unwrap();
            for _ in 0..3 {
                assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
            }
        }
        // Nor does a restart afterwards bring back one that went down before it.
        f.restart();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    #[test]
    fn a_clock_change_is_not_a_restart() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        fs::remove_file(f.path("up")).unwrap();
        // The clock was set a minute and a half forward: the boot time moves by as much.
        f.boot_moves(90);
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    #[test]
    fn a_boot_time_that_cant_be_read_reopens_nothing() {
        let f = fake();
        let k = kitchen("box");
        f.project("box");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.restart();
        fs::remove_file(f.path("boot")).unwrap();
        for _ in 0..3 {
            assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    #[test]
    fn a_read_that_raced_the_stops_suspend_doesnt_reopen_it_after_a_restart() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        f.stop.wait_for_reopens();
        assert!(!f.path("up").exists(), "the stop suspended it");
        // A status read begun before the suspend answers after it: running, as it was.
        seen_running(&f.b, &k, "i1");
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));
        // The Mac restarts while everything is stopped; Yoke reads its status meanwhile.
        f.restart();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        assert_eq!(
            phase(&f.b, &k),
            None,
            "the stop holds it, so Yoke forgets it"
        );
    }

    #[test]
    fn a_read_answering_while_the_stop_holds_the_swarm_doesnt_record_it() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        f.stop.wait_for_reopens();
        // The swarm answers once more after the suspend (a read begun before it).
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        assert_eq!(phase(&f.b, &k), None);
    }

    #[test]
    fn a_swarm_reopened_after_a_restart_is_recorded_with_the_boot_it_came_back_on() {
        // After the reopen, a suspend in Terminal is no restart since Yoke saw it running.
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.restart();
        // Yoke's own reopen: down, read as a restart.
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the kitchen is reopened", || f.path("up").exists());
        read(&f, &k).unwrap();
        assert_eq!(
            load(f.b.store().dir())[0].boot,
            Some(1766003600),
            "recorded with the boot it came back on"
        );
        fs::remove_file(f.path("up")).unwrap();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 1, "{:?}", f.calls());
    }

    #[test]
    fn a_swarm_first_seen_after_a_restart_is_recorded_with_a_fresh_boot() {
        // Yoke read this Mac's boot time for one swarm; the Mac restarted; another swarm there is
        // seen for the first time. Recorded with the boot kept from before the restart, its next
        // suspend in Terminal would look like a restart.
        let f = fake();
        seen_running(&f.b, &kitchen("local"), "i1");
        f.boot_moves(3600);
        let docs = KitchenRef {
            host: "local".into(),
            name: "docs".into(),
        };
        seen_running(&f.b, &docs, "i2");
        let seen = load(f.b.store().dir());
        let boot = |name: &str| seen.iter().find(|s| s.name == name).unwrap().boot;
        assert_eq!(boot("chef"), Some(1766000000));
        assert_eq!(boot("docs"), Some(1766003600));
    }

    #[test]
    fn a_failed_boot_read_isnt_asked_again_each_poll_and_never_keeps_an_old_boot() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        assert_eq!(load(f.b.store().dir())[0].boot, Some(1766000000));
        // The Mac restarts; its boot time can't be read when Yoke finds the swarm down.
        f.restart();
        fs::remove_file(f.path("boot")).unwrap();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        // Someone opens it; Yoke sees it running. Recorded with no boot time, not the old one,
        // so its next suspend can't look like a restart.
        fs::write(f.path("up"), "").unwrap();
        let reads = || {
            fs::read_to_string(f.path("sysctl.log"))
                .unwrap_or_default()
                .lines()
                .count()
        };
        // Its first read records it anew, so it reads the boot time fresh; that fails too.
        read(&f, &k).unwrap();
        assert_eq!(load(f.b.store().dir())[0].boot, None);
        let before = reads();
        for _ in 0..3 {
            read(&f, &k).unwrap();
        }
        assert_eq!(
            reads(),
            before,
            "a failed read isn't asked again on each poll"
        );
        fs::remove_file(f.path("up")).unwrap();
        fs::write(f.path("boot"), "1766003600").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    #[test]
    fn a_kitchen_yoke_suspended_stays_down_after_a_restart() {
        // Stop suspends it (and forgets it), the Mac restarts, and Resume leaves it out: it
        // stays down.
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.b.suspend_kitchen("local", "i1").unwrap();
        f.restart();
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    #[test]
    fn reads_the_seconds_of_kern_boottime() {
        assert_eq!(
            parse_boot("{ sec = 1766271234, usec = 123456 } Sun Dec 20 21:47:14 2026\n"),
            Some(1766271234)
        );
        assert_eq!(parse_boot("sysctl: unknown oid 'kern.boottime'"), None);
        assert_eq!(parse_boot(""), None);
    }

    #[test]
    fn a_kitchen_never_seen_running_is_left_alone() {
        // Down when Yoke first looked (it was suspended or stopped before): not Yoke's to start.
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    /// A swarm whose terminal closed: down with its agents saved, and its Mac didn't restart.
    fn closed_terminal(host: &str) -> (Fake, KitchenRef) {
        let f = fake();
        let k = kitchen(host);
        f.project(host);
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        fs::remove_file(f.path("up")).unwrap();
        (f, k)
    }

    #[test]
    fn a_swarm_that_stays_down_with_its_agents_saved_reads_as_not_running() {
        for host in ["local", "box"] {
            let (f, k) = closed_terminal(host);
            // The read that finds it down, and each one after Yoke forgot it.
            for _ in 0..3 {
                let down = read(&f, &k);
                assert!(
                    matches!(&down, Err(Down::NotRunning(why)) if why.contains("is not open")),
                    "{down:?}"
                );
            }
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(f.opens(), 0, "{:?}", f.calls());
        }
    }

    #[test]
    fn a_swarm_that_was_down_before_a_stop_still_reads_as_not_running() {
        let (f, k) = closed_terminal("local");
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
    }

    #[test]
    fn a_swarm_closed_with_no_agents_saved_shows_kitchens_error() {
        let (f, k) = closed_terminal("local");
        fs::write(f.path("closed"), "").unwrap();
        for _ in 0..2 {
            assert!(matches!(read(&f, &k), Err(Down::Error(_))));
        }
    }

    #[test]
    fn a_failed_resume_says_so_and_is_asked_once() {
        for host in ["local", "box"] {
            let f = fake();
            let k = kitchen(host);
            f.project(host);
            fs::write(f.path("up"), "").unwrap();
            read(&f, &k).unwrap();
            f.restart();
            fs::write(f.path("open-fails"), "").unwrap();
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("the reopen fails", || {
                matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
            });
            // Once per outage: later reads show the failure and ask kitchen nothing more.
            for _ in 0..3 {
                match read(&f, &k) {
                    Err(Down::Failed(why)) => {
                        assert!(why.contains("Claude is not logged in"), "{why}")
                    }
                    other => panic!("{host}: {other:?}"),
                }
            }
            assert_eq!(f.opens(), 1, "{host}: {:?}", f.calls());
        }
    }

    #[test]
    fn a_stop_pressed_after_the_decision_opens_nothing() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.restart();
        // Another kitchen job holds the turn, so the reopen waits between the decision and
        // the open; Stop is pressed then.
        let turn = f.stop.hold_kitchen_turn();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        std::thread::sleep(Duration::from_millis(300));
        f.stop.stop("key");
        drop(turn);
        f.stop.wait_for_reopens();
        until("the stop settles", || f.stop.state().settled);
        std::thread::sleep(Duration::from_millis(300));
        f.stop.wait_for_reopens();
        assert_eq!(f.opens(), 0, "{:?}", f.calls());
        assert!(!f.path("up").exists());
        // It goes back to what it was, so nothing shows it starting while stopped, with its boot
        // time from before the restart, so once resumed the restart still counts and the swarm is
        // started again.
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));
        assert_eq!(load(f.b.store().dir())[0].boot, Some(1766000000));
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
    }

    #[test]
    fn a_stop_pressed_while_it_opens_waits_then_suspends_it() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        f.restart();
        fs::write(f.path("open-block"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the open is under way", || f.path("opening").exists());
        f.stop.stop("key");
        std::thread::sleep(Duration::from_millis(300));
        let suspends = || f.calls().iter().filter(|c| c[0] == "suspend").count();
        assert_eq!(
            suspends(),
            0,
            "the stop's pass waits for the open: {:?}",
            f.calls()
        );
        fs::remove_file(f.path("open-block")).unwrap();
        until("the stop suspends what was opened", || {
            f.stop.state().settled && suspends() == 1
        });
        f.stop.wait_for_reopens();
        assert!(!f.path("up").exists(), "{:?}", f.calls());
        assert_eq!(f.opens(), 1);
        // Suspended by the stop: forgotten, so it waits for Resume.
        assert_eq!(phase(&f.b, &k), None);
    }

    #[test]
    fn a_suspend_that_fails_still_forgets_the_kitchen() {
        // It may have suspended before failing to answer: never Yoke's to start again by itself.
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        fs::write(
            f.path("kitchen-hook"),
            "case \"$1\" in\n  suspend) rm -f \"$(dirname \"$0\")/up\"; echo timed out >&2; exit 1 ;;\n  *) exit 99 ;;\nesac\n",
        )
        .unwrap();
        assert!(f.b.suspend_kitchen("local", "i1").is_err());
        assert_eq!(phase(&f.b, &k), None);
    }

    #[test]
    fn a_kitchen_named_by_its_id_is_the_one_remembered_and_forgotten() {
        let f = fake();
        let dir = f.b.store().dir();
        let by_id = KitchenRef {
            host: "local".into(),
            name: "i1".into(),
        };
        let other = KitchenRef {
            host: "local".into(),
            name: "docs".into(),
        };
        seen_running(&f.b, &kitchen("local"), "i1");
        seen_running(&f.b, &other, "i2");
        assert_eq!(phase(&f.b, &by_id), Some(Phase::Running));
        forget(dir, "local", "i1");
        assert_eq!(phase(&f.b, &by_id), None);
        assert_eq!(phase(&f.b, &kitchen("local")), None);
        assert_eq!(phase(&f.b, &other), Some(Phase::Running));
    }

    #[test]
    fn a_reopen_that_never_comes_up_fails_after_a_while() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        // Saved before a relaunch: asked to reopen long ago, still down.
        let mut seen = load(f.b.store().dir());
        seen[0].phase = Phase::Reopening {
            since: now_ms() - STARTING_FOR.as_millis() as u64 - 1,
        };
        save(f.b.store().dir(), &seen);
        fs::remove_file(f.path("up")).unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Failed(_))));
        assert_eq!(f.opens(), 0);
    }

    #[test]
    fn only_kitchens_not_open_message_counts() {
        let resume = BridgeError::Failed("kitchen status on local: ERR_KITCHEN supervisor unavailable: kitchen yoke is not open; run kitchen open --resume in /x".into());
        let closed = BridgeError::Failed("kitchen status on local: ERR_KITCHEN supervisor unavailable: kitchen yoke is not open; run kitchen open in /x".into());
        assert_eq!(not_open(&resume), Some(true));
        assert_eq!(not_open(&closed), Some(false));
        assert_eq!(
            not_open(&BridgeError::Unreachable(
                "box: is not open; run kitchen open --resume".into()
            )),
            None
        );
        assert_eq!(
            not_open(&BridgeError::Failed(
                "supervisor unavailable: os error 35".into()
            )),
            None
        );
    }

    /// A Kitchen that has `resume-only` and says how a kitchen went down. `up` is a lead that runs,
    /// `sup` the supervisor's id, `lifecycle` what was last asked for, and `waiting` the attempt
    /// whose release it waits for. `alone` is a supervisor up without its lead, `block` keeps a
    /// start from ending, `refuse` makes it answer that code, `lose` fails the next releases.
    const MODERN: &str = r#"  status)
    root=$(dirname "$0")
    if [ ! -e "$root/up" ] && [ ! -e "$root/alone" ]; then
      echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1
    fi
    up=false; state=exited; [ -e "$root/up" ] && up=true && state=idle
    waits=null; [ -e "$root/waiting" ] && waits='"a1"'
    case "$*" in
      *--full*) echo "{\"agents\":[{\"agent\":{\"name\":\"sous\",\"ready\":true},\"alive\":$up}],\"delivery\":{\"awaiting_release\":$waits}}" ;;
      *) echo "{\"kitchen_id\":\"i1\",\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"$state\"}]}" ;;
    esac; exit 0 ;;
  resume-only)
    root=$(dirname "$0"); : > "$root/starting"
    while [ -e "$root/block" ]; do sleep 0.05; done
    if [ -e "$root/refuse" ]; then echo "{\"code\":\"$(cat "$root/refuse")\",\"text\":\"Claude is signed out.\"}"; exit 0; fi
    echo "$(cat "$root/sup")+" > "$root/sup"; echo running > "$root/lifecycle"; : > "$root/waiting"; : > "$root/up"
    echo '{"code":"resumed","text":"t","attempt":"a1"}'; exit 0 ;;
  start-delivery)
    root=$(dirname "$0")
    if [ -e "$root/lose" ]; then echo "Connection closed" >&2; exit 1; fi
    rm -f "$root/waiting"; echo "$2" >> "$root/delivered"; echo '{"code":"released"}'; exit 0 ;;
  suspend) root=$(dirname "$0"); rm -f "$root/up" "$root/alone"; echo suspended > "$root/lifecycle"; exit 0 ;;
  ls)
    root=$(dirname "$0"); up=false; { [ -e "$root/up" ] || [ -e "$root/alone" ]; } && up=true
    if [ -e "$root/no-ls" ]; then echo "Connection closed" >&2; exit 1; fi
    alive=$up; [ -e "$root/survives" ] && alive=true
    can=true; [ -e "$root/cant" ] && can=false
    ops='"resume-only","start-delivery"'; [ -e "$root/old-kitchen" ] && ops='"open"'
    echo "{\"operations\":[$ops],\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up,\"lifecycle\":\"$(cat "$root/lifecycle")\",\"resumable\":$can,\"supervisor\":{\"id\":\"$(cat "$root/sup")\",\"alive\":$alive}}]}"; exit 0 ;;"#;

    impl Fake {
        fn set(&self, file: &str, text: &str) {
            fs::write(self.path(file), text).unwrap();
        }
        fn unset(&self, file: &str) {
            fs::remove_file(self.path(file)).unwrap();
        }
        fn asked(&self, command: &str) -> usize {
            self.calls().iter().filter(|c| c[0] == command).count()
        }
        /// Its supervisor and agents are gone, and nobody asked for that.
        fn crash(&self) {
            self.unset("up");
        }
        /// Yoke quits and is opened again: it knows only what it saved.
        fn relaunch(&self) {
            let dir = self.b.store().dir();
            CACHE.lock().unwrap().as_mut().unwrap().remove(dir);
            for times in [&LOOKED, &HANDED] {
                if let Some(t) = times.lock().unwrap().as_mut() {
                    t.retain(|key, _| key.0 != dir);
                }
            }
        }
        fn seen(&self) -> Seen {
            load(self.b.store().dir()).remove(0)
        }
        /// It crashed, was started, and its work was released.
        fn comes_back(&self, k: &KitchenRef) {
            assert!(matches!(read(self, k), Err(Down::Starting)));
            until("its work is released", || !self.seen().release_due);
            read(self, k).unwrap();
            assert_eq!(self.seen().phase, Phase::Running);
        }
        fn stays_down(&self, k: &KitchenRef, why: &str) {
            let starts = self.asked("resume-only");
            for _ in 0..2 {
                let down = read(self, k);
                assert!(matches!(down, Err(Down::NotRunning(_))), "{why}: {down:?}");
            }
            std::thread::sleep(Duration::from_millis(200));
            assert_eq!(self.asked("resume-only"), starts, "{why}");
        }
    }

    /// Project P's kitchen on `host`, which Yoke has just seen running on a `MODERN` Kitchen.
    fn modern(host: &str) -> (Fake, KitchenRef) {
        let f = fake();
        let hook = format!("case \"$1\" in\n{MODERN}\n  *) exit 99 ;;\nesac\n");
        f.set("kitchen-hook", &hook);
        // Not a Mac, so a start over ssh needs no desktop session here.
        f.set("uname", "#!/bin/sh\necho Linux\n");
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(f.path("uname"), fs::Permissions::from_mode(0o755)).unwrap();
        for (file, text) in [("up", ""), ("sup", "s1"), ("lifecycle", "running")] {
            f.set(file, text);
        }
        f.project(host);
        let k = kitchen(host);
        read(&f, &k).unwrap();
        (f, k)
    }

    #[test]
    fn a_crashed_kitchen_is_brought_back_once_and_then_handed_its_work() {
        for host in ["local", "box"] {
            let (f, k) = modern(host);
            f.crash();
            f.set("block", "");
            std::thread::scope(|s| {
                (0..4).for_each(|_| drop(s.spawn(|| read(&f, &k))));
            });
            until("the start is under way", || f.path("starting").exists());
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            assert_eq!(f.asked("start-delivery"), 0, "nothing goes out before");
            f.unset("block");
            until("its work is released", || !f.seen().release_due);
            read(&f, &k).unwrap();
            assert_eq!(f.seen().phase, Phase::Running);
            assert_eq!(f.asked("resume-only"), 1, "{host}");
            assert_eq!(fs::read_to_string(f.path("delivered")).unwrap(), "a1\n");
            assert_eq!(f.opens(), 0, "never `open`, which can replace an agent");
            let project = f.b.store().load_projects().unwrap().unwrap()[0].id.clone();
            let log = crate::audit::read(f.b.store().dir(), &project).unwrap();
            let log: Vec<_> = log.entries.iter().map(|e| e.action.as_str()).collect();
            assert_eq!(
                log,
                [
                    "Starting this project's agents again after they crashed. Stop suspends them.",
                    "The agents are back after a crash. Stop suspends them."
                ]
            );
        }
    }

    #[test]
    fn one_that_did_not_crash_or_cannot_be_told_stays_down() {
        for (file, text) in [
            ("lifecycle", "suspended"),
            ("lifecycle", "closed"),
            ("lifecycle", "unknown"),
            ("sup", "s2"),
            ("survives", ""),
            ("cant", ""),
            ("old-kitchen", ""),
        ] {
            let (f, k) = modern("local");
            f.set(file, text);
            f.crash();
            f.stays_down(&k, &format!("{file} {text}"));
        }
        let f = modern("local").0;
        forget(f.b.store().dir(), "local", "i1");
        f.crash();
        f.stays_down(&kitchen("local"), "never seen running");
    }

    #[test]
    fn three_crashes_in_fifteen_minutes_give_two_starts_even_across_a_quit() {
        let (f, k) = modern("local");
        for _ in 0..2 {
            f.crash();
            f.relaunch();
            f.comes_back(&k);
        }
        f.crash();
        f.relaunch();
        f.stays_down(&k, "a third crash");
        // A person starts it, and Yoke suspends it once: neither gives more starts.
        f.set("up", "");
        read(&f, &k).unwrap();
        f.b.suspend_kitchen("local", "i1").unwrap();
        f.set("lifecycle", "running");
        f.set("up", "");
        read(&f, &k).unwrap();
        f.crash();
        f.relaunch();
        f.stays_down(&k, "a crash after a person's start");
        assert_eq!(f.asked("resume-only"), 2);
        // Fifteen minutes later it is started again.
        f.set("up", "");
        read(&f, &k).unwrap();
        let mut seen = load(f.b.store().dir());
        seen[0].starts.iter_mut().for_each(|at| *at -= 15 * 60_000);
        save(f.b.store().dir(), &seen);
        f.crash();
        f.comes_back(&k);
        assert_eq!(f.asked("resume-only"), 3);
    }

    #[test]
    fn a_mac_that_cannot_be_asked_what_happened_is_asked_again() {
        let (f, k) = modern("box");
        f.crash();
        f.set("no-ls", "");
        f.stays_down(&k, "nobody knows yet");
        f.unset("no-ls");
        f.comes_back(&k);
    }

    #[test]
    fn a_supervisor_that_cannot_be_read_again_is_still_the_one_known() {
        let (f, k) = modern("local");
        f.relaunch();
        f.set("no-ls", "");
        read(&f, &k).unwrap();
        f.unset("no-ls");
        f.crash();
        f.comes_back(&k);
    }

    #[test]
    fn a_supervisor_not_known_yet_is_asked_for_until_it_is() {
        let (f, k) = modern("local");
        f.b.suspend_kitchen("local", "i1").unwrap();
        f.set("lifecycle", "running");
        f.set("up", "");
        f.set("no-ls", "");
        read(&f, &k).unwrap();
        assert_eq!(f.seen().supervisor, None);
        f.unset("no-ls");
        read(&f, &k).unwrap();
        f.crash();
        f.comes_back(&k);
    }

    #[test]
    fn a_crash_right_after_a_restart_is_seen_as_one() {
        let (f, k) = modern("local");
        f.crash();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        // No status is read from here on until it has crashed again.
        until("it is seen running", || f.seen().phase == Phase::Running);
        f.crash();
        f.comes_back(&k);
        assert_eq!(f.asked("resume-only"), 2);
    }

    #[test]
    fn a_crash_before_a_stop_is_started_after_resume_and_a_suspend_is_not() {
        for crashed in [true, false] {
            let (f, k) = modern("local");
            if crashed {
                f.crash();
            }
            f.stop.stop_and_wait("key", Duration::from_secs(20));
            if !crashed {
                // A read that raced the suspend remembers it as running.
                f.set("up", "");
                seen_running(&f.b, &k, "i1");
                f.crash();
            }
            f.stays_down(&k, "everything is stopped");
            // Resume's own `open` brings nothing up here, so only a crash restart could.
            f.stop.resume(&[]).unwrap();
            f.stop.wait_for_reopens();
            if crashed {
                f.comes_back(&k);
            } else {
                f.stays_down(&k, "the stop suspended it");
            }
        }
    }

    #[test]
    fn a_connection_lost_before_the_start_does_not_count_as_one() {
        let (f, k) = modern("box");
        f.crash();
        // The connection goes once Yoke has seen the crash, as the start begins.
        let real = fs::read_to_string(f.path("ssh")).unwrap();
        f.set("ssh-real", &real);
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(f.path("ssh-real"), fs::Permissions::from_mode(0o755)).unwrap();
        f.set(
            "ssh",
            "#!/bin/sh\nroot=$(dirname \"$0\")\n[ -e \"$root/offline\" ] && { echo 'ssh: connect to host box: timed out' >&2; exit 255; }\nexec \"$root/ssh-real\" \"$@\"\n",
        );
        let before = f.seen();
        let mut after = before.clone();
        after.phase = Phase::Reopening { since: now_ms() };
        (after.starts, after.release_due) = (vec![now_ms()], true);
        save(f.b.store().dir(), &[after.clone()]);
        f.set("offline", "");
        let project = f.b.store().load_projects().unwrap().unwrap()[0].id.clone();
        start_later(&f.b, &f.stop, &project, after, before.clone());
        until("it is as it was", || f.seen() == before);
        f.unset("offline");
        f.comes_back(&k);
    }

    #[test]
    fn a_start_that_cannot_be_saved_is_not_made() {
        let (f, k) = modern("local");
        let file = f.b.store().dir().join(FILE);
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        f.crash();
        f.stays_down(&k, "unsaved");
    }

    #[test]
    fn a_release_that_was_lost_is_asked_for_again_even_after_a_quit() {
        let (f, k) = modern("box");
        f.set("lose", "");
        f.crash();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the release is tried", || f.asked("start-delivery") == 1);
        until("it is seen running", || f.seen().phase == Phase::Running);
        read(&f, &k).unwrap();
        assert!(f.seen().release_due);
        f.unset("lose");
        f.relaunch();
        read(&f, &k).unwrap();
        until("its work is released", || !f.seen().release_due);
        assert_eq!(fs::read_to_string(f.path("delivered")).unwrap(), "a1\n");
        assert_eq!(f.asked("resume-only"), 1);
    }

    #[test]
    fn a_stop_during_the_start_ends_suspended_with_nothing_handed_out() {
        // While Yoke runs, or after it quit, with the Concierge back over there or not yet.
        for (quit, back) in [(false, "up"), (true, "up"), (true, "alone")] {
            let (f, k) = modern("box");
            f.crash();
            if quit {
                // Yoke quit during the start, which went on over there, and Stop was pressed.
                let mut seen = load(f.b.store().dir());
                seen[0].phase = Phase::Reopening { since: now_ms() };
                seen[0].release_due = true;
                save(f.b.store().dir(), &seen);
                f.relaunch();
                f.stop.stop_and_wait("key", Duration::from_secs(20));
                f.set(back, "");
                f.set("waiting", "");
                // The window is hidden, so only the app's own watch can notice.
                let watch = watch(&f.b, &f.stop, Duration::from_millis(100), || true);
                until("it is suspended", || !f.path(back).exists());
                crate::stop::Halt::halt(watch.as_ref());
                crate::stop::Halt::settle(watch.as_ref());
            } else {
                f.set("block", "");
                assert!(matches!(read(&f, &k), Err(Down::Starting)));
                until("the start is under way", || f.path("starting").exists());
                f.stop.stop_and_wait("key", Duration::from_secs(20));
                f.unset("block");
            }
            until("it is suspended", || {
                f.asked("suspend") > 0 && !f.path(back).exists() && f.stop.suspended(&k)
            });
            assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
            assert_eq!(f.asked("start-delivery"), 0, "quit {quit}");
            // The work still waits for that release, so Resume's agents get it.
            assert!(f.seen().release_due);
            f.set("up", "");
            f.stop.resume(&[]).unwrap();
            f.stop.wait_for_reopens();
            f.relaunch();
            read(&f, &k).unwrap();
            until("its work is released", || !f.seen().release_due);
            assert_eq!(f.asked("start-delivery"), 1);
        }
    }

    #[test]
    fn a_supervisor_without_its_concierge_is_not_started_yet() {
        let (f, k) = modern("local");
        f.crash();
        f.set("block", "");
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        f.set("alone", "");
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        let mut seen = load(f.b.store().dir());
        seen[0].phase = Phase::Reopening {
            since: now_ms() - STARTING_FOR.as_millis() as u64 - 1,
        };
        save(f.b.store().dir(), &seen);
        assert!(matches!(read(&f, &k), Err(Down::Failed(_))));
        f.unset("block");
        until("its work is released", || !f.seen().release_due);
        read(&f, &k).unwrap();
        assert_eq!(f.seen().phase, Phase::Running);
    }

    #[test]
    fn a_refused_start_says_why_and_is_not_tried_again() {
        let (f, k) = modern("local");
        f.set("refuse", "not_signed_in");
        f.crash();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("it is refused", || {
            matches!(f.seen().phase, Phase::Failed { .. })
        });
        for _ in 0..2 {
            let down = read(&f, &k);
            assert!(
                matches!(&down, Err(Down::Failed(why)) if why == "Claude is signed out."),
                "{down:?}"
            );
        }
        assert_eq!(f.asked("resume-only"), 1);
        assert!(!f.seen().release_due);
        // One someone suspended meanwhile is down on purpose, not a failure.
        let (f, k) = modern("local");
        f.set("refuse", "suspended");
        f.crash();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("it is left", || f.seen().phase == Phase::Left);
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
    }

    #[test]
    fn a_crash_is_noticed_with_no_window_reading_the_status() {
        let (f, _) = modern("local");
        f.crash();
        look(&f.b, &f.stop);
        until("its work is released", || !f.seen().release_due);
        look(&f.b, &f.stop);
        assert_eq!(f.seen().phase, Phase::Running);
        // One that stays down isn't read each time.
        f.b.suspend_kitchen("local", "i1").unwrap();
        let reads = f.asked("status");
        look(&f.b, &f.stop);
        assert_eq!(f.asked("status"), reads);
        // Nor, while everything is stopped, is one that runs and waits for nothing.
        f.set("lifecycle", "running");
        f.set("up", "");
        seen_running(&f.b, &kitchen("local"), "i1");
        let mut seen = load(f.b.store().dir());
        seen[0].release_due = false;
        save(f.b.store().dir(), &seen);
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        seen_running(&f.b, &kitchen("local"), "i1");
        let reads = f.asked("status");
        look(&f.b, &f.stop);
        assert_eq!(f.asked("status"), reads);
    }
}
