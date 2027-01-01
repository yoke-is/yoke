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
//! brings the same agents back or changes nothing. An older Kitchen is refused. A kitchen that
//! went down with no restart (a `kitchen suspend` in
//! Terminal, a crash) stays down and is forgotten, so a later restart doesn't bring it back
//! either; so does one when the boot time can't be read. A boot time that moved by less than
//! `RESTART_GAP` is a clock change, not a restart. Yoke forgets a kitchen when it suspends one
//! itself (Stop), so Stop, a restart, then a Resume that leaves that project unticked keeps it
//! down.
//!
//! A busy Mac can be too slow for a reopen. One that timed out is asked again after each of
//! `RETRY_AFTER`. Its supervisor may come up late, with nobody left to start its agents: a kitchen
//! that answers with every saved agent exited isn't running, and is reopened too, unless Yoke saw
//! its agents run since that Mac booted (`agents_gone`). Any other failure stays until the kitchen
//! is seen running or Yoke is opened again, which asks once more. Start agents is offered where
//! that Kitchen can do it safely. The file is read once per run and kept in memory after, so an edit
//! to it while Yoke runs is overwritten.

use crate::bridge::{BridgeError, KitchenBridge};
use crate::store::KitchenRef;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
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

/// `sysctl` on a Mac, run on the Mac that runs the kitchen.
const SYSCTL: &str = "/usr/sbin/sysctl";

/// Each Mac's boot time as last read, and when a read last failed, by (app folder, host).
type Boots = HashMap<(PathBuf, String), (u64, Instant)>;
static BOOTS: Mutex<Option<Boots>> = Mutex::new(None);
static FAILED: Mutex<Option<HashMap<(PathBuf, String), Instant>>> = Mutex::new(None);

/// The kitchens this run has asked to reopen, by (app folder, host, name). What an earlier run left
/// unfinished or failed is asked once more.
static ASKED: Mutex<Option<HashSet<(PathBuf, String, String)>>> = Mutex::new(None);

