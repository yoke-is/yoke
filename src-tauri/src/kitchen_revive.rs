//! Brings back a project's kitchen that a Mac restart ended: tmux ends, every kitchen's
//! supervisor with it, and nothing starts them again.
//!
//! Kitchen can't say how a kitchen went down: `kitchen status` on one the person suspended and on
//! one whose tmux ended both fail with "is not open; run kitchen open --resume", and `kitchen ls`
//! lists both as not running. Only a closed kitchen differs (its agents are gone, so the hint is a
//! plain `kitchen open`). So Yoke goes by restarts: it remembers, in `kitchens-seen.json`, each
//! kitchen it saw running and when the Mac running it last booted (`kern.boottime`), and reopens
//! a remembered kitchen it finds "not open" only when that Mac has booted since. It reopens it
//! once, on whichever Mac runs it, the way Resume does: with `agents_start::bring_back`, which
//! brings the same agents back, with `open --resume` on a Kitchen without `resume-only`. A kitchen that
//! went down with no restart (a `kitchen suspend` in Terminal) stays down and is forgotten, so a
//! later restart doesn't bring it back either; so does one when the boot time can't be read,
//! unless it crashed.
//!
//! A crash is what `kitchen ls` can show on a Kitchen that has `resume-only`: the kitchen was last
//! asked to run, and the supervisor Yoke saw running it is gone (`crashed`). That one is started
//! with `agents_start`, at most `STARTS` times in `STARTS_IN`. Its waiting work goes out only once
//! Yoke releases it (`hand_out`), which it still owes after a lost connection or a quit.
//!
//! A boot time that moved by less than `RESTART_GAP` is a clock change, not a restart. Yoke forgets
//! a kitchen when it suspends one itself (Stop), so Stop, a restart, then a Resume that leaves that
//! project unticked keeps it down.
//!
//! A busy Mac can be too slow for a reopen. One that timed out is asked again after each of
//! `RETRY_AFTER`. Its supervisor may come up late, with nobody left to start its agents: a kitchen
//! that answers with every saved agent exited isn't running, and is reopened too, unless Yoke saw
//! its agents run since that Mac booted (`agents_gone`). Any other failure stays until the kitchen
//! is seen running or Yoke is opened again, which asks once more (`ask_again`). Start agents is
//! offered where that Kitchen can do it safely. The file is read once per run and kept in memory
//! after, so an edit to it while Yoke runs is overwritten.

use crate::bridge::{BridgeError, KitchenBridge};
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

/// How long a restart's reopen goes on asking a Mac that doesn't answer what its Kitchen can do.
const ASK_FOR: Duration = Duration::from_secs(60);
/// The seconds before each further try of a reopen that timed out.
const RETRY_AFTER: [u64; 10] = [10, 20, 40, 80, 160, 160, 160, 160, 160, 160];

/// How long `wait_until_up` gives a kitchen that reads as down to answer.
const COMING_UP: Duration = Duration::from_secs(10);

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

/// The kitchens this run has asked to start, by (app folder, host, name). What an earlier run left
/// unfinished or failed is asked once more.
static ASKED: Times = Mutex::new(None);

/// Whether an earlier run of Yoke left the start of `s` unfinished or failed. Not after a crash in
/// the last `STARTS_IN`: that would be one start more than `STARTS`.
fn ask_again(dir: &Path, s: &Seen) -> bool {
    let mut starts = s.starts.clone();
    drop_old(&mut starts);
    starts.is_empty() && !done_within(&ASKED, dir, &s.kitchen(), Duration::MAX)
}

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
    /// Yoke saw its agents run, not only its supervisor; false in a file from before this was kept.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    agents_ran: bool,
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
    /// A `newer` Kitchen than that Mac's saved or runs its agents, or an older one still runs them:
    /// kitchen's own words.
    Version { newer: bool, said: String },
}

/// Whether kitchen's words are an older supervisor's refusal, for which it has no code.
pub fn supervisor_is_older(said: &str) -> bool {
    said.contains("UNSUPPORTED: this kitchen's supervisor") && said.contains("runs an older build")
        || said.contains("UNSUPPORTED: this kitchen doesn't know the request op")
}

/// `k`, which kitchen's words `said` call closed, when it may not be: they are the same for agents
/// saved in a format it can't read. `kitchen ls` lists no closed kitchen, and gives the formats
/// unless it is too old to. None for one with nothing saved.
fn unread(b: &KitchenBridge, k: &KitchenRef, said: &str) -> Option<Down> {
    let Ok(ls) = b.kitchen_call(&k.host, "", &["ls"]) else {
        return Some(Down::NotRunning(said.into()));
    };
    let ls: serde_json::Value = serde_json::from_str(&ls).ok()?;
    let id = last_id(b.store().dir(), k).unwrap_or_else(|| k.name.clone());
    let mut listed = ls["kitchens"].as_array()?.iter();
    let kitchen = listed.find(|x| x["id"] == *id || x["name"] == *id)?;
    let Some(reads) = ls["formats"]["state"].as_u64() else {
        return Some(Down::NotRunning(said.into()));
    };
    let saved = kitchen["state_format"].as_u64()?;
    let said = format!("{said} (saved in format {saved}; this Kitchen reads up to {reads})");
    (saved > reads).then_some(Down::Version { newer: true, said })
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

/// `k` answered its status as kitchen `id`, with agents: it runs, and a later outage after its Mac
/// restarts is one to reopen.
pub fn seen_running(b: &KitchenBridge, k: &KitchenRef, id: &str) {
    if !k.is_named() {
        return;
    }
    let dir = b.store().dir();
    if !id.is_empty() {
        if let Err(e) = keep_id(dir, k, id) {
            eprintln!("yoke: could not save the kitchen identity: {e}");
        }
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
                && s.agents_ran
                && s.id == id
                && s.supervisor == supervisor
                && (booted.is_none() || s.boot == booted) =>
        {
            return;
        }
        Some(s) => {
            s.phase = Phase::Running;
            s.agents_ran = true;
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
            agents_ran: true,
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

/// Save a listed kitchen's identity without recording it as running.
pub(crate) fn keep_id(dir: &Path, k: &KitchenRef, id: &str) -> std::io::Result<()> {
    with_ids(dir, |ids| {
        if ids
            .get(&k.host)
            .and_then(|names| names.get(&k.name))
            .is_some_and(|kept| kept == id)
        {
            return Ok(());
        }
        let mut next = ids.clone();
        next.entry(k.host.clone())
            .or_default()
            .insert(k.name.clone(), id.into());
        crate::store::write_json(&dir.join(IDS_FILE), &next)?;
        *ids = next;
        Ok(())
    })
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
        let said = e.to_string();
        let newer = said.contains("UNSUPPORTED: supervisor response uses");
        if newer || supervisor_is_older(&said) {
            return Down::Version { newer, said };
        }
        return Down::Error(e);
    };
    let unread = (!saved).then(|| unread(b, k, &e.to_string())).flatten();
    // Read outside the lock (on another Mac it takes a while), and only for an outage that may be
    // one to reopen.
    let remembered = load(&dir).into_iter().find(|s| s.is(k));
    if !held && crate::agents_start::under_way(b, k) {
        // Resume's own start, or a person's, before its supervisor answers.
        return Down::Starting;
    }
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
            unread.unwrap_or(Down::Error(e))
        };
    };
    if !saved {
        // Closed, or its agents can't be read: it isn't Yoke's to open again.
        seen.remove(i);
        save(&dir, &seen);
        return unread.unwrap_or(Down::Error(e));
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
                        done_now(&ASKED, &dir, &seen[i].kitchen());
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
            reopen(b, stop, &mut seen, i, booted_now)
        }
        Phase::Reopening { .. } | Phase::Failed { .. } if ask_again(&dir, &seen[i]) => {
            reopen(b, stop, &mut seen, i, None)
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
        // Its Concierge is up but can't take work yet, or hasn't checked in: a status reads how it
        // stands, and its work is still owed.
        let refused = |codes: &[&str]| matches!(&started, Started::Refused { code, .. } if codes.contains(&code.as_str()));
        let unconfirmed = refused(&["lead_not_ready"]);
        let held = unconfirmed || refused(&["lead_blocked", "lead_paused"]);
        log(
            &dir,
            &project,
            match &started {
                Started::Up { .. } => "The agents are back after a crash. Stop suspends them.",
                Started::Busy { .. } => "The agents were already being started after a crash.",
                Started::Stopped => "Everything was stopped, so the crashed agents stay down.",
                _ if unconfirmed => "Couldn't confirm that the crashed agents came back.",
                Started::Unknown { .. } => "Couldn't confirm that the crashed agents came back.",
                _ if held => "The agents are back after a crash, but the Concierge can't take work yet. Stop suspends them.",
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
                _ if held => {}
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
        if held || matches!(started, Started::Up { .. }) {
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
    let up = checked_in(st);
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

/// Reopen `seen[i]`, whose Mac booted at `boot` when that was read.
fn reopen(
    b: &Arc<KitchenBridge>,
    stop: &Arc<Stop>,
    seen: &mut [Seen],
    i: usize,
    boot: Option<u64>,
) -> Down {
    let dir = b.store().dir();
    let before = seen[i].clone();
    seen[i].boot = boot.or(before.boot);
    seen[i].release_due = true;
    seen[i].phase = Phase::Reopening { since: now_ms() };
    save(dir, seen);
    done_now(&ASKED, dir, &before.kitchen());
    reopen_later(b, stop, &seen[i], before);
    Down::Starting
}

/// Whether `st` lists saved agents and every one has exited: only the supervisor runs.
fn all_exited(st: &crate::bridge::KitchenStatus) -> bool {
    !st.agents.is_empty() && st.agents.iter().all(|a| a.state == "exited")
}

/// `k`'s supervisor answered, and every agent it saved has exited. It is reopened when a restart
/// ended them, or when Yoke never saw them run. None when they ran since that Mac booted, or that
/// can't be told: someone ended them, or they crashed, and the status shows them as they are.
fn agents_gone(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    k: &KitchenRef,
) -> Option<Down> {
    let dir = b.store().dir().to_path_buf();
    let remembered = load(&dir).into_iter().find(|s| s.is(k))?;
    let booted_now = match remembered.phase {
        Phase::Running if remembered.agents_ran => kept_boot(b, &k.host).or_else(|| {
            (!failed_lately(b, &k.host))
                .then(|| read_boot(b, &k.host))
                .flatten()
        }),
        _ => None,
    };
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = load(&dir);
    let i = seen.iter().position(|s| s.is(k))?;
    match seen[i].phase.clone() {
        Phase::Running => {
            let restarted = match (seen[i].boot, booted_now) {
                (Some(was), Some(now)) => now > was + RESTART_GAP,
                _ => false,
            };
            (restarted || !seen[i].agents_ran).then(|| reopen(b, stop, &mut seen, i, booted_now))
        }
        Phase::Left => None,
        _ if ask_again(&dir, &seen[i]) => Some(reopen(b, stop, &mut seen, i, None)),
        Phase::Reopening { .. } => None,
        Phase::Failed { problem } => Some(Down::Failed(problem)),
    }
}

/// A project's status as the window reads it: a status that answers with agents marks its kitchen
/// running; one whose agents have all exited is `agents_gone`'s; one down is handled by `on_down`,
/// held while everything is stopped or the stop suspended it.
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
            if starting(b, stop, &kitchen, &st) {
                return Err(Down::Starting);
            }
            let held = stop.is_stopped() || stop.suspended(&kitchen);
            if !held && all_exited(&st) {
                if let Some(down) = agents_gone(b, stop, &kitchen) {
                    if matches!(down, Down::Starting) {
                        eprintln!(
                            "yoke: kitchen {} on {} answers with none of its agents running",
                            kitchen.name, kitchen.host
                        );
                    }
                    return Err(down);
                }
            }
            // Asked even of one the stop calls suspended: a start that outlived Yoke brings it up
            // after the stop's pass found it down.
            let due = load(b.store().dir())
                .into_iter()
                .find(|s| s.release_due && s.is(&kitchen));
            let down = due.and_then(|s| owed(b, stop, &project.id, &s, &st));
            if !held
                && !checked_in(&st)
                && (load(b.store().dir())
                    .iter()
                    .any(|seen| seen.is(&kitchen) && matches!(seen.phase, Phase::Reopening { .. }))
                    || with_opened(b.store().dir(), &kitchen, |all, key| all.contains_key(&key)))
            {
                return Err(down.unwrap_or_else(|| {
                    Down::Failed("The agents did not become ready after starting.".into())
                }));
            }
            // A read that answers while the stop holds this swarm (one begun before its
            // suspend) doesn't make it Yoke's to reopen.
            if !stop.suspended(&kitchen) {
                if let Some(down) = down {
                    return Err(down);
                }
                if !all_exited(&st) {
                    seen_running(b, &kitchen, &st.kitchen_id);
                } else if !st.kitchen_id.is_empty() {
                    if let Err(e) = keep_id(b.store().dir(), &kitchen, &st.kitchen_id) {
                        eprintln!("yoke: could not save the kitchen identity: {e}");
                    }
                }
            }
            Ok(st)
        }
        Err(e) => Err(on_down(b, stop, &project.id, &kitchen, e)),
    }
}

/// Wait while `project`'s kitchen is on its way back up, after Resume or a restart of its Mac: a
/// ticket sent sooner fails, though a moment later it would have gone. A start returns
/// before the kitchen answers, so one that still reads as down gets `COMING_UP` to answer. False
/// when everything is stopped; one that stays down is true, and the ticket then says why it can't go.
pub fn wait_until_up(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    project: &crate::store::Project,
) -> bool {
    up_within(b, stop, project, COMING_UP)
}

fn up_within(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    project: &crate::store::Project,
    coming_up: Duration,
) -> bool {
    let mut down_until = Instant::now() + coming_up;
    while !stop.is_stopped() {
        // Read before the status, so a reopen that ends in between is seen by the next one.
        let reopening = stop.is_reopening(&project.kitchen)
            || crate::agents_start::under_way(b, &project.kitchen);
        match status(b, stop, project) {
            Ok(_) => break,
            // However it reads: its Mac may be one Resume can't reach yet.
            Err(_) if reopening => down_until = Instant::now() + coming_up,
            Err(Down::Starting) => {}
            Err(Down::NotRunning(_)) if Instant::now() < down_until => {}
            _ => break,
        }
        stop.wait_unless_stopped(Duration::from_secs(1));
    }
    !stop.is_stopped()
}

/// Bring `s` back off the caller's thread through safe recovery, trying again after each of
/// `RETRY_AFTER` while it is too slow. No kitchen turn is held while its lead starts: Stop can
/// suspend it immediately, and a late start is suspended too. A Stop before the attempt, or between
/// two, leaves its old boot and phase so Resume can retry.
fn reopen_later(b: &Arc<KitchenBridge>, stop: &Arc<crate::stop::Stop>, s: &Seen, before: Seen) {
    let (b, stop, mut s) = (Arc::clone(b), Arc::clone(stop), s.clone());
    crate::stop::spawn("kitchen-revive", move || {
        let k = s.kitchen();
        let dir = b.store().dir().to_path_buf();
        let mut waits = RETRY_AFTER.iter();
        // One too slow may still come up, and one held is up: both are owed their work. One refused
        // never started.
        let mut release_due = true;
        eprintln!(
            "yoke: kitchen {} on {} is not open; starting it again",
            k.name, k.host
        );
        let answer = loop {
            let (why, wait) = match (try_reopen(&b, &stop, &s), waits.next()) {
                (Tried::Slow(why), Some(wait)) => (why, *wait),
                (Tried::Slow(why), None) | (Tried::Held(why), _) => break Some(Err(why)),
                (Tried::Ended(answer), _) => {
                    release_due = answer.is_ok() || before.release_due;
                    break Some(answer);
                }
                (Tried::Stopped, _) => break None,
            };
            still_reopening(&dir, &mut s);
            eprintln!(
                "yoke: kitchen {} on {} was too slow to start; trying again in {wait} s: {why}",
                k.name, k.host
            );
            #[cfg(not(test))]
            let wait = Duration::from_secs(wait);
            #[cfg(test)]
            let wait = Duration::from_millis(wait * 2);
            if !stop.wait_unless_stopped(wait) {
                break None;
            }
            if !still_reopening(&dir, &mut s) {
                return;
            }
        };
        if answer.is_none() {
            // A status read while stopped forgets a kitchen the stop found down.
            stop.owes(&k);
        }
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
                    (e.phase, e.boot) = (before.phase, before.boot);
                    e.release_due = before.release_due;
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
                e.release_due = release_due;
                save(&dir, &seen);
            }
        }
    });
}

/// Whether this thread's reopen of `s` still stands: not seen running or forgotten since, nor
/// asked for anew. It then counts as asked for now, so it goes on reading as starting.
fn still_reopening(dir: &Path, s: &mut Seen) -> bool {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = load(dir);
    let Some(e) = seen
        .iter_mut()
        .find(|e| e.is(&s.kitchen()) && e.phase == s.phase)
    else {
        return false;
    };
    e.phase = Phase::Reopening { since: now_ms() };
    s.phase = e.phase.clone();
    save(dir, &seen);
    true
}

/// How one try at a reopen went.
enum Tried {
    /// It is up, or can't be brought back.
    Ended(Result<(), BridgeError>),
    /// It took too long. It can be asked again: `resume-only` replaces no agent,
    /// and `open --resume` leaves one that runs as it is.
    Slow(BridgeError),
    /// Its lead is up, and can't take work until a person answers it or its limit resets.
    Held(BridgeError),
    Stopped,
}

fn try_reopen(b: &KitchenBridge, stop: &Arc<crate::stop::Stop>, s: &Seen) -> Tried {
    let k = s.kitchen();
    // A Mac that has just booted can be slow to answer, and asking starts nothing.
    let until = Instant::now() + ASK_FOR;
    let stopped_before = stop.unless_stopped_in_turn(&k, || ()).is_none();
    let can = loop {
        if stopped_before {
            break Err(BridgeError::Refused("Everything is stopped.".into()));
        }
        match crate::agents_start::can_bring_back(b, &k.host) {
            Err(BridgeError::Unreachable(_) | BridgeError::Timeout(_))
                if Instant::now() < until && !stop.is_stopped() =>
            {
                std::thread::sleep(Duration::from_secs(1));
            }
            can => break can,
        }
    };
    match can {
        Err(_) if stop.is_stopped() => Tried::Stopped,
        Ok(_) => brought_back(b, stop, &k, s.id.as_deref()),
        Err(e @ (BridgeError::Unreachable(_) | BridgeError::Timeout(_))) => Tried::Slow(e),
        Err(e) => Tried::Ended(Err(e)),
    }
}

/// When a kitchen was asked to start and has not been seen ready since, by (app
/// folder, host, name): the open returns before the Concierge is back.
type Opened = HashMap<(PathBuf, String, String), Instant>;
static OPENED: Mutex<Option<Opened>> = Mutex::new(None);

fn with_opened<T>(
    dir: &Path,
    k: &KitchenRef,
    f: impl FnOnce(&mut Opened, (PathBuf, String, String)) -> T,
) -> T {
    let mut all = OPENED.lock().unwrap_or_else(|e| e.into_inner());
    let key = (dir.to_path_buf(), k.host.clone(), k.name.clone());
    f(all.get_or_insert_with(HashMap::new), key)
}

/// A start brought `k`'s supervisor up, and its Concierge is still to come.
pub fn opened(dir: &Path, k: &KitchenRef) {
    with_opened(dir, k, |all, key| all.insert(key, Instant::now()));
}

fn checked_in(st: &crate::bridge::KitchenStatus) -> bool {
    st.sous()
        .is_some_and(|a| a.ready && !matches!(a.state.as_str(), "exited" | "starting"))
}

/// Whether `k`, whose supervisor answered `st`, is still being started: a supervisor answers before
/// its Concierge is back. After the grace period, an unchecked lead reads as a failed start.
/// A checked-in lead or Stop clears the in-memory mark.
fn starting(
    b: &KitchenBridge,
    stop: &crate::stop::Stop,
    k: &KitchenRef,
    st: &crate::bridge::KitchenStatus,
) -> bool {
    let up = checked_in(st);
    let dir = b.store().dir();
    if up || stop.is_stopped() {
        with_opened(dir, k, |all, key| all.remove(&key));
        return false;
    }
    crate::agents_start::under_way(b, k)
        || with_opened(dir, k, |all, key| {
            all.get(&key).is_some_and(|at| at.elapsed() < STARTING_FOR)
        })
        || load(dir).iter().any(|s| {
            s.is(k)
                && matches!(s.phase, Phase::Reopening { since }
                    if now_ms().saturating_sub(since) < STARTING_FOR.as_millis() as u64)
        })
}

/// Kitchen's words when a supervisor it started didn't answer in time. That one may still come up.
const SLOW_SUPERVISOR: &str = "supervisor did not start";

/// `agents_start::bring_back`'s answer as a reopen's. One whose answer was lost may still come up:
/// asked again, Kitchen says so, and its waiting work is handed out.
fn brought_back(
    b: &KitchenBridge,
    stop: &Arc<crate::stop::Stop>,
    k: &KitchenRef,
    id: Option<&str>,
) -> Tried {
    use crate::agents_start::Started;
    let started = loop {
        match crate::agents_start::bring_back(b, stop, k, id) {
            // Ended by a stop that was resumed since, and that Resume may not know of this one.
            Started::Stopped if !stop.is_stopped() => {}
            started => break started,
        }
    };
    tried(started)
}

/// A lead that is up but not ready isn't slow to start, and asking again doesn't change it: it
/// reads as starting until `STARTING_FOR` is over, and then as failed.
fn tried(started: crate::agents_start::Started) -> Tried {
    use crate::agents_start::Started;
    let failed = |why: String| BridgeError::Failed(why);
    match started {
        Started::Up { .. } => Tried::Ended(Ok(())),
        Started::Refused { code, .. } if code == "lead_not_ready" => Tried::Ended(Ok(())),
        Started::Stopped => Tried::Stopped,
        Started::Busy { .. } => Tried::Slow(failed(
            "Something else is still starting these agents.".into(),
        )),
        Started::Refused { code, text } => {
            let why = failed(if text.is_empty() { code.clone() } else { text });
            match code.as_str() {
                "start_timed_out" => Tried::Slow(why),
                "lead_blocked" | "lead_paused" => Tried::Held(why),
                _ => Tried::Ended(Err(why)),
            }
        }
        Started::Unreachable { problem } | Started::Unknown { problem } => {
            Tried::Slow(failed(problem))
        }
        Started::Failed { problem } if problem.contains(SLOW_SUPERVISOR) => {
            Tried::Slow(failed(problem))
        }
        Started::Mismatch { problem } | Started::Failed { problem } => {
            Tried::Ended(Err(failed(problem)))
        }
        Started::Unsupported => {
            Tried::Ended(Err(failed("That Mac can't bring its agents back".into())))
        }
    }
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
            self.calls()
                .iter()
                .filter(|c| ["resume-only", "open"].contains(&c[0].as_str()))
                .count()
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

    /// A fake kitchen `chef` (id i1) that runs while `up` exists in the rig's folder. `resume-only`
    /// brings it up, unless `open-fails` exists; `already` reports one that runs;
    /// `closed` makes it one closed, with no agents saved, `refuses` holds the words `status` fails
    /// with, and `lists` what `ls` prints, unless `ls-fails` exists.
    fn fake() -> Fake {
        let rig = Rig::new();
        rig.kitchen_cases(
            r#"  status)
    root=$(dirname "$0")
    if [ -e "$root/refuses" ]; then cat "$root/refuses" >&2; exit 1; fi
    if [ -e "$root/closed" ]; then
      echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open in /work/chef" >&2; exit 1
    fi
    if [ -e "$root/up" ]; then echo '{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","ready":true,"alive":true}]}'; exit 0; fi
    echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1 ;;
  resume-only)
    root=$(dirname "$0")
    if [ -e "$root/open-block" ]; then : > "$root/opening"; while [ -e "$root/open-block" ]; do sleep 0.05; done; fi
    if [ -e "$root/already" ]; then : > "$root/up"; echo '{"code":"already_running","attempt":"a1"}'; exit 0; fi
    if [ -e "$root/open-fails" ]; then echo '{"code":"not_signed_in","text":"Claude is not logged in"}'; exit 0; fi
    : > "$root/up"; echo '{"code":"resumed","attempt":"a1"}'; exit 0 ;;
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  suspend) rm -f "$(dirname "$0")/up"; exit 0 ;;
  ls)
    root=$(dirname "$0")
    if [ -e "$root/ls-fails" ]; then echo "ERR_KITCHEN busy" >&2; exit 1; fi
    if [ -e "$root/lists" ]; then cat "$root/lists"; exit 0; fi
    if [ -e "$root/closed" ]; then echo '{"operations":["resume-only","start-delivery"],"kitchens":[]}'; exit 0; fi
    if [ -e "$root/up" ]; then echo '{"operations":["resume-only","start-delivery"],"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":true}]}'
    else echo '{"operations":["resume-only","start-delivery"],"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":false}]}'; fi ;;"#,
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
        let end = Instant::now() + Duration::from_secs(60);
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
        assert!(f.calls().iter().all(|c| c[0] != "open"));
        let start = f
            .calls()
            .into_iter()
            .find(|c| c[0] == "resume-only")
            .unwrap();
        assert_eq!(start, ["resume-only", "--kitchen-id", "i1"]);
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
    fn a_ticket_waits_for_a_kitchen_a_restart_ended_or_resume_is_reopening() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        let p = f.b.store().load_projects().unwrap().unwrap().remove(0);
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        let waited = |opening: &dyn Fn()| {
            fs::write(f.path("open-block"), "").unwrap();
            opening();
            let (b, stop, p) = (Arc::clone(&f.b), Arc::clone(&f.stop), p.clone());
            let wait = std::thread::spawn(move || up_within(&b, &stop, &p, Duration::ZERO));
            until("it is being reopened", || f.path("opening").exists());
            std::thread::sleep(Duration::from_millis(300));
            assert!(!wait.is_finished(), "its kitchen isn't up yet");
            fs::remove_file(f.path("open-block")).unwrap();
            assert!(wait.join().unwrap());
            assert!(f.path("up").exists());
            fs::remove_file(f.path("opening")).unwrap();
        };
        waited(&|| f.restart());
        read(&f, &k).unwrap();
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        waited(&|| drop(f.stop.resume(&[]).unwrap()));
    }

    #[test]
    fn a_ticket_waits_while_resume_retries_the_kitchens_mac_until_it_answers_or_fails() {
        for back in [true, false] {
            let f = fake();
            f.project("box");
            let p = f.b.store().load_projects().unwrap().unwrap().remove(0);
            fs::write(f.path("up"), "").unwrap();
            f.stop.stop_and_wait("key", Duration::from_secs(20));
            assert!(!f.path("up").exists(), "the stop suspended it");
            let (ssh, kept) = (f.path("ssh"), f.path("ssh-kept"));
            fs::rename(&ssh, &kept).unwrap();
            fs::write(
                &ssh,
                "#!/bin/sh\necho 'ssh: connect to host box port 22: Operation timed out' >&2\nexit 255\n",
            )
            .unwrap();
            fs::set_permissions(&ssh, fs::metadata(&kept).unwrap().permissions()).unwrap();
            let tries = if back { 5 } else { 1 };
            f.stop
                .set_reopen_waits(&vec![Duration::from_secs(2); tries]);
            f.stop.resume(&[]).unwrap();
            let (b, stop, q) = (Arc::clone(&f.b), Arc::clone(&f.stop), p.clone());
            let wait = std::thread::spawn(move || up_within(&b, &stop, &q, Duration::ZERO));
            std::thread::sleep(Duration::from_secs(1));
            assert!(!wait.is_finished(), "Resume tries its Mac again");
            if back {
                fs::rename(&kept, &ssh).unwrap();
            }
            assert!(wait.join().unwrap());
            assert_eq!(f.path("up").exists(), back);
        }
    }

    #[test]
    fn a_ticket_waits_for_a_reopened_kitchen_to_answer_but_not_for_one_that_stays_down() {
        let f = fake();
        f.project("local");
        let p = f.b.store().load_projects().unwrap().unwrap().remove(0);
        // Never seen running, so nothing here reopens it: it answers a moment later, by itself.
        let up = f.path("up");
        let later = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            fs::write(up, "").unwrap();
        });
        assert!(wait_until_up(&f.b, &f.stop, &p));
        assert!(f.path("up").exists());
        later.join().unwrap();
        // Up already: it doesn't wait for another kitchen's reopen.
        {
            let _busy = f.stop.hold_kitchen_turn();
            assert!(wait_until_up(&f.b, &f.stop, &p));
        }
        // Closed: it isn't coming back, so the ticket goes on to say so.
        fs::write(f.path("closed"), "").unwrap();
        let began = Instant::now();
        assert!(wait_until_up(&f.b, &f.stop, &p));
        assert!(began.elapsed() < COMING_UP);
        fs::remove_file(f.path("closed")).unwrap();
        // Everything stopped: no ticket.
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        assert!(!wait_until_up(&f.b, &f.stop, &p));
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

    /// `fake`'s kitchen on a Kitchen that has `resume-only`, unless `old` exists. Its supervisor
    /// answers while a start is held by `block`, or its lead is `slow`; `refuses` fails a start, `paused` one start only, and
    /// `slow-ls` keeps the first listing from ending. `away` fails one as a Mac that can't be
    /// reached, with `DROPS` for its ssh.
    const NEW: &str = r#"root=$(dirname "$0"); up=false; [ -e "$root/up" ] && up=true