/// `k` as its row in the file names it: a project can name the same kitchen by its id.
fn asked(dir: &Path, k: &KitchenRef) -> bool {
    let asked = ASKED.lock().unwrap_or_else(|e| e.into_inner());
    let key = (dir.to_path_buf(), k.host.clone(), k.name.clone());
    asked.as_ref().is_some_and(|all| all.contains(&key))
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

fn save(dir: &Path, seen: &[Seen]) {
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
    if let Err(e) = write() {
        eprintln!("yoke: couldn't save which kitchens run: {e}");
    }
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
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut seen = load(dir);
    let id = (!id.is_empty()).then(|| id.to_string());
    match seen.iter_mut().find(|s| s.is(k)) {
        Some(s)
            if s.phase == Phase::Running
                && s.agents_ran
                && s.id == id
                && (booted.is_none() || s.boot == booted) =>
        {
            return;
        }
        Some(s) => {
            s.phase = Phase::Running;
            s.agents_ran = true;
            s.id = id.or(s.id.take());
            s.boot = booted.or(s.boot);
        }
        None => seen.push(Seen {
            host: k.host.clone(),
            name: k.name.clone(),
            id,
            boot: booted,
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
    let before = seen.len();
    seen.retain(|s| !(s.host == host && (s.id.as_deref() == Some(id) || s.name == id)));
    if seen.len() != before {
        save(dir, &seen);
    }
}

/// `k`'s status failed with `e`. It is reopened only when its Mac has booted since Yoke saw it
/// running, and never while the person keeps it down (everything stopped, or a swarm the stop
/// suspended).
pub fn on_down(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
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
        if stop.suspended(k) {
            seen.remove(i);
            save(&dir, &seen);
        }
        return Down::NotRunning(e.to_string());
    }
    match seen[i].phase.clone() {
        Phase::Running => {
            let (Some(was), Some(now)) = (seen[i].boot, booted_now) else {
                // Can't tell whether its Mac restarted: it stays down, and is forgotten, so it is
                // recorded afresh once it runs again.
                seen.remove(i);
                save(&dir, &seen);
                return Down::NotRunning(e.to_string());
            };
            if now <= was + RESTART_GAP {
                // Down with no restart (a suspend in Terminal, a crash), or a clock change: it
                // stays down, and a later restart doesn't bring it back either.
                seen.remove(i);
                save(&dir, &seen);
                return Down::NotRunning(e.to_string());
            }
            reopen(b, stop, &mut seen, i, Some(now))
        }
        Phase::Reopening { .. } | Phase::Failed { .. } if !asked(&dir, &seen[i].kitchen()) => {
            reopen(b, stop, &mut seen, i, None)
        }
        Phase::Reopening { since } => {
            if now_ms().saturating_sub(since) < STARTING_FOR.as_millis() as u64 {
                return Down::Starting;
            }
            let problem = format!(
                "It was asked to start again but still isn't running after {} minutes: {e}",
                STARTING_FOR.as_secs() / 60
            );
            seen[i].phase = Phase::Failed {
                problem: problem.clone(),
            };
            save(&dir, &seen);
            Down::Failed(problem)
        }
        Phase::Failed { problem } => Down::Failed(problem),
    }
}

/// Reopen `seen[i]`, whose Mac booted at `boot` when that was read.
fn reopen(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    seen: &mut [Seen],
    i: usize,
    boot: Option<u64>,
) -> Down {
    let dir = b.store().dir();
    let (before, was) = (seen[i].phase.clone(), seen[i].boot);
    seen[i].boot = boot.or(was);
    seen[i].phase = Phase::Reopening { since: now_ms() };
    save(dir, seen);
    ASKED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashSet::new)
        .insert((
            dir.to_path_buf(),
            seen[i].host.clone(),
            seen[i].name.clone(),
        ));
    reopen_later(b, stop, &seen[i], before, was);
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
        _ if !asked(&dir, &seen[i].kitchen()) => Some(reopen(b, stop, &mut seen, i, None)),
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
            let reopening = load(b.store().dir())
                .iter()
                .any(|seen| seen.is(&kitchen) && matches!(seen.phase, Phase::Reopening { .. }));
            if !held
                && !checked_in(&st)
                && (reopening
                    || with_opened(b.store().dir(), &kitchen, |all, key| all.contains_key(&key)))
            {
                return Err(Down::Failed(
                    "The agents did not become ready after starting. Use Start agents in this project to try again safely."
                        .into(),
                ));
            }
            // A read that answers while the stop holds this swarm (one begun before its
            // suspend) doesn't make it Yoke's to reopen.
            if !stop.suspended(&kitchen) {
                if !all_exited(&st) {
                    seen_running(b, &kitchen, &st.kitchen_id);
                    if !held && reopening && st.awaiting_release.is_some() {
                        hand_out_later(b, stop, project);
                    }
                } else if !st.kitchen_id.is_empty() {
                    if let Err(e) = keep_id(b.store().dir(), &kitchen, &st.kitchen_id) {
                        eprintln!("yoke: could not save the kitchen identity: {e}");
                    }
                }
            }
            Ok(st)
        }
        Err(e) => Err(on_down(b, stop, &kitchen, e)),
    }
}