case "$1" in
  status)
    if { [ -e "$root/slow" ] && $up; } || { [ -e "$root/block" ] && [ -e "$root/starting" ]; }; then state=starting
    elif $up; then state=idle
    else echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; fi
    ready=false; [ "$state" = idle ] && [ ! -e "$root/unready" ] && ready=true
    echo "{\"kitchen_id\":\"i1\",\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"$state\",\"ready\":$ready,\"agent\":{\"name\":\"sous\",\"ready\":$ready},\"alive\":$up}]}"; exit 0 ;;
  resume-only)
    : > "$root/starting"
    while [ -e "$root/block" ]; do sleep 0.05; done
    if [ -e "$root/paused" ]; then rm "$root/paused"; echo '{"code":"suspended","text":"t"}'; exit 0; fi
    if [ -e "$root/refuses" ]; then echo '{"code":"not_signed_in","text":"Claude is signed out."}'; exit 0; fi
    : > "$root/up"; echo '{"code":"resumed","text":"t","attempt":"a1"}'; exit 0 ;;
  open)
    if [ -e "$root/refuses" ]; then echo "ERR_KITCHEN Claude is signed out." >&2; exit 1; fi
    : > "$root/up"; exit 0 ;;
  suspend) rm -f "$root/up"; exit 0 ;;
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  ls)
    if [ -e "$root/away" ]; then mv "$root/away" "$root/dropped"; exit 1; fi
    if [ -e "$root/slow-ls" ] && [ ! -e "$root/listing" ]; then : > "$root/listing"; while [ -e "$root/slow-ls" ]; do sleep 0.05; done; fi
    ops='"operations":["resume-only","start-delivery"],'; [ -e "$root/old" ] && ops=$(cat "$root/old")
    echo "{$ops\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up}]}"; exit 0 ;;
  *) exit 99 ;;
esac
"#;

    /// A kitchen that ran before its Mac restarted, on `NEW`.
    fn restarted_on_new(host: &str) -> (Fake, KitchenRef) {
        let f = fake();
        let k = kitchen(host);
        f.project(host);
        fs::write(f.path("kitchen-hook"), NEW).unwrap();
        fs::write(f.path("up"), "").unwrap();
        // Not a Mac, so a start over ssh needs no desktop session here.
        fs::write(f.path("uname"), "#!/bin/sh\necho Linux\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(f.path("uname"), fs::Permissions::from_mode(0o755)).unwrap();
        read(&f, &k).unwrap();
        f.restart();
        (f, k)
    }

    #[test]
    fn a_restart_brings_the_same_agents_back_where_kitchen_can_and_says_so_once_they_are_up() {
        for host in ["local", "box"] {
            let (f, k) = restarted_on_new(host);
            fs::write(f.path("block"), "").unwrap();
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("the start is under way", || f.path("starting").exists());
            // The supervisor answers, and its Concierge isn't up.
            assert!(matches!(read(&f, &k), Err(Down::Starting)), "{host}");
            assert!(matches!(phase(&f.b, &k), Some(Phase::Reopening { .. })));
            fs::remove_file(f.path("block")).unwrap();
            until("the work is handed out", || {
                f.calls().iter().any(|c| c[0] == "start-delivery")
            });
            read(&f, &k).unwrap();
            assert_eq!(phase(&f.b, &k), Some(Phase::Running));
            let starts = f.calls().into_iter().filter(|c| c[0] == "resume-only");
            assert_eq!(starts.count(), 1, "{host}");
            assert!(f.calls().iter().all(|c| c[0] != "open"), "{host}");
        }
    }

    #[test]
    fn a_restart_opens_a_kitchen_without_resume_only_again_once() {
        for host in ["local", "box"] {
            let (f, k) = restarted_on_new(host);
            fs::write(f.path("old"), "").unwrap();
            fs::write(f.path("slow"), "").unwrap();
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("the kitchen is opened", || f.path("up").exists());
            // Its supervisor answers, and its Concierge isn't up.
            assert!(matches!(read(&f, &k), Err(Down::Starting)), "{host}");
            fs::remove_file(f.path("slow")).unwrap();
            until("it reads as running", || read(&f, &k).is_ok());
            assert_eq!(phase(&f.b, &k), Some(Phase::Running));
            let mut starts = f.calls();
            starts.retain(|c| ["open", "resume-only", "start-delivery"].contains(&c[0].as_str()));
            assert_eq!(
                starts,
                [[
                    "open",
                    "--kitchen-id",
                    "i1",
                    "--resume",
                    "--detach",
                    "--no-wait"
                ]],
                "{host}"
            );
        }
    }

    #[test]
    fn a_restart_brings_agents_back_with_what_the_kitchen_yoke_installs_has() {
        let has = crate::setup::KITCHEN_OPERATIONS;
        for host in ["local", "box"] {
            let (f, k) = restarted_on_new(host);
            let lists = match has {
                [] => String::new(),
                has => format!("\"operations\":{},", serde_json::json!(has)),
            };
            fs::write(f.path("old"), lists).unwrap();
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("its agents are back", || read(&f, &k).is_ok());
            assert!(f.path("up").exists(), "{host}");
            for c in f.calls() {
                let newer = ["resume-only", "start-delivery"].contains(&c[0].as_str());
                assert!(!newer || has.contains(&c[0].as_str()), "{c:?}");
            }
        }
    }

    #[test]
    fn a_restart_an_older_kitchen_cannot_recover_from_gives_kitchens_words() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("old"), "").unwrap();
        fs::write(f.path("refuses"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the refusal is reported", || {
            matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
        });
        let Err(Down::Failed(why)) = read(&f, &k) else {
            panic!("it reads as failed")
        };
        assert!(why.contains("Claude is signed out."), "{why}");
        assert!(!why.contains("Yoke"), "{why}");
        assert!(!f.path("up").exists());
    }

    #[test]
    fn a_checked_in_reopened_lead_shows_its_prompt_or_pause_on_the_first_read() {
        for held in ["blocked", "paused"] {
            let (f, k) = restarted_on_new("local");
            opened(f.b.store().dir(), &k);
            let mut seen = load(f.b.store().dir());
            seen[0].phase = Phase::Reopening { since: 0 };
            save(f.b.store().dir(), &seen);
            let mut lead = serde_json::json!({"name":"sous", "role":"sous", "state":"idle", "ready":true, "alive":true});
            lead[held] = if held == "blocked" {
                serde_json::json!({"reason":"answer this prompt"})
            } else {
                serde_json::json!("usage limit")
            };
            let status = serde_json::json!({"kitchen_id":"i1", "agents":[lead]});
            fs::write(
                f.path("kitchen-hook"),
                format!(
                    r#"case "$1" in status) echo '{}' ;; *) exit 99 ;; esac"#,
                    status
                ),
            )
            .unwrap();
            read(&f, &k).unwrap();
            assert_eq!(phase(&f.b, &k), Some(Phase::Running));
            assert!(!with_opened(f.b.store().dir(), &k, |all, key| all.contains_key(&key)));
        }
    }

    #[test]
    fn a_reopened_kitchen_reads_as_starting_until_its_concierge_is_up_or_takes_too_long() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("up"), "").unwrap();
        fs::write(f.path("unready"), "").unwrap();
        opened(f.b.store().dir(), &k);
        let mut seen = load(f.b.store().dir());
        seen[0].phase = Phase::Reopening { since: now_ms() };
        save(f.b.store().dir(), &seen);
        // A live, idle process without the saved lead's readiness is still starting.
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        seen[0].phase = Phase::Reopening {
            since: now_ms() - STARTING_FOR.as_millis() as u64,
        };
        save(f.b.store().dir(), &seen);
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        with_opened(f.b.store().dir(), &k, |all, key| {
            all.insert(key, Instant::now().checked_sub(STARTING_FOR).unwrap())
        });
        assert!(matches!(read(&f, &k), Err(Down::Failed(_))));
        fs::remove_file(f.path("unready")).unwrap();
        read(&f, &k).unwrap();
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));
    }

    #[test]
    fn a_reopened_lead_that_checks_in_late_gets_the_work_that_waited() {
        for (code, late) in [
            ("start_timed_out", true),
            ("lead_blocked", true),
            ("lead_paused", true),
            ("closed", false),
        ] {
            let (f, k) = restarted_on_new("local");
            fs::write(
                f.path("kitchen-hook"),
                r#"root=$(dirname "$0"); ready=false; [ -e "$root/ready" ] && ready=true
case "$1" in
  status) [ -e "$root/up" ] || { echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; }
    echo "{\"kitchen_id\":\"i1\",\"delivery\":{\"awaiting_release\":\"a7\"},\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"idle\",\"ready\":$ready,\"agent\":{\"name\":\"sous\",\"ready\":$ready},\"alive\":true}]}"; exit 0 ;;
  resume-only) echo "{\"code\":\"$(cat "$root/code")\",\"text\":\"t\"}"; exit 0 ;;
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  ls) up=false; [ -e "$root/up" ] && up=true
    echo "{\"operations\":[\"resume-only\",\"start-delivery\"],\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up}]}"; exit 0 ;;
  *) exit 99 ;;