/// A lead Yoke reopened checked in after Yoke had stopped asking: hand out the work that waits for
/// it, as the start itself would have. Called once, by the read that first finds it running.
fn hand_out_later(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    project: &crate::store::Project,
) {
    let (b, stop, id) = (Arc::clone(b), Arc::clone(stop), project.id.clone());
    crate::stop::spawn("kitchen-hand-out", move || {
        if let Err(e) = crate::agents_start::hand_out(&b, &stop, &id) {
            eprintln!("yoke: couldn't hand out the work that waited for a late start: {e}");
        }
    });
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
/// two, leaves its old boot and phase so Resume can retry. Older engines refuse.
fn reopen_later(
    b: &Arc<KitchenBridge>,
    stop: &Arc<crate::stop::Stop>,
    s: &Seen,
    before: Phase,
    boot_before: Option<u64>,
) {
    let (b, stop, mut s) = (Arc::clone(b), Arc::clone(stop), s.clone());
    crate::stop::spawn("kitchen-revive", move || {
        let k = s.kitchen();
        let dir = b.store().dir().to_path_buf();
        let mut waits = RETRY_AFTER.iter();
        eprintln!(
            "yoke: kitchen {} on {} is not open; starting it again",
            k.name, k.host
        );
        let answer = loop {
            let (why, wait) = match (try_reopen(&b, &stop, &s), waits.next()) {
                (Tried::Slow(why), Some(wait)) => (why, *wait),
                (Tried::Slow(why), None) => break Some(Err(why)),
                (Tried::Ended(answer), _) => break Some(answer),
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
    /// It took too long. `resume-only` can be asked again: it replaces no agent.
    Slow(BridgeError),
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
        Ok(true) => brought_back(b, stop, &k, s.id.as_deref()),
        Ok(false) => Tried::Ended(Err(BridgeError::Refused("This Mac cannot safely bring saved agents back yet. Update Yoke on that Mac, then use Start agents in this project.".into()))),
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
            if code == "start_timed_out" {
                Tried::Slow(why)
            } else {
                Tried::Ended(Err(why))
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
        Started::Unsupported => Tried::Ended(Err(failed(
            "its agents can't be started safely there".into(),
        ))),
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
                .filter(|c| c[0] == "resume-only")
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
    /// with, and `lists` what `ls` prints.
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
  open) : > "$root/up"; exit 0 ;;
  suspend) rm -f "$root/up"; exit 0 ;;
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  ls)
    if [ -e "$root/away" ]; then mv "$root/away" "$root/dropped"; exit 1; fi
    if [ -e "$root/slow-ls" ] && [ ! -e "$root/listing" ]; then : > "$root/listing"; while [ -e "$root/slow-ls" ]; do sleep 0.05; done; fi
    ops='"resume-only","start-delivery"'; [ -e "$root/old" ] && ops='"open"'
    echo "{\"operations\":[$ops],\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up}]}"; exit 0 ;;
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
    fn a_restart_on_an_old_kitchen_refuses_without_changing_saved_agents() {
        let (f, k) = restarted_on_new("local");
        fs::write(f.path("old"), "").unwrap();
        fs::write(f.path("saved-conversation"), b"saved-session-123").unwrap();
        assert!(matches!(read(&f, &k), Err(Down::Starting)));
        until("unsupported Kitchen is reported", || {
            matches!(phase(&f.b, &k), Some(Phase::Failed { .. }))
        });
        assert!(!f.path("up").exists());
        assert_eq!(
            fs::read(f.path("saved-conversation")).unwrap(),
            b"saved-session-123"
        );
        assert!(f
            .calls()
            .iter()
            .all(|c| !matches!(c[0].as_str(), "open" | "resume-only" | "start-delivery")));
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
        let (f, k) = restarted_on_new("local");
        fs::write(
            f.path("kitchen-hook"),
            r#"ready=false; [ -e "$(dirname "$0")/ready" ] && ready=true
case "$1" in
  status) echo "{\"kitchen_id\":\"i1\",\"delivery\":{\"awaiting_release\":\"a7\"},\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"idle\",\"ready\":$ready}]}"; exit 0 ;;
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  *) exit 99 ;;
esac
"#,
        )
        .unwrap();
        let handed = || {
            let calls = f.calls();
            let sent = calls.iter().filter(|c| c[0] == "start-delivery");
            sent.map(|c| c[1].clone()).collect::<Vec<_>>()
        };
        let mut seen = load(f.b.store().dir());
        seen[0].phase = Phase::Reopening { since: 0 };
        save(f.b.store().dir(), &seen);
        // Yoke stopped asking: the window says so, and nothing goes out.
        assert!(matches!(read(&f, &k), Err(Down::Failed(_))));
        assert!(handed().is_empty());
        fs::write(f.path("ready"), "").unwrap();
        read(&f, &k).unwrap();
        until("the work goes out", || !handed().is_empty());
        // Once: work held later is for a person to hand out.
        for _ in 0..3 {
            read(&f, &k).unwrap();
        }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(handed(), ["a7"]);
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

    /// A kitchen whose supervisor is too slow for its first `slow` starts: each fails as Kitchen's
    /// does, and leaves the supervisor up (`super`) with both its agents exited. With
    /// `gone` every start is refused.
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
  start-delivery) echo '{"code":"released"}'; exit 0 ;;
  suspend) rm -f "$root/up" "$root/super"; exit 0 ;;
  ls) echo "{\"operations\":[\"resume-only\",\"start-delivery\"],\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up}]}"; exit 0 ;;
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
        ASKED
            .lock()
            .unwrap()
            .get_or_insert_with(HashSet::new)
            .retain(|(d, ..)| d != dir);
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
        ASKED
            .lock()
            .unwrap()
            .get_or_insert_with(HashSet::new)
            .insert((
                f.b.store().dir().to_path_buf(),
                k.host.clone(),
                k.name.clone(),
            ));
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
}