esac
"#,
            )
            .unwrap();
            fs::write(f.path("code"), code).unwrap();
            let handed = || {
                let calls = f.calls();
                let sent = calls.iter().filter(|c| c[0] == "start-delivery");
                sent.map(|c| c[1].clone()).collect::<Vec<_>>()
            };
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            assert!(
                load(f.b.store().dir())[0].release_due,
                "owed from the start"
            );
            until("Yoke stops asking", || {
                matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
            });
            // Its supervisor came up, and its Concierge isn't ready: nothing goes out.
            fs::write(f.path("up"), "").unwrap();
            let _ = read(&f, &k);
            assert!(handed().is_empty());
            fs::write(f.path("ready"), "").unwrap();
            read(&f, &k).unwrap();
            if late {
                until("the work goes out", || {
                    !load(f.b.store().dir())[0].release_due
                });
            }
            // Once. What Yoke didn't start is for a person to hand out.
            for _ in 0..3 {
                read(&f, &k).unwrap();
            }
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(handed(), if late { vec!["a7"] } else { vec![] }, "{code}");
        }
    }

    #[test]
    fn a_later_yoke_asks_again_but_never_past_the_starts_a_crash_gets() {
        let (f, _) = restarted_on_new("local");
        let dir = f.b.store().dir();
        let mut s = load(dir).remove(0);
        assert!(ask_again(dir, &s));
        s.starts = vec![now_ms()];
        assert!(!ask_again(dir, &s));
        s.starts = vec![now_ms() - STARTS_IN.as_millis() as u64 - 1];
        assert!(ask_again(dir, &s));
        done_now(&ASKED, dir, &s.kitchen());
        assert!(!ask_again(dir, &s));
    }

    #[test]
    fn a_stop_before_a_restarts_start_reaches_kitchen_leaves_it_to_resume() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("slow-ls"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the first listing begins", || f.path("listing").exists());
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        assert!(matches!(read(&f, &k), Err(Down::NotRunning(_))));
        fs::remove_file(f.path("slow-ls")).unwrap();
        until("Resume is to bring it back", || {
            f.stop.state().kitchens[0].reopens()
        });
        assert!(
            !f.path("starting").exists(),
            "nothing started while stopped"
        );
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(f.path("up").exists());
        read(&f, &k).unwrap();
    }

    /// ssh that loses the connection of the call that left `dropped`.
    const DROPS: &str = r#"#!/bin/sh
root=$(dirname "$0"); "$root/ssh-real" "$@"; rc=$?
if [ -e "$root/dropped" ]; then rm "$root/dropped"; echo "ssh: connect to host box port 22: Operation timed out" >&2; exit 255; fi
exit $rc
"#;

    #[test]
    fn a_restart_asks_again_a_mac_that_is_slow_to_come_up() {
        let (f, k) = restarted_on_new("box");
        fs::rename(f.path("ssh"), f.path("ssh-real")).unwrap();
        fs::write(f.path("ssh"), DROPS).unwrap();
        let mode = fs::metadata(f.path("ssh-real")).unwrap().permissions();
        fs::set_permissions(f.path("ssh"), mode).unwrap();
        fs::write(f.path("away"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("they are up", || f.path("up").exists());
        assert!(!f.path("away").exists());
        assert!(f.calls().iter().all(|c| c[0] != "open"));
    }

    #[test]
    fn a_restarts_start_that_a_stop_ended_goes_on_after_resume() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("block"), "").unwrap();
        fs::write(f.path("paused"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the start is under way", || f.path("starting").exists());
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        f.stop.resume(&[]).unwrap();
        fs::remove_file(f.path("block")).unwrap();
        f.stop.wait_for_reopens();
        until("they are up", || f.path("up").exists());
    }

    #[test]
    fn a_kitchen_resume_opened_reads_as_starting_until_its_concierge_is_up() {
        for host in ["local", "box"] {
            let (f, k) = restarted_on_new(host);
            fs::write(f.path("up"), "").unwrap();
            f.stop.stop_and_wait("key", Duration::from_secs(20));
            assert!(!f.path("up").exists(), "{host}: the stop suspended it");
            fs::write(f.path("slow"), "").unwrap();
            f.stop.resume(&[]).unwrap();
            until("the supervisor answers", || f.path("up").exists());
            assert!(matches!(read(&f, &k), Err(Down::Starting)), "{host}");
            fs::remove_file(f.path("slow")).unwrap();
            f.stop.wait_for_reopens();
            read(&f, &k).unwrap();
            // Seen up once, a Concierge that goes later shows as it is.
            fs::write(f.path("slow"), "").unwrap();
            read(&f, &k).unwrap();
        }
    }

    #[test]
    fn a_restart_whose_start_is_refused_says_why_and_opens_nothing() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("refuses"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("it is refused", || {
            matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
        });
        let Err(Down::Failed(why)) = read(&f, &k) else {
            panic!("it failed");
        };
        assert!(why.contains("Claude is signed out."), "{why}");
        assert!(f.calls().iter().all(|c| c[0] != "open"));
    }

    #[test]
    fn a_stop_during_a_restarts_start_ends_it_suspended_and_resume_brings_it_back() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("block"), "").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("the start is under way", || f.path("starting").exists());
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        fs::remove_file(f.path("block")).unwrap();
        until("it is suspended", || {
            f.calls().iter().any(|c| c[0] == "suspend") && !f.path("up").exists()
        });
        until("the start is over", || {
            !crate::agents_start::under_way(&f.b, &k)
        });
        assert!(!f.calls().iter().any(|c| c[0] == "start-delivery"));
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(f.path("up").exists());
        assert!(f.calls().iter().all(|c| c[0] != "open"));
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

    /// Kitchen's words for each mismatch, what its `ls` prints, and how the kitchen then reads:
    /// from a newer Kitchen, from an older one, or None for one it can't tell.
    #[test]
    fn a_version_mismatch_says_which_and_starts_and_changes_nothing() {
        let closed = "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open in /work/chef";
        let listed = |more: &str, own: &str| {
            format!(r#"{{"kitchens":[{{"id":"i1","name":"chef","running":false{own}}}]{more}}}"#)
        };
        let formats = r#","formats":{"request":8,"state":16}"#;
        let newer = listed(formats, r#","state_format":17"#);
        let cases = [
            (closed, newer.clone(), Some(true)),
            (
                "ERR_KITCHEN UNSUPPORTED: supervisor response uses kitchen format version 9",
                newer.clone(),
                Some(true),
            ),
            (
                "ERR_KITCHEN UNSUPPORTED: this kitchen's supervisor (pid 7) runs an older build",
                newer,
                Some(false),
            ),
            (closed, listed("", ""), None),
        ];
        for host in ["local", "box"] {
            for (words, lists, says) in &cases {
                let f = fake();
                let k = kitchen(host);
                f.project(host);
                fs::write(f.path("up"), "").unwrap();
                read(&f, &k).unwrap();
                fs::write(f.path("state.json"), r#"{"version":17}"#).unwrap();
                fs::write(f.path("refuses"), words).unwrap();
                fs::write(f.path("lists"), lists).unwrap();
                // Its Mac restarted, which is when Yoke starts a kitchen by itself.
                f.restart();
                let before = f.calls().len();
                for _ in 0..3 {
                    let down = match read(&f, &k) {
                        Err(Down::Version { newer, .. }) => Some(newer),
                        Err(Down::NotRunning(_)) => None,
                        other => panic!("{words} on {host}: {other:?}"),
                    };
                    assert_eq!(down, *says, "{words} on {host}");
                }
                std::thread::sleep(Duration::from_millis(300));
                let asked = &f.calls()[before..];
                assert!(
                    asked.iter().all(|c| c[0] == "status" || c[0] == "ls"),
                    "{asked:?}"
                );
                assert_eq!(
                    fs::read(f.path("state.json")).unwrap(),
                    br#"{"version":17}"#
                );
            }
        }
    }

    #[test]
    fn a_kitchen_called_closed_reads_as_closed_only_when_its_mac_lists_it_readable() {
        let closed = "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open in /work/chef";
        for host in ["local", "box"] {
            let f = fake();
            let k = kitchen(host);
            f.project(host);
            fs::write(f.path("up"), "").unwrap();
            read(&f, &k).unwrap();
            fs::write(f.path("refuses"), closed).unwrap();
            // Its Mac can't list its kitchens, so nothing says whether agents are saved.
            fs::write(f.path("ls-fails"), "").unwrap();
            let down = read(&f, &k);
            assert!(
                matches!(&down, Err(Down::NotRunning(said)) if said.contains("not open")),
                "{host}: {down:?}"
            );
            fs::remove_file(f.path("ls-fails")).unwrap();
            // Saved in a format that Mac's Kitchen reads: no version is in the way.
            for saved in [15, 16] {
                let lists = format!(
                    r#"{{"kitchens":[{{"id":"i1","name":"chef","running":false,"state_format":{saved}}}],"formats":{{"request":8,"state":16}}}}"#
                );
                fs::write(f.path("lists"), lists).unwrap();
                let down = read(&f, &k);
                assert!(matches!(down, Err(Down::Error(_))), "{host}: {down:?}");
            }
        }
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
        // Yoke still hands out the waiting work then, and a swarm that goes down reads as starting.
        until("the reopen is over", || {
            !crate::agents_start::under_way(&f.b, &k)
        });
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
        // A project without agents answers its status too, and has no swarm to remember.
        seen_running(&f.b, &KitchenRef::no_swarm("g"), "");
        let seen = load(f.b.store().dir());
        assert_eq!(seen.len(), 2);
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
        // time from before the restart, and it is Resume's to open.
        until("Resume is to open it", || {
            f.stop.state().kitchens[0].reopens()
        });
        assert_eq!(phase(&f.b, &k), Some(Phase::Running));
        assert_eq!(load(f.b.store().dir())[0].boot, Some(1766000000));
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert_eq!(f.opens(), 1, "{:?}", f.calls());
        read(&f, &k).unwrap();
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
        // Suspended by the stop: it waits for Resume, and isn't Yoke's to start before.
        assert!(matches!(phase(&f.b, &k), None | Some(Phase::Left)));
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

    /// A kitchen whose supervisor is too slow for its first `slow` starts: each fails as Kitchen's
    /// does, and leaves the supervisor up (`super`) with both its agents exited. With
    /// `gone` every start is refused. `old` has it without `resume-only`.
    const SLOW: &str = r#"root=$(dirname "$0"); up=false; agents=exited
{ [ -e "$root/super" ] || [ -e "$root/up" ]; } && up=true
[ -e "$root/up" ] && agents=idle
[ -e "$root/one-runs" ] && lead=idle || lead=$agents
ready=false; [ "$lead" = idle ] && ready=true
case "$1" in
  status)
    [ "$up" = true ] || { echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; }
    echo "{\"kitchen_id\":\"i1\",\"agents\":[{\"name\":\"fig\",\"role\":\"eng\",\"state\":\"$agents\",\"ready\":true},{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"$lead\",\"ready\":$ready,\"alive\":$ready}]}"; exit 0 ;;
  resume-only)
    if [ -e "$root/gone" ]; then echo '{"code":"not_signed_in","text":"Claude is signed out."}'; exit 0; fi
    left=$(cat "$root/slow" 2>/dev/null || echo 0)
    if [ "$left" -gt 0 ]; then echo $((left-1)) > "$root/slow"; : > "$root/super"; echo "ERR_KITCHEN supervisor did not start; see /x/supervisor.log" >&2; exit 1; fi
    : > "$root/up"; echo '{"code":"resumed","text":"t","attempt":"a1"}'; exit 0 ;;
  open)
    left=$(cat "$root/slow" 2>/dev/null || echo 0)
    if [ "$left" -gt 0 ]; then echo $((left-1)) > "$root/slow"; : > "$root/super"; echo "ERR_KITCHEN supervisor did not start; see /x/supervisor.log" >&2; exit 1; fi
    : > "$root/up"; exit 0 ;;
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  suspend) rm -f "$root/up" "$root/super"; exit 0 ;;
  ls) ops='"operations":["resume-only","start-delivery"],'; [ -e "$root/old" ] && ops=
    echo "{$ops\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up}]}"; exit 0 ;;
  *) exit 99 ;;
esac
"#;

    /// A kitchen that ran before its Mac restarted, on `SLOW`, with `slow` starts too slow.
    fn restarted_slow(host: &str, slow: usize) -> (Fake, KitchenRef) {
        let (f, k) = restarted_on_new(host);
        fs::write(f.path("kitchen-hook"), SLOW).unwrap();
        fs::write(f.path("slow"), slow.to_string()).unwrap();
        (f, k)
    }

    /// Yoke quits and is opened again: only its files are left.
    fn relaunch(f: &Fake) {
        let dir = f.b.store().dir();
        if let Some(asked) = ASKED.lock().unwrap().as_mut() {
            asked.retain(|(d, ..), _| d != dir);
        }
        with_opened(dir, &kitchen("local"), |all, _| {
            all.retain(|(d, ..), _| d != dir)
        });
        if let Some(boots) = BOOTS.lock().unwrap().as_mut() {
            boots.retain(|(d, _), _| d != dir);
        }
        CACHE.lock().unwrap().as_mut().unwrap().remove(dir);
    }

    #[test]
    fn a_supervisor_too_slow_then_up_with_no_agents_gets_them_back_by_itself() {
        for host in ["local", "box"] {
            let (f, k) = restarted_slow(host, 3);
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("the late supervisor is up, alone", || {
                f.path("super").exists()
            });
            // Every status until then says starting, never that it runs.
            until("its agents are back", || match read(&f, &k) {
                Ok(()) => true,
                Err(Down::Starting) => false,
                other => panic!("{host}: {other:?}"),
            });
            assert!(f.path("up").exists(), "{host}: only its supervisor ran");
            assert_eq!(phase(&f.b, &k), Some(Phase::Running));
            until("the waiting work goes out", || {
                f.calls().iter().any(|c| c[0] == "start-delivery")
            });
            assert_eq!(f.opens(), 4, "{host}");
            assert!(f.calls().iter().all(|c| c[0] != "open"), "{host}");
        }
    }

    #[test]
    fn a_slow_supervisor_of_an_older_kitchen_gets_its_agents_back_by_itself_too() {
        for host in ["local", "box"] {
            let (f, k) = restarted_slow(host, 3);
            fs::write(f.path("old"), "").unwrap();
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("its agents are back", || match read(&f, &k) {
                Ok(()) => true,
                Err(Down::Starting) => false,
                other => panic!("{host}: {other:?}"),
            });
            assert!(f.path("up").exists(), "{host}: only its supervisor ran");
            assert_eq!(phase(&f.b, &k), Some(Phase::Running));
            assert_eq!(f.opens(), 4, "{host}");
            let newer = ["resume-only", "start-delivery"];
            assert!(f.calls().iter().all(|c| !newer.contains(&c[0].as_str())));
        }
    }

    #[test]
    fn the_wait_between_tries_grows_and_they_end() {
        assert!(RETRY_AFTER.is_sorted());
        assert_eq!(RETRY_AFTER[..5], [10, 20, 40, 80, 160]);
        // Read as starting through each wait and the asking after it.
        assert!(RETRY_AFTER
            .iter()
            .all(|s| Duration::from_secs(*s) < STARTING_FOR));
        let (f, k) = restarted_slow("local", 1000);
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("it gives up", || {
            matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
        });
        assert_eq!(f.opens(), RETRY_AFTER.len() + 1);
        for _ in 0..3 {
            let Err(Down::Failed(why)) = read(&f, &k) else {
                panic!("a supervisor alone isn't a running kitchen");
            };
            assert!(why.contains("supervisor did not start"), "{why}");
        }
        assert_eq!(f.opens(), RETRY_AFTER.len() + 1);
    }

    #[test]
    fn opening_yoke_again_resumes_a_kitchen_left_with_no_agents() {
        // As it was left: by a restart nobody reopened it after, recorded as running by a Yoke that
        // took the supervisor for it, mid-reopen, and after a reopen that failed.
        for left in ["restart", "older", "reopening", "failed"] {
            let (f, k) = restarted_slow("local", 0);
            fs::write(f.path("super"), "").unwrap();
            let dir = f.b.store().dir().to_path_buf();
            let mut seen = load(&dir);
            match left {
                "older" => {
                    seen[0].boot = read_boot(&f.b, "local");
                    seen[0].agents_ran = false;
                }
                "reopening" => seen[0].phase = Phase::Reopening { since: 0 },
                "failed" => {
                    seen[0].phase = Phase::Failed {
                        problem: "slow".into(),
                    }
                }
                _ => {}
            }
            save(&dir, &seen);
            relaunch(&f);
            assert!(matches!(read(&f, &k), Err(Down::Starting)), "{left}");
            until("its agents are back", || f.path("up").exists());
            until("it reads as running", || read(&f, &k).is_ok());
            assert_eq!(f.opens(), 1, "{left}");
        }
    }

    #[test]
    fn a_kitchen_named_by_its_id_is_asked_once_too() {
        for up in [false, true] {
            let (f, k) = restarted_slow("local", 0);
            fs::write(f.path("gone"), "").unwrap();
            if up {
                fs::write(f.path("super"), "").unwrap();
            }
            let by_id = KitchenRef {
                name: "i1".into(),
                ..k.clone()
            };
            let project = (f.b.store())
                .add_project("Q", "/work/chef-too", by_id.clone())
                .unwrap();
            let read = || status(&f.b, &f.stop, &project).map(drop);
            let mut seen = load(f.b.store().dir());
            seen[0].phase = Phase::Failed {
                problem: "slow".into(),
            };
            save(f.b.store().dir(), &seen);
            assert!(matches!(read(), Err(Down::Starting)));
            until("it is refused", || {
                matches!(phase(&f.b, &by_id), Some(Phase::Failed { .. }))
            });
            for _ in 0..3 {
                assert!(matches!(read(), Err(Down::Failed(_))), "{up}");
            }
            assert_eq!(f.opens(), 1, "{up}");
        }
    }

    #[test]
    fn only_a_start_that_was_too_slow_is_tried_again() {
        use crate::agents_start::Started;
        let refused = |code: &str| Started::Refused {
            code: code.into(),
            text: String::new(),
        };
        let slow = |s: Started| matches!(tried(s), Tried::Slow(_));
        assert!(slow(refused("start_timed_out")));
        assert!(slow(Started::Unknown {
            problem: "timed out".into()
        }));
        assert!(slow(Started::Failed {
            problem: format!("ERR_KITCHEN {SLOW_SUPERVISOR}; see the log")
        }));
        // Up, with a lead that isn't ready: the window soon says so and offers Start agents.
        assert!(matches!(
            tried(refused("lead_not_ready")),
            Tried::Ended(Ok(()))
        ));
        for code in ["not_signed_in", "closed", "nothing_saved"] {
            assert!(
                matches!(tried(refused(code)), Tried::Ended(Err(_))),
                "{code}"
            );
        }
        assert!(!slow(Started::Failed {
            problem: "no such file".into()
        }));
    }

    #[test]
    fn a_refused_reopen_is_asked_again_once_each_time_yoke_opens() {
        let (f, k) = restarted_slow("local", 0);
        fs::write(f.path("gone"), "").unwrap();
        for opened in 1..=3 {
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            until("it is refused", || {
                matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
            });
            for _ in 0..3 {
                assert!(matches!(read(&f, &k), Err(Down::Failed(_))));
            }
            assert_eq!(f.opens(), opened);
            relaunch(&f);
        }
    }

    #[test]
    fn agents_that_ended_with_no_restart_are_left_as_they_are() {
        let (f, k) = restarted_slow("local", 0);
        read(&f, &k).unwrap_err();
        until("they are back", || read(&f, &k).is_ok());
        let opens = f.opens();
        // One agent left running is a running kitchen, whatever its boot time says.
        fs::remove_file(f.path("up")).unwrap();
        fs::write(f.path("super"), "").unwrap();
        fs::write(f.path("one-runs"), "").unwrap();
        read(&f, &k).unwrap();
        // Someone ended the last one too: its supervisor stays, and so does what they did.
        fs::remove_file(f.path("one-runs")).unwrap();
        read(&f, &k).unwrap();
        relaunch(&f);
        read(&f, &k).unwrap();
        assert_eq!(f.opens(), opens);
        // Until its Mac restarts.
        f.boot_moves(3600);
        relaunch(&f);
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("they are back", || f.path("up").exists());
    }

    #[test]
    fn a_kitchen_first_met_with_no_agents_running_is_known_but_not_recorded_as_running() {
        let (f, k) = restarted_slow("local", 0);
        save(f.b.store().dir(), &[]);
        fs::write(f.path("super"), "").unwrap();
        read(&f, &k).unwrap();
        assert_eq!(phase(&f.b, &k), None);
        assert_eq!(last_id(f.b.store().dir(), &k).as_deref(), Some("i1"));
        assert_eq!(f.opens(), 0);
    }

    #[test]
    fn a_stop_between_two_tries_starts_nothing_and_resume_brings_the_agents_back() {
        let (f, k) = restarted_slow("local", 1000);
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("it was too slow", || f.opens() >= 2);
        f.stop.stop_and_wait("key", Duration::from_secs(20));
        until("Resume is to bring it back", || {
            f.stop.state().kitchens.first().is_some_and(|k| k.reopens())
        });
        std::thread::sleep(Duration::from_millis(300));
        let opens = f.opens();
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(f.opens(), opens, "nothing starts while stopped");
        fs::write(f.path("slow"), "0").unwrap();
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(f.path("up").exists());
    }

    #[test]
    fn a_reopen_that_never_comes_up_fails_after_a_while() {
        let f = fake();
        let k = kitchen("local");
        f.project("local");
        fs::write(f.path("up"), "").unwrap();
        read(&f, &k).unwrap();
        // Asked to reopen long ago by this run, still down.
        done_now(&ASKED, f.b.store().dir(), &k);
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
    /// start from ending, `refuse` makes it answer that code, `lose` fails the next releases. `held`
    /// holds what keeps a lead that is up from taking work: `unready`, `blocked` or `paused`.
    const MODERN: &str = r#"  status)
    root=$(dirname "$0")
    if [ ! -e "$root/up" ] && [ ! -e "$root/alone" ]; then
      echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1
    fi
    up=false; state=exited; [ -e "$root/up" ] && up=true && state=idle
    waits=null; [ -e "$root/waiting" ] && waits='"a1"'
    held=$(cat "$root/held" 2>/dev/null); ready=$up; [ "$held" = unready ] && ready=false
    blocked=null; [ "$held" = blocked ] && blocked='{"reason":"answer this prompt"}'
    paused=null; [ "$held" = paused ] && paused='"usage limit"'
    case "$*" in
      *--full*) echo "{\"agents\":[{\"agent\":{\"name\":\"sous\",\"ready\":$ready,\"blocked\":$blocked,\"paused\":$paused},\"alive\":$up}],\"delivery\":{\"awaiting_release\":$waits}}" ;;
      *) echo "{\"kitchen_id\":\"i1\",\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"$state\",\"ready\":$ready}]}" ;;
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
            for times in [&LOOKED, &HANDED, &ASKED] {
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
            assert_eq!(f.asked("open"), 0, "it can replace an agent");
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
            f.stop.resume(&[]).unwrap();
            f.stop.wait_for_reopens();
            if crashed {
                f.comes_back(&k);
            } else {
                // Resume brings back what the stop suspended, which isn't a start after a crash.
                read(&f, &k).unwrap();
                assert_eq!(f.asked("resume-only"), 1);
                assert!(f.seen().starts.is_empty());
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
        // Yoke quit during the start, which goes on without it.
        f.set("alone", "");
        f.set("waiting", "");
        let asked = |since| {
            let mut seen = load(f.b.store().dir());
            (seen[0].phase, seen[0].release_due) = (Phase::Reopening { since }, true);
            seen[0].starts = vec![now_ms()];
            save(f.b.store().dir(), &seen);
        };
        asked(now_ms());
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        asked(now_ms() - STARTING_FOR.as_millis() as u64 - 1);
        assert!(matches!(read(&f, &k), Err(Down::Failed(_))));
        assert_eq!(f.asked("start-delivery"), 0);
        f.set("up", "");
        read(&f, &k).unwrap();
        assert_eq!(f.seen().phase, Phase::Running);
        until("its work is released", || !f.seen().release_due);
    }

    #[test]
    fn work_for_a_lead_that_came_back_but_cannot_take_it_yet_goes_out_once_it_can() {
        for held in ["unready", "blocked", "paused"] {
            let (f, k) = modern("local");
            f.set("held", held);
            f.crash();
            assert!(matches!(read(&f, &k), Err(Down::Starting)));
            let project = f.b.store().load_projects().unwrap().unwrap()[0].id.clone();
            // One that never checked in may not be back.
            let says = if held == "unready" {
                "Couldn't confirm that the crashed agents came back."
            } else {
                "The agents are back after a crash, but the Concierge can't take work yet. Stop suspends them."
            };
            until("the start is over", || {
                let log = crate::audit::read(f.b.store().dir(), &project).unwrap();
                log.entries.iter().any(|e| e.action == says)
            });
            if held == "unready" {
                assert!(matches!(read(&f, &k), Err(Down::Starting)));
            } else {
                until("it is seen running", || f.seen().phase == Phase::Running);
            }
            assert!(f.seen().release_due, "{held}");
            assert_eq!(f.asked("start-delivery"), 0, "{held}");
            f.unset("held");
            // As the next try would, once `HAND_OUT_EVERY` is over.
            f.relaunch();
            read(&f, &k).unwrap();
            until("its work is released", || !f.seen().release_due);
            assert_eq!(f.seen().phase, Phase::Running);
            assert_eq!(f.asked("resume-only"), 1, "{held}");
            assert_eq!(fs::read_to_string(f.path("delivered")).unwrap(), "a1\n");
        }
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
