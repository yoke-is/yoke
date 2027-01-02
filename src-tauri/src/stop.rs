//! The global stop: one key stops everything, Resume undoes it. Stopped is a state saved in
//! `stopped.json` in the app's data folder, so a relaunch stays stopped; a file that can't be
//! read counts as stopped. While stopped, commands that start work are refused (`refused`).
//! Each piece that halts on the stop moves out of `STILL_RUNNING`, which the bar shows as it is,
//! so the window never says more stopped than did.

use crate::bridge::{BridgeError, KitchenInfo};
use crate::store::KitchenRef;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

pub const FILE: &str = "stopped.json";

/// The kitchens a Resume still has to reopen, kept until each reopen succeeds, so neither a
/// failed reopen nor a quit midway loses one.
pub const REOPEN_FILE: &str = "reopening.json";

/// What keeps running while stopped, as the bar names it. Terminals are the person's own and
/// always keep running; agents stop with their kitchens, each shown in `StopState::kitchens`.
pub const STILL_RUNNING: &[&str] = &["Terminals"];

use std::time::Duration;

/// How long Resume waits before each new try at reopening a kitchen whose Mac couldn't be
/// reached: a Mac's name often fails to resolve for a moment after the network changes. The
/// failure shows only once these are used up, a little over three minutes in all.
const REOPEN_WAITS: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(60),
    Duration::from_secs(120),
];

/// How long one kitchen gets to suspend before it counts as unreachable.
pub const SUSPEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// What saved the stop: a key (⌘. in the window or ⌃⌥⌘. anywhere), the button, the menu, or
/// the paired phone.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Stopped {
    /// Milliseconds since the epoch.
    pub at: u64,
    pub by: String,
    /// Every kitchen behind the person's projects, as this stop found and left it. An entry is
    /// never dropped while stopped, so a kitchen this stop suspended is always reopened.
    #[serde(default)]
    pub kitchens: Vec<KitchenStop>,
    /// A pass over the project kitchens has finished during this stop. False after an
    /// unreadable or older `stopped.json`, until the person asks again.
    #[serde(default)]
    pub checked: bool,
    /// Why the last pass couldn't find the project kitchens at all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kitchens_problem: Option<String>,
}

/// Whether a kitchen ran when the stop first reached it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Before {
    Running,
    Suspended,
}

/// Where the stop left a kitchen.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// Asked, no answer yet.
    Pending,
    Suspended,
    /// It answered and is still running.
    Running,
    /// Its host didn't answer, or it didn't within `SUSPEND_TIMEOUT`.
    Unreachable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct KitchenStop {
    pub host: String,
    /// As the project names it (a name or an id).
    pub name: String,
    /// Kitchen's own id, once a listing showed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Written once, the first time the stop learns it; unknown while its host never answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<Before>,
    pub result: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    /// When a reopen last failed, in milliseconds since the epoch, so a failure saved before a
    /// relaunch or an update shows its age.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_at: Option<u64>,
    /// The project's name for this kitchen, when `name` is its id because a namesake has the row
    /// under that name (`suspend_started`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub called: Option<String>,
}

impl KitchenStop {
    fn is(&self, k: &KitchenRef) -> bool {
        self.host == k.host && self.name == k.name
    }

    /// `k` names this kitchen, by its project's name for it or by kitchen's id.
    fn names(&self, k: &KitchenRef) -> bool {
        self.host == k.host
            && !k.name.is_empty()
            && (self.name == k.name
                || self.id.as_deref() == Some(k.name.as_str())
                || self.called.as_deref() == Some(k.name.as_str()))
    }

    /// What the person is shown.
    fn shown(&self) -> &str {
        self.called.as_deref().unwrap_or(&self.name)
    }

    /// Resume reopens only what this stop suspended.
    pub fn reopens(&self) -> bool {
        self.before == Some(Before::Running) && self.result == Outcome::Suspended
    }

    fn kitchen(&self) -> KitchenRef {
        KitchenRef {
            host: self.host.clone(),
            name: self.name.clone(),
        }
    }
}

/// The kitchens behind the person's own projects, and the calls that suspend and reopen them.
/// `KitchenBridge` runs them with `kitchen` on this Mac or over ssh; tests use a fake.
pub trait Kitchens: Send + Sync {
    /// Each kitchen a project uses, once; an empty name is a kitchen Yoke couldn't find yet.
    fn targets(&self) -> Result<Vec<KitchenRef>, String>;
    /// The targets, plus why the list may be missing a running swarm. The list is still
    /// stopped; the warning tells the person that something else may still run.
    fn targets_and_warning(&self) -> Result<(Vec<KitchenRef>, Option<String>), String> {
        self.targets().map(|t| (t, None))
    }
    fn list(&self, host: &str) -> Result<Vec<KitchenInfo>, BridgeError>;
    /// `kitchen suspend` on kitchen `id` of `host`, within `SUSPEND_TIMEOUT`.
    fn suspend(&self, host: &str, id: &str) -> Result<(), BridgeError>;
    /// Start `k` at once, in the kitchen turn, for a provider whose `brings_back` says no.
    fn reopen(&self, k: &KitchenRef, id: Option<&str>) -> Result<(), BridgeError>;
    /// Whether `bring_back` is to start the agents on `host`, and not `reopen`.
    fn brings_back(&self, _host: &str) -> Result<bool, BridgeError> {
        Ok(false)
    }
    /// `agents_start::bring_back` on `k`, outside the kitchen turn: it can take a minute. None when
    /// a stop ended it.
    fn bring_back(
        &self,
        _stop: &Arc<Stop>,
        _k: &KitchenRef,
        _id: Option<&str>,
    ) -> Option<Result<(), String>> {
        Some(Err("this Kitchen can't".into()))
    }
}

/// What the window shows.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct StopState {
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// What keeps running while stopped.
    pub running: Vec<String>,
    /// Each project kitchen and where the stop left it.
    pub kitchens: Vec<KitchenStop>,
    /// `swept`, and nothing is still `finishing`. Resume may run.
    pub settled: bool,
    /// Local cleanup is complete and every kitchen has answered or timed out.
    #[serde(skip)]
    pub swept: bool,
    /// Work that had begun and can't be called back, which the stop waits for.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub finishing: Vec<String>,
    /// A pass over the project kitchens has finished during this stop.
    pub checked: bool,
    /// Why the project kitchens couldn't be found.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kitchens_problem: Option<String>,
    /// Kitchens the last Resume couldn't reopen, with why.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub not_reopened: Vec<String>,
    /// When the oldest of those failed, in milliseconds since the epoch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_reopened_at: Option<u64>,
    /// Kitchens Yoke stopped and left suspended because no project uses them any more.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub left_suspended: Vec<String>,
    /// False when the stop couldn't be saved, so a relaunch won't stay stopped.
    pub saved: bool,
    /// Whether ⌃⌥⌘. works system-wide; false when macOS refused it (another app holds it).
    pub global_key: bool,
    /// While stopped: this Mac's node was asked to stop its agents and hasn't confirmed it, so
    /// they may still run. Yoke keeps asking (`node_local::Follower`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub node_unconfirmed: bool,
}

/// The lock is held while the listener is told, so a Stop's word never overtakes a Resume's
/// still being heard.
type Listener = Arc<(Mutex<()>, Box<dyn Fn(bool) + Send + Sync>)>;
type Watcher = std::sync::Arc<dyn Fn() + Send + Sync>;

/// One kitchen job at a time: a stop's suspends wait for an earlier Resume's reopens, so a
/// kitchen being reopened is never taken for one that was already suspended.
#[derive(Default)]
struct Turn {
    busy: Mutex<bool>,
    freed: Condvar,
}

/// Gives the turn back when dropped, so a pass that panics doesn't hold it forever.
struct Held<'a>(&'a Turn);

impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.0.give();
    }
}

/// Counts background Stop work as finished when dropped, panic or not.
struct Passing<'a>(&'a AtomicUsize);

impl Drop for Passing<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Work a stop can't call back once it has begun, named in `StopState::finishing` until dropped: a
/// stop isn't settled, and Resume waits, while any is held.
pub struct UnderWay(Arc<Stop>, &'static str);

impl Drop for UnderWay {
    fn drop(&mut self) {
        {
            let mut held = self.0.held();
            if let Some(i) = held.iter().position(|w| *w == self.1) {
                held.swap_remove(i);
            }
        }
        if self.0.is_stopped() {
            self.0.changed();
        }
    }
}

impl Turn {
    fn hold(&self) -> Held<'_> {
        self.take();
        Held(self)
    }

    fn take(&self) {
        let mut busy = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        while *busy {
            busy = self.freed.wait(busy).unwrap_or_else(|e| e.into_inner());
        }
        *busy = true;
    }

    fn give(&self) {
        *self.busy.lock().unwrap_or_else(|e| e.into_inner()) = false;
        self.freed.notify_all();
    }
}

/// How many agents `Kitchens::bring_back` is starting for a Resume. A stop doesn't wait for these.
#[derive(Default)]
struct Starting {
    count: Mutex<usize>,
    ended: Condvar,
}

impl Starting {
    fn begin(&self) {
        *self.count.lock().unwrap_or_else(|e| e.into_inner()) += 1;
    }

    fn wait(&self) {
        let mut count = self.count.lock().unwrap_or_else(|e| e.into_inner());
        while *count > 0 {
            count = self.ended.wait(count).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// Counts one that `begin` counted as over when dropped, panic or not.
struct StartingOne<'a>(&'a Starting);

impl Drop for StartingOne<'_> {
    fn drop(&mut self) {
        *self.0.count.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        self.0.ended.notify_all();
    }
}

pub struct Stop {
    dir: PathBuf,
    saved: Mutex<Option<Stopped>>,
    flag: AtomicBool,
    /// How many times everything was stopped since launch.
    stops: std::sync::atomic::AtomicU64,
    unsaved: AtomicBool,
    listeners: Mutex<Vec<Listener>>,
    /// Held while a governed piece halts or resumes.
    turning: Mutex<()>,
    global_key: AtomicBool,
    /// This Mac's node didn't take the last Stop it was sent.
    node_unconfirmed: AtomicBool,
    kitchens: OnceLock<Arc<dyn Kitchens>>,
    kitchen_turn: Turn,
    starting: Starting,
    cleanup: OnceLock<Watcher>,
    /// Suspend passes and local cleanup still running. Resume waits for both.
    passing: AtomicUsize,
    /// What each `UnderWay` still held is for. Resume waits for these too.
    under_way: Mutex<Vec<&'static str>>,
    /// Kitchens a Resume suspended and hasn't reopened yet, as `REOPEN_FILE` holds them: no
    /// problem while a reopen is under way, the reason once one failed.
    reopening: Mutex<Vec<KitchenStop>>,
    /// Kitchens dropped from that list because no project uses them, named on the bar until
    /// the next stop.
    dropped: Mutex<Vec<String>>,
    watchers: Mutex<Vec<Watcher>>,
    /// `REOPEN_WAITS`, shortened by tests.
    reopen_waits: Mutex<Vec<Duration>>,
    /// Run by the next Resume once the stop is cleared, before it tells anyone.
    #[cfg(test)]
    before_resume_tells: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// The stop as one press sees it (`Stop::pressed`): a Stop after the press ends it for good, so
/// Resume doesn't let it go on.
pub struct Pressed<'a> {
    stop: &'a Stop,
    before: u64,
}

impl Pressed<'_> {
    /// Whether everything is stopped, or was at any time since the press.
    pub fn is_stopped(&self) -> bool {
        self.stop.is_stopped() || self.stop.stops.load(Ordering::SeqCst) != self.before
    }

    /// Whether everything is stopped at this moment.
    pub fn is_stopped_now(&self) -> bool {
        self.stop.is_stopped()
    }
}

/// The key that stops everything from anywhere, as the global-shortcut plugin reads it: ⌃⌥⌘.
pub const GLOBAL_KEY: &str = "Control+Option+Command+Period";

/// The app menu's Stop item.
pub const MENU_ID: &str = "stop-everything";

/// Whether `dir` holds a saved stop, for a tool that only reads: a file it can't read is an error,
/// left where it is, and the kitchens still to reopen aren't looked at.
pub fn is_saved(dir: &Path) -> std::io::Result<bool> {
    Ok(crate::store::read_json::<Stopped>(&dir.join(FILE))?.is_some())
}

impl Stop {
    /// The state `dir` holds. An unreadable `stopped.json` is kept as `stopped.json.unreadable`
    /// and replaced by a readable one: it counts as stopped, now and after a relaunch.
    pub fn load(dir: &Path) -> Stop {
        let path = dir.join(FILE);
        let saved = match crate::store::read_json::<Stopped>(&path) {
            Ok(s) => s.map(|mut s| {
                // Yoke quit before these answered: Retry asks again.
                for k in s
                    .kitchens
                    .iter_mut()
                    .filter(|k| k.result == Outcome::Pending)
                {
                    k.result = Outcome::Unreachable;
                    k.problem = Some("Yoke quit before it answered".into());
                }
                s
            }),
            Err(e) => {
                eprintln!("stop: {e}; counted as stopped");
                // An earlier unreadable copy is kept too.
                let mut keep = dir.join(format!("{FILE}.unreadable"));
                let mut n = 1;
                while keep.exists() {
                    n += 1;
                    keep = dir.join(format!("{FILE}.{n}.unreadable"));
                }
                let _ = std::fs::rename(&path, keep);
                let s = Stopped {
                    at: now(),
                    by: "unreadable".into(),
                    kitchens: Vec::new(),
                    checked: false,
                    kitchens_problem: None,
                };
                if let Err(e) = crate::store::write_json(&path, &s) {
                    eprintln!("stop: couldn't save {}: {e}", path.display());
                }
                Some(s)
            }
        };
        let reopening = load_reopening(dir);
        Stop {
            dir: dir.to_path_buf(),
            flag: AtomicBool::new(saved.is_some()),
            stops: Default::default(),
            unsaved: AtomicBool::new(false),
            turning: Mutex::new(()),
            global_key: AtomicBool::new(false),
            node_unconfirmed: AtomicBool::new(false),
            saved: Mutex::new(saved),
            listeners: Mutex::new(Vec::new()),
            kitchens: OnceLock::new(),
            kitchen_turn: Turn::default(),
            starting: Starting::default(),
            cleanup: OnceLock::new(),
            passing: AtomicUsize::new(0),
            under_way: Mutex::new(Vec::new()),
            reopening: Mutex::new(reopening),
            dropped: Mutex::new(Vec::new()),
            watchers: Mutex::new(Vec::new()),
            reopen_waits: Mutex::new(REOPEN_WAITS.to_vec()),
            #[cfg(test)]
            before_resume_tells: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn set_reopen_waits(&self, waits: &[Duration]) {
        *self.reopen_waits.lock().unwrap() = waits.to_vec();
    }

    /// Sleep for `d`, or less when everything is stopped meanwhile. False when stopped.
    pub(crate) fn wait_unless_stopped(&self, d: Duration) -> bool {
        let end = std::time::Instant::now() + d;
        loop {
            if self.is_stopped() {
                return false;
            }
            let left = end.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return true;
            }
            std::thread::sleep(left.min(Duration::from_millis(100)));
        }
    }

    /// Check whether `e` can come back safely. An older Kitchen refuses without starting
    /// anything. With `patient`, a Mac that cannot be reached is asked again after each wait,
    /// until it answers or everything is stopped. A slow capability read is retryable too;
    /// an unconfirmed host key waits on a person. A running supervisor alone proves nothing
    /// about whether the saved lead is ready or its waiting work was released.
    fn reopen_one(&self, k: &dyn Kitchens, e: &KitchenStop, patient: bool) -> Result<bool, String> {
        let waits = if patient {
            self.reopen_waits.lock().unwrap().clone()
        } else {
            Vec::new()
        };
        let mut waits = waits.into_iter();
        let retryable = |err: &BridgeError| {
            matches!(err, BridgeError::Unreachable(_))
                && !crate::bridge::host_key_unconfirmed_error(err)
        };
        // Asking what its Kitchen can do starts nothing, so one that was only slow is asked again.
        let slow = |err: &BridgeError| matches!(err, BridgeError::Timeout(_));
        let mut asking = false;
        let this = |i: &KitchenInfo| match e.id.as_deref() {
            Some(id) => i.id == id,
            None => i.name == e.name,
        };
        let mut retrying = false;
        loop {
            let listed = retrying.then(|| k.list(&e.host));
            let running =
                matches!(&listed, Some(Ok(list)) if list.iter().any(|i| i.running && this(i)));
            let answer = match listed {
                Some(Err(err)) if retryable(&err) => Err(err),
                // One that runs may still have its Concierge to start or its work to hand out,
                // which `bring_back` sees to.
                _ => match k.brings_back(&e.host) {
                    // Synchronous providers can confirm their completed start this way.
                    Ok(false) if running => Ok(false),
                    Ok(false) => k.reopen(&e.kitchen(), e.id.as_deref()).map(|()| false),
                    safely => {
                        asking = true;
                        safely
                    }
                },
            };
            match answer {
                Err(err) if retryable(&err) || asking && slow(&err) => {
                    asking = false;
                    let Some(wait) = waits.next() else {
                        return Err(err.to_string());
                    };
                    eprintln!(
                        "stop: couldn't reach {} to reopen kitchen {}, trying again in {}s: {err}",
                        e.host,
                        e.name,
                        wait.as_secs()
                    );
                    if !self.wait_unless_stopped(wait) {
                        return Err("everything was stopped again".into());
                    }
                    retrying = true;
                }
                r => return r.map_err(|e| e.to_string()),
            }
        }
    }

    /// Where the stop finds the person's kitchens. Without it a stop leaves kitchens alone.
    pub fn set_kitchens(&self, k: Arc<dyn Kitchens>) {
        let _ = self.kitchens.set(k);
    }

    /// Finish slow local work after telling the window about Stop. Resume waits for it.
    pub(crate) fn set_cleanup(&self, f: impl Fn() + Send + Sync + 'static) {
        let _ = self.cleanup.set(Arc::new(f));
    }

    /// The saved stop, even after a panic while it was held: a broken pass must not take the
    /// bar or Resume down with it.
    fn saved(&self) -> std::sync::MutexGuard<'_, Option<Stopped>> {
        self.saved.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_stopped(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// Whether nothing has been stopped since this was called, a stop already resumed included:
    /// what was asked for before a Stop isn't done after it.
    pub fn unstopped_since(self: &Arc<Self>) -> impl Fn() -> bool {
        let (me, before) = (Arc::clone(self), self.stops.load(Ordering::SeqCst));
        move || !me.is_stopped() && me.stops.load(Ordering::SeqCst) == before
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Vec<&'static str>> {
        self.under_way.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Count work as under way; `what` names it for people. Take it before asking whether anything
    /// is stopped: then either the answer is yes, or a stop that comes later isn't settled until
    /// this is dropped.
    pub fn under_way(self: &Arc<Self>, what: &'static str) -> UnderWay {
        self.held().push(what);
        UnderWay(Arc::clone(self), what)
    }

    /// The stop as something pressed now sees it, for as long as that takes.
    pub fn pressed(&self) -> Pressed<'_> {
        Pressed {
            stop: self,
            before: self.stops.load(Ordering::SeqCst),
        }
    }

    /// The same Stop fence for an operation that borrows this Stop until it finishes.
    pub fn unstopped_while_borrowed(&self) -> impl Fn() -> bool + '_ {
        let before = self.stops.load(Ordering::SeqCst);
        move || !self.is_stopped() && self.stops.load(Ordering::SeqCst) == before
    }

    pub fn state(&self) -> StopState {
        let saved = self.saved().clone();
        let kitchens = saved
            .as_ref()
            .map(|s| s.kitchens.clone())
            .unwrap_or_default()
            .into_iter()
            .map(|k| KitchenStop {
                name: k.shown().to_string(),
                ..k
            })
            .collect::<Vec<_>>();
        let checked = saved.as_ref().is_some_and(|s| s.checked);
        let kitchens_problem = saved.as_ref().and_then(|s| s.kitchens_problem.clone());
        let swept = self.passing.load(Ordering::SeqCst) == 0
            && kitchens.iter().all(|k| k.result != Outcome::Pending);
        let mut finishing: Vec<String> = self.held().iter().map(|w| w.to_string()).collect();
        finishing.sort();
        finishing.dedup();
        let reopening = self.reopening().clone();
        StopState {
            stopped: saved.is_some(),
            at: saved.as_ref().map(|s| s.at),
            by: saved.map(|s| s.by),
            running: STILL_RUNNING.iter().map(|s| s.to_string()).collect(),
            kitchens,
            settled: swept && finishing.is_empty(),
            swept,
            finishing,
            checked,
            kitchens_problem,
            not_reopened: reopening
                .iter()
                .filter_map(|e| {
                    Some(format!(
                        "{} on {}: {}",
                        e.shown(),
                        e.host,
                        e.problem.as_ref()?
                    ))
                })
                .collect(),
            not_reopened_at: reopening
                .iter()
                .filter(|e| e.problem.is_some())
                .filter_map(|e| e.failed_at)
                .min(),
            left_suspended: self.dropped.lock().unwrap().clone(),
            saved: !self.unsaved.load(Ordering::SeqCst),
            global_key: self.global_key.load(Ordering::SeqCst),
            node_unconfirmed: self.flag.load(Ordering::SeqCst)
                && self.node_unconfirmed.load(Ordering::SeqCst),
        }
    }

    /// Whether `k` (by name or id) is a kitchen this stop has suspended, with any namesake it
    /// also has a row for.
    pub fn suspended(&self, k: &KitchenRef) -> bool {
        self.saved().as_ref().is_some_and(|s| {
            let mut rows = s.kitchens.iter().filter(|e| e.names(k)).peekable();
            rows.peek().is_some() && rows.all(|e| e.result == Outcome::Suspended)
        })
    }

    /// `f()` whenever anything the bar shows changes.
    pub fn watch(&self, f: impl Fn() + Send + Sync + 'static) {
        self.watchers.lock().unwrap().push(std::sync::Arc::new(f));
    }

    fn changed(&self) {
        let watchers: Vec<Watcher> = self.watchers.lock().unwrap().clone();
        for f in watchers {
            f();
        }
    }

    /// Record whether this Mac's node failed to take the last Stop, or one that ran here isn't
    /// running to take it (`true`), or took it, never ran here, or was sent a Resume since
    /// (`false`). The bar is told when that changes.
    pub fn set_node_unconfirmed(&self, unconfirmed: bool) {
        if self.node_unconfirmed.swap(unconfirmed, Ordering::SeqCst) != unconfirmed {
            self.changed();
        }
    }

    /// Record whether macOS took ⌃⌥⌘., for Settings.
    pub fn set_global_key(&self, works: bool) {
        self.global_key.store(works, Ordering::SeqCst);
    }

    /// `f(true)` on each stop, `f(false)` on each resume, one call at a time. A stop pressed as a
    /// Resume finishes is the last `f` hears: what that Resume hasn't told yet is left out. The
    /// stop waits for an `f(false)` under way, so `f` must return soon, and never stop or resume
    /// itself.
    pub fn subscribe(&self, f: impl Fn(bool) + Send + Sync + 'static) {
        let listener = Arc::new((Mutex::new(()), Box::new(f) as Box<_>));
        self.listeners.lock().unwrap().push(listener);
    }

    /// Stop everything: in-process pieces at once, then every project kitchen in parallel, off
    /// the caller's thread. Stopping while stopped keeps the first stop's time and cause, and
    /// asks again only the kitchens not yet suspended. The flag is set even if the file can't
    /// be written: stopping must not fail.
    pub fn stop(self: &Arc<Self>, by: &str) -> StopState {
        let (first, cleanup) = {
            let mut saved = self.saved();
            if saved.is_none() {
                let s = Stopped {
                    at: now(),
                    by: by.to_string(),
                    kitchens: Vec::new(),
                    checked: false,
                    kitchens_problem: None,
                };
                *saved = Some(s);
                self.save(&saved);
                self.stops.fetch_add(1, Ordering::SeqCst);
                self.flag.store(true, Ordering::SeqCst);
                let cleanup = self.cleanup.get().cloned();
                if cleanup.is_some() {
                    self.passing.fetch_add(1, Ordering::SeqCst);
                }
                (true, cleanup)
            } else {
                (false, None)
            }
        };
        if first {
            eprintln!("stop: everything stopped ({by})");
            self.dropped.lock().unwrap().clear();
            self.tell(|| Some(true));
        }
        if let Some(k) = self.kitchens.get() {
            self.passing.fetch_add(1, Ordering::SeqCst);
            let (me, k) = (Arc::clone(self), Arc::clone(k));
            // one-shot: one pass over the project kitchens; each call ends within its timeout
            std::thread::spawn(move || {
                {
                    let _counted = Passing(&me.passing);
                    let _turn = me.kitchen_turn.hold();
                    let pass = std::panic::AssertUnwindSafe(|| me.suspend_pass(&*k));
                    if let Err(e) = std::panic::catch_unwind(pass) {
                        let why = e
                            .downcast_ref::<&str>()
                            .map(|s| s.to_string())
                            .or_else(|| e.downcast_ref::<String>().cloned())
                            .unwrap_or_else(|| "unknown cause".into());
                        eprintln!("stop: the pass over the kitchens failed: {why}");
                        me.failed_check();
                    }
                    me.unanswered();
                }
                me.changed();
            });
        }
        self.changed();
        if let Some(cleanup) = cleanup {
            let me = Arc::clone(self);
            // one-shot: finishes local cancellation after the window has been notified
            std::thread::spawn(move || {
                {
                    let _counted = Passing(&me.passing);
                    cleanup();
                }
                me.changed();
            });
        }
        self.state()
    }

    /// Stop, then wait up to `limit` for the pass over the kitchens to settle, and say where it
    /// got: the state when it settled, or when the wait ran out.
    pub fn stop_and_wait(self: &Arc<Self>, by: &str, limit: std::time::Duration) -> StopState {
        self.stop(by);
        let until = std::time::Instant::now() + limit;
        loop {
            let st = self.state();
            if st.settled || std::time::Instant::now() >= until {
                return st;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    /// A pass that broke off has checked nothing it can vouch for.
    fn failed_check(&self) {
        let mut saved = self.saved();
        if let Some(s) = saved.as_mut() {
            s.checked = false;
            s.kitchens_problem = Some("Yoke's check of the swarms broke off".into());
        }
        self.save(&saved);
    }

    /// After a pass: a kitchen still waiting for an answer won't get one, so Retry may ask again
    /// and Resume isn't held forever.
    fn unanswered(&self) {
        let mut saved = self.saved();
        let Some(s) = saved.as_mut() else { return };
        let mut any = false;
        for k in s
            .kitchens
            .iter_mut()
            .filter(|k| k.result == Outcome::Pending)
        {
            k.result = Outcome::Unreachable;
            k.problem = Some("Yoke's check ended without an answer".into());
            any = true;
        }
        if any {
            self.save(&saved);
        }
    }

    /// Write the stop to `stopped.json`; a failure is shown, not fatal.
    fn save(&self, saved: &Option<Stopped>) {
        let Some(s) = saved else { return };
        match crate::store::write_json(&self.dir.join(FILE), s) {
            Ok(()) => self.unsaved.store(false, Ordering::SeqCst),
            Err(e) => {
                eprintln!("stop: couldn't save {FILE}, so a relaunch won't stay stopped: {e}");
                self.unsaved.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Suspend every project kitchen not yet suspended, in parallel, recording each answer.
    fn suspend_pass(&self, k: &dyn Kitchens) {
        let (targets, warning) = match k.targets_and_warning() {
            Ok(t) => t,
            Err(e) => {
                eprintln!("stop: couldn't find the project kitchens: {e}");
                let mut saved = self.saved();
                if let Some(s) = saved.as_mut() {
                    s.kitchens_problem = Some(e);
                    s.checked = false;
                }
                self.save(&saved);
                return;
            }
        };
        self.suspend_targets(k, &targets);
        let mut saved = self.saved();
        if let Some(s) = saved.as_mut() {
            s.checked = true;
            s.kitchens_problem = warning;
        }
        self.save(&saved);
    }

    fn suspend_targets(&self, k: &dyn Kitchens, targets: &[KitchenRef]) {
        let todo: Vec<KitchenStop> = {
            let mut saved = self.saved();
            let Some(s) = saved.as_mut() else { return };
            for t in targets {
                if !s.kitchens.iter().any(|e| e.is(t)) {
                    s.kitchens.push(KitchenStop {
                        host: t.host.clone(),
                        name: t.name.clone(),
                        id: None,
                        before: None,
                        result: Outcome::Pending,
                        problem: None,
                        failed_at: None,
                        called: None,
                    });
                }
            }
            let mut todo = Vec::new();
            for e in s.kitchens.iter_mut() {
                let asked = targets.iter().any(|t| e.is(t)) || e.called.is_some();
                if e.result != Outcome::Suspended && asked {
                    e.result = Outcome::Pending;
                    e.problem = None;
                    todo.push(e.clone());
                }
            }
            self.save(&saved);
            todo
        };
        if todo.is_empty() {
            return;
        }
        self.changed();
        let mut hosts: Vec<&str> = todo.iter().map(|e| e.host.as_str()).collect();
        hosts.sort();
        hosts.dedup();
        // one-shot: one listing per host and one suspend per kitchen, in parallel
        std::thread::scope(|scope| {
            for host in hosts {
                let todo = &todo;
                // one-shot: lists one host, then suspends its kitchens in parallel
                scope.spawn(move || {
                    let mine: Vec<&KitchenStop> = todo.iter().filter(|e| e.host == host).collect();
                    let listed = match k.list(host) {
                        Ok(l) => l,
                        Err(e) => {
                            for m in mine {
                                self.record(
                                    m,
                                    None,
                                    None,
                                    Outcome::Unreachable,
                                    Some(e.to_string()),
                                );
                            }
                            return;
                        }
                    };
                    // one-shot: one suspend per kitchen of this host
                    std::thread::scope(|scope| {
                        for m in mine {
                            let listed = &listed;
                            // one-shot: suspends one kitchen, bounded by SUSPEND_TIMEOUT
                            scope.spawn(move || self.suspend_one(k, m, listed));
                        }
                    });
                });
            }
        });
    }

    /// Suspend the kitchen of `m`: the one with its id once that is known, and only before then
    /// the one its name means.
    fn suspend_one(&self, k: &dyn Kitchens, m: &KitchenStop, listed: &[KitchenInfo]) {
        if m.name.is_empty() {
            let why = format!("Yoke couldn't find this project's swarm on {}", m.host);
            self.record(m, None, None, Outcome::Unreachable, Some(why));
            return;
        }
        let named = pick(listed, &m.name);
        let info = match &m.id {
            Some(id) => listed.iter().find(|i| i.id == *id).cloned(),
            None => named.clone(),
        };
        let Some(info) = info else {
            if named.is_some_and(|i| i.running) {
                // Not the one this stop knows, so not its to suspend, nor to call stopped.
                // The next stop starts without an id, so it goes by the name again.
                let why =
                    "other agents with this name run there now; Resume, then Stop, to stop them";
                self.record(m, None, None, Outcome::Running, Some(why.into()));
                return;
            }
            // Nothing of it on its host: nothing of it runs.
            let why = format!("not found on {}", m.host);
            self.record(
                m,
                None,
                Some(Before::Suspended),
                Outcome::Suspended,
                Some(why),
            );
            return;
        };
        let id = Some(info.id.clone());
        if !info.running {
            self.record(m, id, Some(Before::Suspended), Outcome::Suspended, None);
            return;
        }
        // Saved before asking, so a quit mid-call still knows this stop found it running.
        self.record(m, id.clone(), Some(Before::Running), Outcome::Pending, None);
        let (result, problem) = match k.suspend(&m.host, &info.id) {
            Ok(()) => (Outcome::Suspended, None),
            Err(e @ (BridgeError::Unreachable(_) | BridgeError::Timeout(_))) => {
                (Outcome::Unreachable, Some(e.to_string()))
            }
            Err(e) => (Outcome::Running, Some(e.to_string())),
        };
        self.record(m, id, Some(Before::Running), result, problem);
    }

    /// Record one kitchen's answer. `before` is kept from the first time it was learned.
    fn record(
        &self,
        m: &KitchenStop,
        id: Option<String>,
        before: Option<Before>,
        result: Outcome,
        problem: Option<String>,
    ) {
        {
            let mut saved = self.saved();
            let Some(s) = saved.as_mut() else { return };
            let Some(e) = s.kitchens.iter_mut().find(|e| e.is(&m.kitchen())) else {
                return;
            };
            if id.is_some() {
                e.id = id;
            }
            if e.before.is_none() {
                // Still suspended by an earlier stop whose Resume couldn't reopen it.
                let owed = self.reopening().iter().any(|r| r.is(&e.kitchen()));
                e.before = if owed { Some(Before::Running) } else { before };
            }
            e.result = result;
            e.problem = problem;
            eprintln!(
                "stop: kitchen {} on {}: {:?}{}",
                e.name,
                e.host,
                e.result,
                e.problem
                    .as_deref()
                    .map(|p| format!(" ({p})"))
                    .unwrap_or_default()
            );
            self.save(&saved);
        }
        self.changed();
    }

    /// Resume, and reopen the kitchens this stop suspended, off the caller's thread: in the kitchen
    /// turn with `Kitchens::reopen`, or outside it with `Kitchens::bring_back` where it can. Refused until every kitchen has answered, and when the saved stop can't
    /// be removed, since a relaunch would then be stopped again without the window saying so.
    /// `ticked` names more kitchens to reopen: after an unreadable `stopped.json` the person
    /// picks them, and only project kitchens are taken.
    pub fn resume(self: &Arc<Self>, ticked: &[KitchenRef]) -> Result<StopState, String> {
        const NOT_YET: &str = "Wait for Stop to finish, then Resume.";
        let seen = self.stops.load(Ordering::SeqCst);
        // Neither of these waits for the turn, which a reopen can hold for minutes.
        if !self.is_stopped() {
            return Ok(self.state());
        }
        let pending = |s: &Stopped| s.kitchens.iter().any(|k| k.result == Outcome::Pending);
        if self.passing.load(Ordering::SeqCst) > 0 || self.saved().as_ref().is_some_and(pending) {
            return Err(NOT_YET.into());
        }
        // Taken before the stop clears, so a stop pressed next waits for these reopens, and before
        // `saved`: whoever holds the turn may need `saved` to finish.
        let turn = self.kitchen_turn.hold();
        let reopen: Vec<KitchenStop>;
        let stops;
        {
            let mut saved = self.saved();
            let Some(s) = saved.as_ref() else {
                drop(saved);
                return Ok(self.state());
            };
            // Another stop, pressed while this waited its turn, isn't the one to resume.
            if self.passing.load(Ordering::SeqCst) > 0
                || !self.held().is_empty()
                || self.stops.load(Ordering::SeqCst) != seen
                || pending(s)
            {
                return Err(NOT_YET.into());
            }
            let mut r: Vec<KitchenStop> =
                s.kitchens.iter().filter(|k| k.reopens()).cloned().collect();
            for t in ticked {
                if !r.iter().any(|e| e.is(t)) {
                    let id = s
                        .kitchens
                        .iter()
                        .find(|e| e.is(t))
                        .and_then(|e| e.id.clone());
                    r.push(KitchenStop {
                        host: t.host.clone(),
                        name: t.name.clone(),
                        id,
                        before: None,
                        result: Outcome::Suspended,
                        problem: None,
                        failed_at: None,
                        called: None,
                    });
                }
            }
            for owed in self.reopening().iter() {
                if !r.iter().any(|e| e.is(&owed.kitchen())) {
                    r.push(KitchenStop {
                        problem: None,
                        ..owed.clone()
                    });
                }
            }
            for e in r.iter_mut() {
                e.problem = None;
                e.failed_at = None;
            }
            // Saved before the stop is removed, so a quit from here on still reopens them. A
            // list that can't be saved doesn't hold Resume up: it is kept in memory.
            let earlier = self.reopening().clone();
            if let Err(e) = self.save_reopening(&r) {
                eprintln!("stop: couldn't save {REOPEN_FILE}: {e}");
            }
            // A stop that was never saved has no file to remove.
            let removed = if self.unsaved.load(Ordering::SeqCst) {
                Ok(())
            } else {
                std::fs::remove_file(self.dir.join(FILE))
            };
            match removed {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    // Still stopped: the list stays as it was. Should this save fail too, the file
                    // keeps the refused Resume's list and a relaunch reopens those as well.
                    if let Err(e) = self.save_reopening(&earlier) {
                        eprintln!("stop: couldn't save {REOPEN_FILE}: {e}");
                    }
                    return Err(format!("Couldn't resume: {e}"));
                }
            }
            *self.reopening() = r.clone();
            reopen = r;
            *saved = None;
            stops = self.stops.load(Ordering::SeqCst);
            self.flag.store(false, Ordering::SeqCst);
            self.unsaved.store(false, Ordering::SeqCst);
        }
        eprintln!("stop: resumed");
        if let (false, Some(k)) = (reopen.is_empty(), self.kitchens.get()) {
            let (me, k) = (Arc::clone(self), Arc::clone(k));
            // The thread gives it back.
            std::mem::forget(turn);
            // one-shot: reopens the kitchens this stop suspended, once each
            std::thread::spawn(move || {
                {
                    // Taken by `resume` before the stop cleared.
                    let _turn = Held(&me.kitchen_turn);
                    me.reopen_all(&k, &reopen, ticked_only(&*k, &reopen), true);
                }
                me.changed();
            });
        } else {
            drop(turn);
        }
        #[cfg(test)]
        if let Some(f) = self.before_resume_tells.lock().unwrap().take() {
            f();
        }
        self.tell(|| (self.stops.load(Ordering::SeqCst) == stops).then_some(false));
        self.changed();
        Ok(self.state())
    }

    /// Wait until no kitchen reopen or suspend pass is under way. A Resume takes the turn before
    /// it tells anyone, so a piece that waits here in `settle` runs after that Resume's reopens.
    pub fn wait_for_reopens(&self) {
        drop(self.kitchen_turn.hold());
        self.starting.wait();
    }

    /// Bring back `e` off the caller's thread and outside the kitchen turn, so a stop pressed
    /// meanwhile suspends it at once, and it doesn't wait for another Mac that is away.
    fn bring_back_later(self: &Arc<Self>, k: &Arc<dyn Kitchens>, e: KitchenStop) {
        self.starting.begin();
        let (me, k) = (Arc::clone(self), Arc::clone(k));
        // one-shot: starts one kitchen's agents
        std::thread::spawn(move || {
            {
                let _counted = StartingOne(&me.starting);
                let answer = loop {
                    match k.bring_back(&me, &e.kitchen(), e.id.as_deref()) {
                        Some(answer) => break answer,
                        // Ended by a stop that was resumed since: this Resume's own stop is over,
                        // and that one's may have joined the start that ended.
                        None if !me.is_stopped() => {}
                        None => break Err("everything was stopped again".into()),
                    }
                };
                match answer {
                    Ok(()) => me.reopened(&e, Ok(())),
                    Err(why) => {
                        eprintln!(
                            "stop: couldn't bring back kitchen {} on {}: {why}",
                            e.name, e.host
                        );
                        me.not_reopened(&k.targets().ok(), &e, why);
                    }
                }
            }
            me.changed();
        });
    }

    /// Whether Resume still has `k` to reopen: it waits its turn, is being opened, or is on a Mac
    /// that couldn't be reached and is tried again. Not one whose reopen failed, or one left from
    /// a run of Yoke that quit.
    pub fn is_reopening(&self, k: &KitchenRef) -> bool {
        let owed = |r: &KitchenStop| r.names(k) && r.problem.is_none();
        let busy = *self
            .kitchen_turn
            .busy
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        busy && self.reopening().iter().any(owed)
    }

    /// Run `f`, a kitchen job on `k` outside Stop's own (reopening a kitchen that went down by
    /// itself), in the kitchen turn, unless everything is stopped or this stop suspended `k`
    /// once the turn is ours. A stop's pass waits for `f` to finish, as it waits for Resume's
    /// `Kitchens::reopen`s, then suspends what it opened.
    pub fn unless_stopped_in_turn<T>(&self, k: &KitchenRef, f: impl FnOnce() -> T) -> Option<T> {
        let _turn = self.kitchen_turn.hold();
        (!self.is_stopped() && !self.suspended(k)).then(f)
    }

    /// A start of `k`, whose kitchen is `id`, that began before this stop may have brought it up
    /// after the stop's pass found it down. While everything is stopped, ask its Mac about that id,
    /// never about another kitchen with its name, and record the answer. None when nothing is
    /// stopped.
    pub fn suspend_started(&self, k: &KitchenRef, id: &str) -> Option<Outcome> {
        // It is up already, so a stop pressed from here on finds it. The turn may be held for minutes,
        // by a Resume that tries a Mac that is away.
        if !self.is_stopped() {
            return None;
        }
        let _turn = self.kitchen_turn.hold();
        let row = {
            let mut saved = self.saved();
            let s = saved.as_mut()?;
            // The pass may have taken a namesake for it. That one keeps its row, so Resume still
            // reopens it, and this one gets a row by its id.
            let other = |e: &KitchenStop| e.is(k) && e.id.as_deref().is_some_and(|i| i != id);
            let called = s.kitchens.iter().any(other).then(|| k.name.clone());
            let row = KitchenRef {
                host: k.host.clone(),
                name: if called.is_some() { id } else { &k.name }.to_string(),
            };
            // Down when the pass came, and up since: Resume reopens it if it is suspended now.
            let before = match s.kitchens.iter().position(|e| e.is(&row)) {
                Some(at) => s.kitchens.remove(at).before,
                None => None,
            };
            let row = KitchenStop {
                host: row.host,
                name: row.name,
                id: Some(id.into()),
                before: before.filter(|b| *b == Before::Running),
                result: Outcome::Pending,
                problem: None,
                failed_at: None,
                called,
            };
            s.kitchens.push(row.clone());
            self.save(&saved);
            row
        };
        match self
            .kitchens
            .get()
            .map(|kitchens| (kitchens, kitchens.list(&k.host)))
        {
            Some((kitchens, Ok(listed))) => self.suspend_one(&**kitchens, &row, &listed),
            Some((_, Err(e))) => {
                self.record(&row, None, None, Outcome::Unreachable, Some(e.to_string()))
            }
            None => self.unanswered(),
        }
        let saved = self.saved();
        let mut left = saved.as_ref()?.kitchens.iter();
        left.find(|e| e.is(&row.kitchen())).map(|e| e.result)
    }

    /// A start of `k` ended because everything was stopped, before it got as far as Kitchen. The
    /// stop's pass may have found `k` down, which leaves it down after Resume: have Resume reopen it.
    pub fn owes(&self, k: &KitchenRef) {
        // Once the pass is over: it has checked, or said why it couldn't.
        let over = |s: &Stopped| s.checked || s.kitchens_problem.is_some();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while std::time::Instant::now() < until
            && (self.passing.load(Ordering::SeqCst) > 0
                || self.saved().as_ref().is_some_and(|s| !over(s)))
        {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let mut saved = self.saved();
        let rows = saved.iter_mut().flat_map(|s| s.kitchens.iter_mut());
        let mut found = false;
        for e in rows.filter(|e| e.is(k) && e.result == Outcome::Suspended) {
            e.before = Some(Before::Running);
            found = true;
        }
        if found {
            self.save(&saved);
            drop(saved);
            self.changed();
        }
    }

    /// Hold the kitchen turn until the guard drops: a test's pause between a decision and the
    /// kitchen job that acts on it.
    #[cfg(test)]
    pub(crate) fn hold_kitchen_turn(&self) -> impl Drop + '_ {
        self.kitchen_turn.hold()
    }

    #[cfg(test)]
    fn kitchen_turn_free(&self) -> bool {
        !*self.kitchen_turn.busy.lock().unwrap()
    }

    /// Reopen each of `reopen`, or hand it to `bring_back_later` where its Kitchen can bring it back
    /// safely.
    /// `patient`: a Mac that can't be reached is tried again before its failure shows.
    fn reopen_all(
        self: &Arc<Self>,
        k: &Arc<dyn Kitchens>,
        reopen: &[KitchenStop],
        held: Vec<Option<String>>,
        patient: bool,
    ) {
        let used = k.targets().ok();
        let fail = |e: &KitchenStop, why| self.not_reopened(&used, e, why);
        // one-shot: one reopen per kitchen, in parallel
        std::thread::scope(|scope| {
            for (e, why) in reopen.iter().zip(held) {
                if let Some(why) = why {
                    eprintln!(
                        "stop: not reopening kitchen {} on {}: {why}",
                        e.name, e.host
                    );
                    fail(e, why);
                    continue;
                }
                let fail = &fail;
                // one-shot: reopens one kitchen
                scope.spawn(move || match self.reopen_one(&**k, e, patient) {
                    Ok(true) => self.bring_back_later(k, e.clone()),
                    Ok(false) => {
                        eprintln!("stop: reopened kitchen {} on {}", e.name, e.host);
                        self.reopened(e, Ok(()));
                    }
                    Err(err) => {
                        eprintln!(
                            "stop: couldn't reopen kitchen {} on {}: {err}",
                            e.name, e.host
                        );
                        fail(e, err);
                    }
                });
            }
        });
    }

    /// `e` couldn't be brought back. One that no project uses any more, by `used` when the projects
    /// could be read, isn't kept to reopen: nothing would ever clear it.
    fn not_reopened(&self, used: &Option<Vec<KitchenRef>>, e: &KitchenStop, why: String) {
        if used
            .as_ref()
            .is_none_or(|used| used.iter().any(|k| e.names(k)))
        {
            return self.reopened(e, Err(why));
        }
        eprintln!(
            "stop: no longer reopening kitchen {} on {}: no project uses it now ({why})",
            e.name, e.host
        );
        self.dropped
            .lock()
            .unwrap()
            .push(format!("{} on {}", e.shown(), e.host));
        self.reopened(e, Ok(()));
    }

    /// One reopen's answer: a reopened kitchen leaves the list, a failed one stays with why.
    fn reopened(&self, e: &KitchenStop, answer: Result<(), String>) {
        let mut list = self.reopening();
        match answer {
            Ok(()) => list.retain(|r| !r.is(&e.kitchen())),
            Err(why) => {
                let at = now();
                for r in list.iter_mut().filter(|r| r.is(&e.kitchen())) {
                    r.problem = Some(why.clone());
                    r.failed_at = Some(at);
                }
            }
        }
        if let Err(err) = self.save_reopening(&list) {
            eprintln!("stop: couldn't save {REOPEN_FILE}: {err}");
        }
    }

    fn reopening(&self) -> std::sync::MutexGuard<'_, Vec<KitchenStop>> {
        self.reopening.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save_reopening(&self, list: &[KitchenStop]) -> std::io::Result<()> {
        let path = self.dir.join(REOPEN_FILE);
        if !list.is_empty() {
            return crate::store::write_json(&path, &list);
        }
        if !path.exists() {
            return Ok(());
        }
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// Reopen again the kitchens the last Resume couldn't, off the caller's thread. Refused
    /// while stopped: the next Resume reopens them.
    pub fn retry_reopen(self: &Arc<Self>) -> Result<StopState, String> {
        if self.is_stopped() {
            return Err("Resume first: Resume reopens these swarms too.".into());
        }
        let retry: Vec<KitchenStop> = {
            let mut list = self.reopening();
            let failed: Vec<KitchenStop> = list
                .iter()
                .filter(|e| e.problem.is_some())
                .cloned()
                .collect();
            for e in list.iter_mut() {
                e.problem = None;
                e.failed_at = None;
            }
            failed
        };
        if retry.is_empty() {
            return Ok(self.state());
        }
        let (me, k) = match self.kitchens.get() {
            Some(k) => (Arc::clone(self), Arc::clone(k)),
            None => {
                for e in &retry {
                    self.reopened(e, Err("Yoke can't reach swarms".into()));
                }
                return Ok(self.state());
            }
        };
        // one-shot: reopens the kitchens the last Resume couldn't, once each
        std::thread::spawn(move || {
            {
                let _turn = me.kitchen_turn.hold();
                if me.is_stopped() {
                    // Stopped while this waited its turn: the next Resume reopens them.
                    for e in &retry {
                        me.reopened(e, Err("everything was stopped again".into()));
                    }
                } else {
                    me.reopen_all(&k, &retry, ticked_only(&*k, &retry), false);
                }
            }
            me.changed();
        });
        self.changed();
        Ok(self.state())
    }

    /// Tell each listener `word()`, asked once it is that listener's turn; nothing on `None`.
    fn tell(&self, word: impl Fn() -> Option<bool>) {
        // Called outside the list's lock, so a listener may subscribe.
        let listeners: Vec<Listener> = self.listeners.lock().unwrap().clone();
        for l in listeners {
            let (turn, f) = &*l;
            let _turn = turn.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(stopped) = word() {
                f(stopped);
            }
        }
    }
}

/// Commands that start work or open a connection, each with what it would start, for
/// "Everything is stopped. Resume to …". Every command is in this list or in
/// `SAFE_WHILE_STOPPED`, so a new one can't slip past the stop unclassified.
pub const REFUSED: &[(&str, &str)] = &[
    ("bd_mirror_now", "bring the task copy up to date"),
    ("blog_connect", "connect a blog"),
    ("blog_draft", "save a blog draft"),
    ("blog_undo", "delete a blog draft"),
    ("dm_resend", "send a direct message again"),
    ("dm_send", "send a direct message"),
    ("hands_refresh", "checking tasks for the daily checklist"),
    ("log_link_make", "make a log link"),
    ("pull_request", "read pull request state"),
    (
        "pull_request_stage",
        "read where a pull request has shipped",
    ),
    (
        "set_front_desk",
        "Choose a front desk after resuming the swarm.",
    ),
    // Read in the background as people are drawn; until Resume they show as their initials.
    ("agent_answer", "send to an agent"),
    ("agent_hire", "hire an agent"),
    ("agent_paste_image", "send to an agent"),
    ("agent_press", "send to an agent"),
    ("agent_thread_post", "post to the agent thread"),
    ("agent_type", "send to an agent"),
    ("auth_photo", "load your photo"),
    ("autoscale_undo", "undo the latest staffing change"),
    ("bot_send", "ask a bot"),
    ("canvas_send", "send a canvas to agents"),
    ("capacity_estimate", "estimate available room"),
    ("chat_ask_again", "ask an agent again"),
    ("chat_interrupt", "interrupt an agent"),
    ("chat_send", "send to an agent"),
    ("deploy_note_save", "write the deployment note"),
    ("fleet_read", "read your Macs' agents"),
    ("guest_canvas_ask", "send a canvas to agents"),
    ("idea_create", "add an idea"),
    ("idea_reopen", "reopen an idea"),
    ("idea_set_aside", "set an idea aside"),
    ("idea_undo", "undo a change to an idea"),
    ("install_knightwatch", "install Knightwatch"),
    ("knightwatch_pulls", "read open pull requests"),
    ("knightwatch_review", "review a pull request"),
    ("knightwatch_setup", "check Knightwatch setup"),
    ("merge_queue_jump", "move a pull request to the front"),
    ("orphan_previews", "check for previews of removed projects"),
    ("orphan_take_down", "take a preview down"),
    ("page_preview_share", "share a preview"),
    ("person_photo", "load people's photos"),
    ("product_link_close", "close a product's link"),
    ("product_link_email", "invite people to a product"),
    ("product_link_make", "add people to a product"),
    ("product_link_person_remove", "take someone off a link"),
    ("product_link_remove", "remove a product's link"),
    ("product_links", "read a product's links"),
    ("room_canvas_send_for", "send a canvas to agents"),
    ("session_connect", "connect a session"),
    ("ship_board", "read pull requests from GitHub"),
    ("site_access_set", "change preview access"),
    ("site_deploy", "deploy a preview"),
    ("site_preview_open", "open a preview"),
    ("site_product_plan", "check what a folder deploys"),
    ("site_roll_back", "roll a preview back"),
    ("site_take_down", "take a preview down"),
    ("start_plow_chat", "ask a bot"),
    ("starter_ci_close", "close a pull request"),
    ("starter_ci_open", "open a pull request"),
    // Draws pages with osascript, a process Stop would have to end.
    ("pdf_pages", "show a PDF's pages"),
    // Draws a card thumbnail with sips.
    ("account_add", "sign in an account"),
    ("account_sign_in_again", "sign in an account"),
    ("account_signin_code", "sign in an account"),
    ("account_signin_name", "sign in an account"),
    ("account_signin_start", "sign in an account"),
    ("add_project", "add a project"),
    ("agent_move_back", "move an agent back"),
    ("agent_move_paused", "move agents to another account"),
    ("agent_move_plan", "read which agents can move"),
    ("agent_restart", "restart an agent"),
    ("agent_retire", "retire an agent"),
    ("agent_retire_finished", "retire an agent"),
    ("bd_init", "set up beads"),
    ("change_memory_provider", "change memory storage"),
    ("change_task_tracker", "change task trackers"),
    ("check_in", "tell the project you're here"),
    ("device_link_again", "link a device"),
    ("device_link_confirm", "link a device"),
    ("device_link_open", "link a device"),
    ("device_link_retry", "copy a project to your new Mac"),
    ("ensure_project_swarms", "prepare project swarms"),
    ("env_backup", "back up to 1Password"),
    ("give_own_team", "prepare a project swarm"),
    ("guest_answer_agent_ask", "answer a message for your agent"),
    ("guest_channel_join", "join or leave a channel"),
    ("guest_hire", "add an agent"),
    ("guest_invite", "invite someone"),
    ("guest_join", "join a project"),
    ("guest_link", "invite someone"),
    ("guest_link_revoke", "manage sharing"),
    ("guest_links", "manage sharing"),
    ("guest_members", "manage sharing"),
    ("guest_offer_agent", "offer an agent"),
    ("guest_own_agent_start", "start an agent"),
    ("guest_withdraw_agent", "withdraw an agent"),
    ("hand_out_work", "hand out work"),
    ("item_share_create", "share an item"),
    ("item_share_update", "bring a thread's link up to date"),
    ("item_share_visibility", "change link visibility"),
    ("library_make_memories", "make memories from a Library item"),
    ("library_preview", "draw Library previews"),
    ("machine_pair", "pair a Mac with Yoke's node"),
    ("machine_update", "update Yoke's node on a Mac"),
    ("memory_read", "update Memory"),
    ("node_agent_start", "start an agent"),
    ("node_macs", "list your Macs"),
    ("node_pair", "pair this Mac"),
    ("node_revoke", "remove one of your Macs"),
    ("node_unpair", "unpair this Mac"),
    ("open_local_web", "open the local web app"),
    ("owner_agent_ask", "message someone's agent"),
    ("page_preview_open", "load a live page preview"),
    ("phone_pair", "pair a phone"),
    ("reading_retry", "tell the Concierge your answer"),
    ("reveal_file", "show a file in Finder"),
    ("room_act", "manage sharing"),
    ("room_create", "share a project"),
    ("room_domain_add", "share a project with a domain"),
    ("room_invite", "invite someone"),
    ("room_invite_email", "invite someone"),
    ("room_join_request", "answer a request to join"),
    ("room_link", "invite someone"),
    // Renewing a link that ran out lets people in again.
    ("room_link_lasts", "invite someone"),
    ("room_move", "move a project's sharing"),
    ("screen_video_prepare", "record a video"),
    ("screen_video_reveal", "show a video in Finder"),
    ("screen_video_start", "record a video"),
    ("screenshot_take", "take a screenshot"),
    ("start_agents", "start a project's agents"),
    // Asks Claude Code and Codex, on the project's Mac, whether they are signed in.
    ("concierge_model", "check what the Concierge can run on"),
    ("set_concierge_model", "change what the Concierge runs on"),
    ("set_improving", "change Keep improving"),
    ("setup_install", "install setup tools"),
    ("setup_open", "add a project"),
    ("short_clip_record", "record a short video"),
    ("stream_create", "start a live stream"),
    ("stream_set_live", "set a live stream live"),
    ("support_dm_block", "change who can message you"),
    ("support_dm_list", "read your messages with the Yoke team"),
    ("support_dm_send", "send a message to the Yoke team"),
    ("support_dm_team", "find the Yoke team"),
    ("support_ticket_updates", "read your support tickets"),
    ("sync_project_tasks", "sync tasks"),
    ("tts_charge", "read a reply aloud"),
    ("tts_natural", "read a reply aloud"),
    ("tts_preview", "preview a voice"),
    ("tts_speak", "read a reply aloud"),
    ("update_check", "check for updates"),
    ("voice_enroll", "use voice"),
    ("voice_prepare", "use voice"),
    ("voice_start", "use voice"),
    // The host's window checks a shared canvas's file every few seconds: that pauses too.
    (
        "canvas_stamp",
        "check a canvas file for edits made outside Yoke",
    ),
    ("env_restore", "restore from 1Password"),
    ("stop_retry_reopen", "reopen a swarm"),
    ("worker_authorize", "connect a worker Mac"),
    ("worker_contact", "connect a worker Mac"),
    ("worker_contact_undo", "connect a worker Mac"),
    (
        "worker_default_folder",
        "make a project folder on a worker Mac",
    ),
    ("worker_folders", "browse a worker Mac's folders"),
    ("worker_trust", "connect a worker Mac"),
    // Claude logins on the person's other Macs.
    ("remote_login_remove", "remove an account"),
    ("remote_signin_code", "sign in an account"),
    ("remote_signin_start", "sign in an account"),
];

/// What still runs while stopped: reading, settings, signing in to Yoke, the person's own terminals and
/// drawings, managing rooms (nothing is deleted on its own), and the stop itself.
pub const SAFE_WHILE_STOPPED: &[&str] = &[
    // Stop ends a video at once; these only say whether it still records and how it ended.
    "screen_video_recording",
    "screen_video_stop",
    // Reads this Mac's agent history; a look checks the stop between files and starts nothing.
    "agent_sessions",
    "set_agent_sessions",
    // Only saves the choice and deletes what was kept; the look itself waits for Resume.
    "set_commit_sessions",
    // The Builder Index switch and account only read or save the person's choice, the key in the
    // Keychain; they send nothing.
    "forget_builder_index",
    "set_builder_index",
    "set_builder_index_account",
    // A Worker's keys are read and changed in this Mac's Keychain; only a deploy sends them.
    "worker_key_remove",
    "worker_key_set",
    "worker_keys",
    // Channels are a view of the thread kept on this Mac, so adding one sends nothing. In a project
    // on its server a change goes there, and `project_channels::server_of` refuses it.
    "channel_add",
    "channel_agents",
    "channel_people",
    "channel_remove",
    "channels_latest",
    "channels_list",
    "thread_move",
    "thread_rename",
    // How long people's messages waited, read from files on this Mac.
    "message_timing_read",
    // An answer to two asks is saved while stopped; its message to the Concierge waits for Resume.
    "reading_answer",
    "reading_undo",
    "readings_list",
    // A task's priority here, as `bead_set_priority` changes it: this Mac's own tracker only.
    "urgent_keep",
    "urgent_look",
    "urgent_lower",
    "urgent_undo",
    // Blogs: reading the list and forgetting one stay on this Mac.
    "blog_disconnect",
    "blog_list",
    // Direct messages already on this Mac.
    "dm_conversation",
    "dm_conversations",
    "dm_read",
    // Deleting this Mac's copy, and its Undo, send nothing.
    "dm_forget",
    "dm_unforget",
    "hands_list",
    "hands_set_done",
    // Notes to oneself are a file on this Mac and go nowhere.
    "self_dm_add",
    "self_dm_delete",
    "self_dm_list",
    "self_dm_undelete",
    // Add agent's model list reads a local file and starts nothing.
    "agent_models",
    // Which saved Codex accounts it can offer: files on this Mac, and kitchen's own list and help.
    "codex_accounts",
    // The Library is files on this Mac; adding a link fetches nothing.
    "library_add",
    "library_add_attachment",
    "library_add_sketch",
    "library_content",
    "library_download",
    "library_edit",
    "library_list",
    "library_memory_available",
    "library_open",
    "library_remove",
    "library_restore",
    // Reads whether this Mac is paired from the node's own file.
    "node_paired",
    // Read-aloud: listing the Mac's voices and stopping speech start nothing.
    "tts_natural_preference",
    "tts_stop",
    "tts_voices",
    // Cancel remains available; worker::act refuses every other action while stopped.
    "worker_setup",
    // A few seconds of Bonjour browsing on the local network, and asking this Mac's Tailscale for its
    // peers; it connects to no Mac and starts nothing.
    "deploy_inspect",
    "deploy_merged_count",
    "deploy_note_read",
    "merge_queue",
    "merge_queue_undo",
    "nearby_macs",
    "node_agent_stop",
    // Ends an agent, as `node_agent_stop` does.
    "guest_own_agent_stop",
    // Reads the node's list of its agents; it starts nothing, not even the node.
    "guest_own_agents",
    "node_agents",
    "own_agents_here",
    // Clears this Mac's list of tasks the bd copy put back; it reads and sends nothing.
    "bd_mirror_seen",
    "site_deploy_state",
    // Reads one document in the project's folder; it starts nothing.
    "document_read",
    // Reads deploys.jsonl and the thumbnails beside it.
    "product_thumbnail",
    "products",
    "starter_ci_state",
    // A live stream's stop and narrowing end exposure, so they go while stopped; its state reads
    // streams.json alone; widening is refused while stopped. Whether one ended by itself, and
    // dismissing that, touch only the Mac's own file.
    "stream_dismiss_ended",
    "stream_ended",
    "stream_set_visibility",
    "stream_state",
    "stream_stop",
    // Reads the latest move from the log; moving back is refused.
    "agent_last_move",
    "autoscale_kept",
    "autoscale_set",
    "autoscale_state",
    // Reads its own log and the Autonomy setting; it looks at no worktree.
    "build_cleanup_state",
    // Preferences and local observation stay available; the send boundary checks Stop live.
    "auth_available",
    "auth_cancel_sign_in",
    "auth_delete_account",
    "auth_person",
    // Deleting the account goes on while everything is stopped, so what it warns with does too.
    "auth_project_read",
    "auth_projects",
    "auth_remove_mac",
    "auth_save_export",
    "auth_sign_in",
    "auth_sign_out",
    "presence_configure",
    "presence_destinations",
    "presence_retry",
    "presence_set",
    "presence_state",
    "relay_up",
    "resume_all",
    "stop_all",
    "stop_state",
    "stop_suspended_kitchens",
    // The signed-in person's own name and photo, changed only when they press Save.
    "auth_remove_photo",
    "auth_set_name",
    "auth_set_photo",
    "claude_pointer_offer",
    "front_desks",
    "has_beads",
    "ideas_list",
    "kitchen_status",
    "kitchens_overview",
    "list_kitchens",
    "list_projects",
    // Reading pairings; Unpair only revokes and removes, and starts nothing.
    "machine_state",
    "machine_unpair",
    "notify",
    "remove_project",
    "rename_project",
    "set_badge",
    "set_chief",
    "set_theme",
    "set_title",
    "team_offer",
    // Writes one line into the project's folder and starts nothing; its Undo works while stopped too.
    "chat_cancel",
    "chat_history",
    "chat_image",
    "chat_outbox",
    "chat_poll",
    "chat_react",
    "chat_record",
    "dismiss_project_action",
    "last_project_action",
    // Saves pictures the window already shows to the person's own Downloads.
    "picture_download",
    "point_claude_md",
    "team_shared_choice",
    "undo_project_action",
    // A session's question is over once everything is stopped, and its change checks Stop itself.
    "repair_answer",
    "repair_asks",
    // Cancellation stays available; the resend path checks Stop before dispatch.
    "accountable_history",
    "accountable_list",
    "accountable_set",
    "arci_list_set",
    "arci_lists",
    "audit_download",
    "audit_log",
    "audit_message",
    "audit_page",
    "bead_activity",
    "bead_blocked_comments",
    "bead_comments",
    "bead_create",
    "bead_field_changes",
    "bead_set_priority",
    "bead_show",
    "bead_write",
    "beads_list",
    "calendar_open",
    "canvas_load",
    "canvas_picture",
    "canvas_save",
    "chat_agent_action",
    "check_ins",
    "epic_deploy_target_set",
    "epic_deploy_targets",
    "jobs_accept",
    "jobs_list",
    "jobs_set",
    "jobs_start_over",
    "jobs_status",
    "project_accountable",
    "project_accountable_set",
    "room_accountable",
    "room_memory",
    "room_pictures",
    "room_task_changes",
    // A person's own drawing on a room's canvas, over a room that is already open.
    "canvas_export",
    "room_canvas_refuse",
    "room_canvas_send",
    "room_canvas_take",
    // The current window's pixels stay here, like reading a canvas or opening a picture.
    "account_accept",
    "account_keep_duplicate",
    "account_meter_on",
    "account_pending_done",
    "account_remove",
    "account_rename",
    "account_signin_cancel",
    "account_signin_poll",
    "account_stop_token",
    "account_trust",
    "accounts_list",
    "agent_aliases",
    "agent_attach_command",
    "agent_autonomy",
    "agent_autonomy_set",
    "agent_autonomy_undo",
    "agent_brief",
    "agent_instructions",
    "agent_instructions_reset",
    "agent_instructions_set",
    "agent_keep_paused",
    "agent_owner_assumed",
    "agent_owner_claim",
    "agent_peek",
    "agent_prompts",
    "agents_can_start",
    "ai_status",
    "allow_memory_agents",
    "app_mode",
    "app_version",
    "bot_poll",
    "choose_host",
    "codex_limits",
    // Ending a link only cuts off; what it still has to tell the other Mac waits for Resume.
    "device_link_close",
    "device_link_mismatch",
    "device_link_offered",
    "device_link_view",
    "env_list",
    "env_undo_backup",
    "get_settings",
    "guest_canvas_cursor",
    "guest_canvas_send",
    "guest_canvas_take",
    "help_tickets",
    "instruction_update_accept",
    "instruction_update_skip",
    "instruction_update_undo",
    "instruction_updates",
    "knightwatch_settings",
    "list_plow_chats",
    "log_copy_text",
    "progress_pictures",
    // The Owner's own setting and links, in files on this Mac: they read and start nothing.
    "project_link_add",
    "project_link_remove",
    "project_links",
    "project_links_set",
    // Deleting a link only takes back what was sent; listing reads this Mac's own file.
    "log_link_delete",
    "log_links",
    "log_ui",
    "memories_last",
    "memories_list",
    "memory_feedback",
    "memory_forget",
    "memory_noise",
    "memory_others",
    "memory_restore",
    "memory_save",
    "memory_trash_others",
    "op_choose",
    "op_status",
    "op_vaults",
    "open_in_app",
    "open_spoken_content",
    "open_storage",
    "open_url",
    "remove_bot_alias",
    "rename_bot_alias",
    "report_preview",
    "report_send",
    "request_cap",
    "request_cap_set",
    "request_cap_undo",
    "room_canvas_cursor",
    "room_invites",
    "room_view",
    "selection_capture",
    "session_disconnect",
    "session_launch",
    "session_members",
    "set_agent_alias",
    "set_ai_enabled",
    "set_auto_update",
    "set_autonomy_instructions",
    "set_backlog_sweep",
    "set_bot_alias",
    "set_default_instructions",
    "set_guidelines",
    "set_knightwatch_mode",
    "set_lead_audit",
    "set_move_paused",
    "set_plow_home",
    "set_replacements",
    "set_risk_levels",
    "set_sparkle",
    "set_sparkle_key",
    "set_switch_at",
    "set_tool_path",
    "setup_status",
    "share_hint",
    "share_image",
    "update_restart",
    "update_schedule",
    "voices_get",
    "voices_set",
    // Sharing usage is the person's choice; nothing is counted or sent while stopped.
    "usage_count",
    "usage_day",
    "usage_noted",
    "usage_sent_show",
    "usage_set",
    "usage_view",
    "whats_new",
    "whats_new_seen",
    // The person's own support ticket and reply, as with report_send; reads only when asked.
    "support_team",
    "support_ticket_create",
    "support_ticket_read",
    "support_ticket_send",
    "support_tickets_mine",
    // The host's own name; it reads config and starts nothing.
    "chat_attach",
    "drawing_save",
    "dropped_paths",
    "guest_dismiss",
    "guest_leave",
    "guest_view",
    "host_name",
    "phone_devices",
    "phone_unpair",
    "screenshot_access",
    "screenshot_open_settings",
    "screenshot_request_access",
    "sketch_draft",
    "sketch_history",
    "sketch_history_keep",
    "sketch_history_remove",
    "sketch_history_removed",
    "sketch_history_restore",
    "sketch_history_scene",
    "sketch_scene",
    "take_join_link",
    "take_shared_item_link",
    "terminal_close",
    "terminal_open",
    "terminal_resize",
    "terminal_write",
    "voice_forget",
    "voice_log",
    "voice_open_settings",
    "voice_status",
    "voice_stop",
    "voice_talk_key",
    "voice_voiceprint",
    // Listing rooms reads only; deleting one or revoking a link, like unpairing, only cuts
    // people off.
    "env_delete_replaced",
    "env_undo_restore",
    "item_share_get",
    "item_share_members_apart",
    "item_share_revoke",
    "item_shares_followed",
    "item_shares_made_before",
    "room_delete",
    // Removing a domain only ends access; listing them reads only.
    "room_domain_remove",
    "room_domains",
    "room_link_revoke",
    "room_links_revoke_all",
    "room_old_link_revoke",
    "room_old_links",
    "room_owned",
    // Claude logins on the person's other Macs: while stopped the list asks none of them.
    "remote_logins",
    "remote_signin_cancel",
    "remote_signin_poll",
];

/// A piece that halts on the stop and starts again on Resume, keeping everything it holds:
/// rooms, keys, members, the outbox and pairings stay.
pub trait Halt: Send + Sync {
    fn halt(&self);
    /// Before `resume`, outside the lock a new stop takes: wait for halted loops to end, so a
    /// resumed piece never runs beside its old loop. Required, so no piece skips it.
    fn settle(&self);
    fn resume(&self);
}

/// The longest Resume waits for a halted loop: a connect in progress ends within its own
/// 10-second timeout, then sees the stop.
pub const SETTLE_LIMIT: std::time::Duration = std::time::Duration::from_secs(15);

/// Keep `t` in `loops`, forgetting loops that have already ended.
pub fn keep(loops: &Mutex<Vec<std::thread::JoinHandle<()>>>, t: std::thread::JoinHandle<()>) {
    let mut all = loops.lock().unwrap_or_else(|e| e.into_inner());
    all.retain(|t| !t.is_finished());
    all.push(t);
}

/// Wait up to `limit` for every loop in `loops` to end; whether they all did. One still running
/// is logged and left to end on its own.
pub fn wait_ended(
    loops: &Mutex<Vec<std::thread::JoinHandle<()>>>,
    limit: std::time::Duration,
) -> bool {
    let all: Vec<_> = std::mem::take(&mut *loops.lock().unwrap_or_else(|e| e.into_inner()));
    let until = std::time::Instant::now() + limit;
    let mut ended = true;
    for t in all {
        while !t.is_finished() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if t.is_finished() {
            let _ = t.join();
        } else {
            eprintln!("stop: a halted connection hasn't ended yet; resuming beside it");
            // Kept, so the next Resume waits for it again.
            keep(loops, t);
            ended = false;
        }
    }
    ended
}

impl Stop {
    /// Halt `piece` now if stopped, and on every stop after; start it again on Resume, off the
    /// caller's thread (reconnecting can take a while). A halt and a resume of pieces never
    /// overlap, and a resume that finds the Mac stopped again does nothing.
    pub fn govern(self: &std::sync::Arc<Self>, piece: std::sync::Arc<dyn Halt>) {
        let (p, stop) = (std::sync::Arc::clone(&piece), std::sync::Arc::clone(self));
        // Subscribed first, so a stop between the two can't be missed; halting twice is harmless.
        self.subscribe(move |stopped| {
            if stopped {
                let _turn = stop.turning.lock().unwrap_or_else(|e| e.into_inner());
                p.halt();
                return;
            }
            let (p, stop) = (std::sync::Arc::clone(&p), std::sync::Arc::clone(&stop));
            // one-shot: starts one piece again on Resume
            std::thread::spawn(move || {
                p.settle();
                let _turn = stop.turning.lock().unwrap_or_else(|e| e.into_inner());
                if !stop.is_stopped() {
                    p.resume();
                }
            });
        });
        if self.is_stopped() {
            let _turn = self.turning.lock().unwrap_or_else(|e| e.into_inner());
            piece.halt();
        }
    }
}

/// Start a long-running loop on its own thread. Every loop starts here (a test refuses other
/// spawns that aren't marked one-shot), so each one is owned by a piece that implements `Halt`
/// and ends the loop within a tick of the stop.
/// The handle lets a piece wait for a halted loop to end before it starts the next one.
pub fn spawn(name: &str, f: impl FnOnce() + Send + 'static) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name(format!("yoke-{name}"))
        .spawn(f)
        .expect("the system couldn't start a thread")
}

/// The kitchens `dir`'s last Resume left to reopen. One still unanswered when Yoke quit counts
/// as failed, so the bar names it; an unreadable list is kept aside and read as empty. A failure
/// with no time of its own (unanswered, or saved by a Yoke that kept none) dates from when the
/// list was last saved.
fn load_reopening(dir: &Path) -> Vec<KitchenStop> {
    let path = dir.join(REOPEN_FILE);
    match crate::store::read_json::<Vec<KitchenStop>>(&path) {
        Ok(list) => {
            let mut list = list.unwrap_or_default();
            let saved_at = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);
            for e in list.iter_mut() {
                if e.problem.is_none() {
                    e.problem = Some("Yoke quit before it reopened".into());
                }
                if e.failed_at.is_none() {
                    e.failed_at = saved_at;
                }
            }
            list
        }
        Err(e) => {
            eprintln!("stop: {e}; kept as {REOPEN_FILE}.unreadable");
            let _ = std::fs::rename(&path, dir.join(format!("{REOPEN_FILE}.unreadable")));
            Vec::new()
        }
    }
}

/// Why each of `reopen` may not be opened, or None when it may: every kitchen this stop
/// suspended may, and a ticked one (its `before` unknown) only when a project uses it.
fn ticked_only(k: &dyn Kitchens, reopen: &[KitchenStop]) -> Vec<Option<String>> {
    let targets = k.targets();
    reopen
        .iter()
        .map(|e| match &targets {
            _ if e.before.is_some() => None,
            Ok(t) if t.iter().any(|t| e.is(t)) => None,
            Ok(_) => Some("no project uses it now".to_string()),
            Err(why) => Some(format!("couldn't check that a project uses it: {why}")),
        })
        .collect()
}

/// The project kitchens that aren't running now, for the person to tick after an unreadable
/// `stopped.json`. A host that can't be listed is left out.
pub fn suspended_now(k: &dyn Kitchens) -> Result<Vec<KitchenRef>, String> {
    let targets = k.targets()?;
    let mut hosts: Vec<&str> = targets.iter().map(|t| t.host.as_str()).collect();
    hosts.sort();
    hosts.dedup();
    let listed: Vec<(String, Vec<KitchenInfo>)> = hosts
        .into_iter()
        .filter_map(|h| k.list(h).ok().map(|l| (h.to_string(), l)))
        .collect();
    Ok(targets
        .into_iter()
        .filter(|t| {
            listed
                .iter()
                .any(|(h, l)| *h == t.host && pick(l, &t.name).is_some_and(|i| !i.running))
        })
        .collect())
}

/// The listed kitchen a project's `name` means: kitchen's id first, then a name, preferring
/// one that runs when two share it.
fn pick(listed: &[KitchenInfo], name: &str) -> Option<KitchenInfo> {
    if name.is_empty() {
        return None;
    }
    listed
        .iter()
        .find(|i| i.id == name)
        .or_else(|| listed.iter().find(|i| i.name == name && i.running))
        .or_else(|| listed.iter().find(|i| i.name == name))
        .cloned()
}

/// The word an agent of a kitchen the stop suspended reads: "stopped", drawn gray.
pub const AGENT_STOPPED: &str = "stopped";

pub fn mark_stopped(st: &mut crate::bridge::KitchenStatus) {
    for a in &mut st.agents {
        a.state = AGENT_STOPPED.into();
    }
}

pub fn refused(cmd: &str) -> Option<&'static str> {
    REFUSED
        .iter()
        .find(|(c, _)| *c == cmd)
        .map(|(_, what)| *what)
}

/// The cause the window may name: the key, or "button" for Emergency Stop… and Retry.
pub fn by_from_window(by: &str) -> &'static str {
    if by == "key" {
        "key"
    } else {
        "button"
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_global_key_parses_as_control_option_command_period() {
        use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
        let key: Shortcut = GLOBAL_KEY.parse().unwrap();
        assert_eq!(
            key,
            Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER),
                Code::Period
            )
        );
    }

    #[test]
    fn the_menu_reads_the_global_key_as_the_same_key() {
        use muda::accelerator::{Accelerator, Code, Modifiers};
        let key: Accelerator = GLOBAL_KEY.parse().unwrap();
        assert_eq!(
            key,
            Accelerator::new(
                Modifiers::CONTROL | Modifiers::ALT | Modifiers::META,
                Code::Period
            )
        );
    }

    #[test]
    fn the_state_says_whether_the_global_key_works() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        assert!(!s.state().global_key, "not until macOS takes it");
        s.set_global_key(true);
        assert!(s.state().global_key);
    }

    #[test]
    fn a_node_that_missed_stop_shows_only_while_stopped_and_tells_the_bar() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        let told = Arc::new(AtomicUsize::new(0));
        let t = told.clone();
        s.watch(move || {
            t.fetch_add(1, Ordering::SeqCst);
        });
        s.stop("key");
        let before = told.load(Ordering::SeqCst);
        s.set_node_unconfirmed(true);
        assert!(s.state().node_unconfirmed);
        assert_eq!(told.load(Ordering::SeqCst), before + 1);
        s.set_node_unconfirmed(true);
        assert_eq!(
            told.load(Ordering::SeqCst),
            before + 1,
            "no change, no redraw"
        );
        let json = serde_json::to_value(s.state()).unwrap();
        assert_eq!(json["node_unconfirmed"], true);
        s.set_node_unconfirmed(false);
        assert!(!s.state().node_unconfirmed);
        assert_eq!(
            serde_json::to_value(s.state())
                .unwrap()
                .get("node_unconfirmed"),
            None
        );
        // Once resumed, an old miss isn't shown as a stop that failed.
        s.set_node_unconfirmed(true);
        s.resume(&[]).unwrap();
        assert!(!s.state().node_unconfirmed);
    }

    #[test]
    fn a_governed_piece_halts_on_the_stop_and_settles_before_it_resumes() {
        use std::sync::Arc;
        #[derive(Default)]
        struct Piece(Mutex<Vec<&'static str>>);
        impl Halt for Piece {
            fn halt(&self) {
                self.0.lock().unwrap().push("halt");
            }
            fn settle(&self) {
                self.0.lock().unwrap().push("settle");
            }
            fn resume(&self) {
                self.0.lock().unwrap().push("resume");
            }
        }
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        s.stop("key");
        let p = Arc::new(Piece::default());
        s.govern(Arc::clone(&p) as Arc<dyn Halt>);
        assert_eq!(
            *p.0.lock().unwrap(),
            ["halt"],
            "a launch while stopped halts it at once"
        );
        s.resume(&[]).unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while p.0.lock().unwrap().len() < 3 && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(*p.0.lock().unwrap(), ["halt", "settle", "resume"]);
    }

    #[test]
    fn resume_waits_for_halted_loops_to_end_but_not_forever() {
        let loops = Mutex::new(Vec::new());
        keep(
            &loops,
            std::thread::spawn(|| std::thread::sleep(std::time::Duration::from_millis(200))),
        );
        let at = std::time::Instant::now();
        assert!(wait_ended(&loops, std::time::Duration::from_secs(5)));
        assert!(
            at.elapsed() >= std::time::Duration::from_millis(180),
            "it waited"
        );
        let (release, held) = std::sync::mpsc::channel::<()>();
        keep(
            &loops,
            std::thread::spawn(move || {
                let _ = held.recv();
            }),
        );
        let at = std::time::Instant::now();
        assert!(
            !wait_ended(&loops, std::time::Duration::from_millis(200)),
            "a stuck loop"
        );
        assert!(at.elapsed() < std::time::Duration::from_secs(2), "bounded");
        assert_eq!(
            loops.lock().unwrap().len(),
            1,
            "a stuck loop is kept for the next wait"
        );
        drop(release);
        assert!(wait_ended(&loops, std::time::Duration::from_secs(5)));
        assert!(loops.lock().unwrap().is_empty());
    }

    #[test]
    fn keep_forgets_loops_that_ended() {
        let loops = Mutex::new(Vec::new());
        let t = std::thread::spawn(|| {});
        while !t.is_finished() {
            std::thread::yield_now();
        }
        keep(&loops, t);
        keep(&loops, std::thread::spawn(|| {}));
        assert_eq!(loops.lock().unwrap().len(), 1);
    }

    /// Where a file's app code ends: at its inline test module, whose tests start threads for
    /// stand-in servers and run nothing in the app. A test module declared in a file of its own
    /// (`mod tests;`) ends nothing: that file is read apart, and app code goes on after it.
    fn app_code_end(lines: &[&str]) -> usize {
        (1..lines.len())
            .find(|&i| {
                let module = lines[i].trim();
                lines[i - 1].trim() == "#[cfg(test)]"
                    && (module.starts_with("mod ") || module.starts_with("pub(crate) mod "))
                    && !module.ends_with(';')
            })
            .map_or(lines.len(), |i| i - 1)
    }

    #[test]
    fn a_test_module_declared_in_its_own_file_doesnt_end_the_app_code() {
        let file = [
            "fn a() {}",
            "#[cfg(test)]",
            "mod remote_recovery_tests;",
            "fn b() { std::thread::spawn(|| {}); }",
            "#[cfg(test)]",
            "pub(crate) mod tests {",
            "    fn t() { std::thread::spawn(|| {}); }",
            "}",
        ];
        assert_eq!(app_code_end(&file), 4);
        assert_eq!(app_code_end(&file[..3]), 3);
    }

    /// Every thread or task outside `spawn` is marked, on its line or the line above, as
    /// `// one-shot: <reason>` (finite work) or `// process-lifetime: <reason>` (Yoke's own
    /// plumbing, not work), so a new loop can't skip the stop.
    #[test]
    fn every_spawn_is_a_governed_loop_or_marked_one_shot() {
        fn files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    files(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let mut all = Vec::new();
        files(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut all,
        );
        let spawns = [
            "thread::spawn",
            "thread::Builder",
            "thread::scope",
            "tokio::spawn",
            "task::spawn",
            "async_runtime::spawn",
        ];
        let mut unmarked = Vec::new();
        for f in all {
            let text = std::fs::read_to_string(&f).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            for (i, l) in lines[..app_code_end(&lines)].iter().enumerate() {
                let code = l.split("//").next().unwrap();
                if !spawns.iter().any(|s| code.contains(s)) {
                    continue;
                }
                let marked =
                    |l: &str| l.contains("// one-shot: ") || l.contains("// process-lifetime: ");
                let is_helper = f.ends_with("stop.rs") && code.contains("thread::Builder::new()");
                if !(marked(l) || i > 0 && marked(lines[i - 1]) || is_helper) {
                    unmarked.push(format!("{}:{}", f.display(), i + 1));
                }
            }
        }
        assert!(
            unmarked.is_empty(),
            "start loops with stop::spawn, or mark one-shot work `// one-shot: <reason>`:\n{}",
            unmarked.join("\n")
        );
    }

    /// A stand-in for the kitchens: records every call, never runs `kitchen`.
    #[derive(Default)]
    struct Fake {
        targets: Vec<KitchenRef>,
        /// host -> its kitchens; a missing host can't be reached.
        hosts: Mutex<std::collections::BTreeMap<String, Vec<KitchenInfo>>>,
        /// Kitchen ids whose suspend fails.
        refuse: Mutex<Vec<String>>,
        calls: Mutex<Vec<String>>,
        /// When set, each suspend waits here, so a test can see them run at once.
        gate: Option<Arc<std::sync::Barrier>>,
        /// When set, each reopen waits here.
        reopen_gate: Option<Arc<std::sync::Barrier>>,
        /// When set, reading the project kitchens waits here, holding the whole pass.
        targets_gate: Option<Arc<std::sync::Barrier>>,
        /// When set, the projects can't be read.
        no_projects: Mutex<Option<String>>,
        /// When set, the targets come with this warning that some may be missing.
        targets_warning: Mutex<Option<String>>,
        /// Kitchens whose reopen fails.
        refuse_reopen: Mutex<Vec<String>>,
        /// How many reopens in a row fail as if ssh couldn't find the Mac.
        unresolved_reopens: Mutex<usize>,
        /// When set, reopens fail on a host key nobody has confirmed.
        unconfirmed_key: Mutex<bool>,
        /// How many reopens open the kitchen, then lose the connection before answering.
        dropped_reopens: Mutex<usize>,
        /// A Mac that never answers whether its Kitchen brings agents back.
        gone: Option<String>,
        /// When set, its Kitchen is to bring agents back itself, and can't.
        refuses_to_bring_back: bool,
        /// How many questions in a row whether its Kitchen brings agents back find the Mac away.
        /// After them it does.
        away: Mutex<Option<usize>>,
        /// When set, those questions time out instead.
        slow: bool,
        /// When set, suspend panics.
        panic: Mutex<bool>,
        /// When set, finding the project kitchens panics.
        panic_targets: Mutex<bool>,
    }

    fn kref(host: &str, name: &str) -> KitchenRef {
        KitchenRef {
            host: host.into(),
            name: name.into(),
        }
    }

    fn info(id: &str, name: &str, running: bool) -> KitchenInfo {
        KitchenInfo {
            id: id.into(),
            name: name.into(),
            cwd: None,
            running,
        }
    }

    impl Fake {
        fn with(targets: &[(&str, &str)], hosts: &[(&str, Vec<KitchenInfo>)]) -> Fake {
            Fake {
                targets: targets.iter().map(|(h, n)| kref(h, n)).collect(),
                hosts: Mutex::new(
                    hosts
                        .iter()
                        .map(|(h, l)| (h.to_string(), l.clone()))
                        .collect(),
                ),
                ..Default::default()
            }
        }

        fn calls(&self) -> Vec<String> {
            let mut c = self.calls.lock().unwrap().clone();
            c.sort();
            c
        }
    }

    impl Kitchens for Fake {
        fn brings_back(&self, host: &str) -> Result<bool, BridgeError> {
            if self.gone.as_deref() == Some(host) {
                return Err(BridgeError::Unreachable(format!("{host}: timed out")));
            }
            match &mut *self.away.lock().unwrap() {
                None => Ok(self.refuses_to_bring_back),
                Some(0) => Ok(true),
                Some(left) => {
                    *left -= 1;
                    let why = "local: timed out".to_string();
                    Err(if self.slow {
                        BridgeError::Timeout(why)
                    } else {
                        BridgeError::Unreachable(why)
                    })
                }
            }
        }
        fn bring_back(
            &self,
            _: &Arc<Stop>,
            k: &KitchenRef,
            _: Option<&str>,
        ) -> Option<Result<(), String>> {
            if self.away.lock().unwrap().is_none() {
                return Some(Err("this Kitchen can't".into()));
            }
            self.calls
                .lock()
                .unwrap()
                .push(format!("bring back {}", k.name));
            Some(Ok(()))
        }
        fn targets(&self) -> Result<Vec<KitchenRef>, String> {
            assert!(
                !*self.panic_targets.lock().unwrap(),
                "reading the projects panics"
            );
            if let Some(g) = &self.targets_gate {
                g.wait();
            }
            match &*self.no_projects.lock().unwrap() {
                Some(e) => Err(e.clone()),
                None => Ok(self.targets.clone()),
            }
        }
        fn targets_and_warning(&self) -> Result<(Vec<KitchenRef>, Option<String>), String> {
            let warning = self.targets_warning.lock().unwrap().clone();
            self.targets().map(|t| (t, warning))
        }
        fn list(&self, host: &str) -> Result<Vec<KitchenInfo>, BridgeError> {
            self.hosts
                .lock()
                .unwrap()
                .get(host)
                .cloned()
                .ok_or_else(|| BridgeError::Unreachable(format!("{host}: timed out")))
        }
        fn suspend(&self, host: &str, id: &str) -> Result<(), BridgeError> {
            assert!(!*self.panic.lock().unwrap(), "a suspend that panics");
            self.calls
                .lock()
                .unwrap()
                .push(format!("suspend {host} {id}"));
            if let Some(g) = &self.gate {
                g.wait();
            }
            if self.refuse.lock().unwrap().iter().any(|r| r == id) {
                return Err(BridgeError::Failed(format!(
                    "kitchen suspend on {host}: busy"
                )));
            }
            let mut hosts = self.hosts.lock().unwrap();
            for k in hosts.get_mut(host).into_iter().flatten() {
                if k.id == id {
                    k.running = false;
                }
            }
            Ok(())
        }
        fn reopen(&self, k: &KitchenRef, id: Option<&str>) -> Result<(), BridgeError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("reopen {} {}", k.host, id.unwrap_or(&k.name)));
            if let Some(g) = &self.reopen_gate {
                g.wait();
            }
            if self.refuse_reopen.lock().unwrap().contains(&k.name) {
                return Err(BridgeError::Failed(format!(
                    "kitchen open on {}: no such folder",
                    k.host
                )));
            }
            if *self.unconfirmed_key.lock().unwrap() {
                return Err(BridgeError::Unreachable(format!(
                    "{}: {}",
                    k.host,
                    crate::bridge::host_key_unconfirmed(&k.host, &k.host, None)
                )));
            }
            {
                let mut left = self.unresolved_reopens.lock().unwrap();
                if *left > 0 {
                    *left -= 1;
                    return Err(BridgeError::Unreachable(format!(
                        "{}: ssh: Could not resolve hostname {}.local",
                        k.host, k.host
                    )));
                }
            }
            let mut hosts = self.hosts.lock().unwrap();
            for i in hosts.get_mut(&k.host).into_iter().flatten() {
                if Some(i.id.as_str()) == id || i.name == k.name {
                    i.running = true;
                }
            }
            let mut dropped = self.dropped_reopens.lock().unwrap();
            if *dropped > 0 {
                *dropped -= 1;
                return Err(BridgeError::Unreachable(format!(
                    "{}: Connection to {} closed by remote host.",
                    k.host, k.host
                )));
            }
            Ok(())
        }
    }

    fn until(what: &str, f: impl Fn() -> bool) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !f() {
            assert!(std::time::Instant::now() < end, "timed out waiting: {what}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    fn stop_with(d: &Path, fake: &Arc<Fake>) -> Arc<Stop> {
        let s = Arc::new(Stop::load(d));
        s.set_kitchens(Arc::clone(fake) as Arc<dyn Kitchens>);
        s
    }

    fn result_of(s: &Stop, name: &str) -> (Option<Before>, Outcome) {
        let st = s.state();
        let k = st.kitchens.iter().find(|k| k.name == name).unwrap();
        (k.before, k.result)
    }

    #[test]
    fn suspend_keeps_stub_schedules_silent_until_resume_with_a_fake_clock() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path().to_path_buf();
        std::fs::write(root.join("kitchen"), include_str!("stop/scheduled_cli.sh")).unwrap();
        rig.project(crate::store::LOCAL, "chef", "/work/chef");
        std::fs::write(root.join("next"), "60").unwrap();
        std::fs::write(root.join("fired"), "0").unwrap();
        let tick = |now: u64| {
            std::fs::write(root.join("now"), now.to_string()).unwrap();
            let out = std::process::Command::new(root.join("kitchen"))
                .arg("_tick")
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            std::fs::read_to_string(root.join("fired"))
                .unwrap()
                .trim()
                .parse::<u64>()
                .unwrap()
        };
        assert_eq!(tick(60), 1, "control: the schedule fires before suspension");
        let bridge = Arc::new(rig.bridge);
        let stopped = Arc::new(Stop::load(&root.join("stop-state")));
        stopped.set_kitchens(bridge as Arc<dyn Kitchens>);
        stopped.stop("key");
        until("the stub kitchen suspended", || {
            stopped.state().settled && stopped.kitchen_turn_free()
        });
        assert_eq!(
            result_of(&stopped, "chef"),
            (Some(Before::Running), Outcome::Suspended)
        );
        assert!(root.join("suspended").exists());
        for now in [120, 180, 240, 300, 360] {
            assert_eq!(tick(now), 1, "no firing during five suspended minutes");
        }
        let stopped_view = serde_json::to_value(stopped.state()).unwrap();
        stopped.resume(&[]).unwrap();
        until("the stub kitchen reopened", || {
            !root.join("suspended").exists() && stopped.kitchen_turn_free()
        });
        stopped.wait_for_reopens();
        assert_eq!(tick(360), 2, "one overdue firing after resume");
        assert_eq!(tick(360), 2, "no burst of missed firings");
        assert_eq!(tick(420), 3, "normal cadence resumes");
        let calls = std::fs::read_to_string(root.join("schedule-calls")).unwrap();
        assert_eq!(
            calls
                .lines()
                .filter(|line| line.starts_with("suspend "))
                .count(),
            1
        );
        assert_eq!(
            calls
                .lines()
                .filter(|line| line.starts_with("resume-only "))
                .count(),
            1
        );
        assert!(calls.lines().any(|line| line == "suspend --kitchen-id i1"));
        assert!(calls
            .lines()
            .any(|line| line == "resume-only --kitchen-id i1"));
        assert!(
            stopped_view.get("unproven").is_none(),
            "verified suspension state has no schedule-disclaimer field"
        );
    }

    #[test]
    fn stop_suspends_every_project_kitchen_once_in_parallel_and_records_them() {
        let mut fake = Fake::with(
            &[
                ("local", "yoke"),
                ("local", "site"),
                ("box", "api"),
                ("local", "yoke"),
            ],
            &[
                (
                    "local",
                    vec![
                        info("k1", "yoke", true),
                        info("k2", "site", true),
                        info("k9", "other", true),
                    ],
                ),
                ("box", vec![info("b1", "api", true)]),
            ],
        );
        // Every suspend waits for the other two: only a parallel stop gets past.
        fake.gate = Some(Arc::new(std::sync::Barrier::new(3)));
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        let st = s.stop("key");
        assert!(st.stopped, "the stop returns before the kitchens answer");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(
            fake.calls(),
            ["suspend box b1", "suspend local k1", "suspend local k2"],
            "each project kitchen once, a kitchen no project uses never"
        );
        for name in ["yoke", "site", "api"] {
            assert_eq!(
                result_of(&s, name),
                (Some(Before::Running), Outcome::Suspended)
            );
        }
        // Recorded in stopped.json, so a relaunch knows what to reopen.
        let again = Stop::load(d.path());
        assert_eq!(again.state().kitchens.len(), 3);
        assert!(again.state().kitchens.iter().all(KitchenStop::reopens));
    }

    #[test]
    fn a_second_stop_after_a_kitchen_failed_retries_only_that_one() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke"), ("local", "site"), ("box", "api")],
            &[(
                "local",
                vec![info("k1", "yoke", true), info("k2", "site", true)],
            )],
        ));
        fake.refuse.lock().unwrap().push("k2".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        let first = s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "site"),
            (Some(Before::Running), Outcome::Running)
        );
        assert_eq!(result_of(&s, "api"), (None, Outcome::Unreachable));
        assert!(s
            .state()
            .kitchens
            .iter()
            .find(|k| k.name == "api")
            .unwrap()
            .problem
            .is_some());

        fake.refuse.lock().unwrap().clear();
        fake.hosts
            .lock()
            .unwrap()
            .insert("box".into(), vec![info("b1", "api", true)]);
        fake.calls.lock().unwrap().clear();
        let second = s.stop("button");
        until("the retry answered", || s.state().settled);
        assert_eq!(fake.calls(), ["suspend box b1", "suspend local k2"]);
        assert_eq!(
            result_of(&s, "site"),
            (Some(Before::Running), Outcome::Suspended)
        );
        assert_eq!(
            result_of(&s, "api"),
            (Some(Before::Running), Outcome::Suspended)
        );
        assert_eq!(
            (second.at, second.by),
            (first.at, first.by),
            "the first stop's time and cause stay"
        );
    }

    #[test]
    fn resume_reopens_exactly_what_this_stop_suspended() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke"), ("local", "asleep"), ("local", "stuck")],
            &[(
                "local",
                vec![
                    info("k1", "yoke", true),
                    info("k2", "asleep", false),
                    info("k3", "stuck", true),
                ],
            )],
        ));
        fake.refuse.lock().unwrap().push("k3".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "asleep"),
            (Some(Before::Suspended), Outcome::Suspended)
        );
        // A second stop finds "yoke" suspended by now; it was running before, and stays so.
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "yoke"),
            (Some(Before::Running), Outcome::Suspended)
        );
        fake.calls.lock().unwrap().clear();
        let st = s.resume(&[]).unwrap();
        assert!(!st.stopped);
        until("the reopen ran", || {
            !fake.calls().is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(
            fake.calls(),
            ["reopen local k1"],
            "never one suspended before the stop, nor one that failed to stop"
        );
    }

    #[test]
    fn resume_waits_until_every_kitchen_has_answered() {
        let mut fake = Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        );
        let gate = Arc::new(std::sync::Barrier::new(2));
        fake.gate = Some(Arc::clone(&gate));
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("the suspend started", || !fake.calls().is_empty());
        assert!(!s.state().settled);
        let message = s.resume(&[]).unwrap_err();
        assert!(s.is_stopped());
        gate.wait();
        until("every kitchen answered", || s.state().settled);
        assert!(!s.resume(&[]).unwrap().stopped);
        assert_eq!(message, "Wait for Stop to finish, then Resume.");
    }

    #[test]
    fn a_relaunch_keeps_the_kitchens_and_counts_unanswered_ones_as_unreachable() {
        let d = tempfile::tempdir().unwrap();
        let saved = Stopped {
            at: 1,
            by: "key".into(),
            checked: true,
            kitchens_problem: None,
            kitchens: vec![
                KitchenStop {
                    host: "local".into(),
                    name: "yoke".into(),
                    id: Some("k1".into()),
                    before: Some(Before::Running),
                    result: Outcome::Pending,
                    problem: None,
                    failed_at: None,
                    called: None,
                },
                KitchenStop {
                    host: "local".into(),
                    name: "site".into(),
                    id: Some("k2".into()),
                    before: Some(Before::Running),
                    result: Outcome::Suspended,
                    problem: None,
                    failed_at: None,
                    called: None,
                },
            ],
        };
        crate::store::write_json(&d.path().join(FILE), &saved).unwrap();
        let st = Stop::load(d.path()).state();
        assert!(st.settled, "nothing left to wait for");
        assert_eq!(st.kitchens[0].result, Outcome::Unreachable);
        assert_eq!(st.kitchens[1].result, Outcome::Suspended);
        // A stop saved before kitchens were recorded still reads.
        std::fs::write(d.path().join(FILE), r#"{"at":5,"by":"menu"}"#).unwrap();
        let old = Stop::load(d.path()).state();
        assert!(old.stopped && old.kitchens.is_empty());
    }

    #[test]
    fn after_an_unreadable_stop_resume_reopens_only_ticked_project_kitchens() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke"), ("local", "site")],
            &[(
                "local",
                vec![
                    info("k1", "yoke", false),
                    info("k2", "site", false),
                    info("k9", "other", false),
                ],
            )],
        ));
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{ not json").unwrap();
        let s = stop_with(d.path(), &fake);
        assert_eq!(s.state().by.as_deref(), Some("unreadable"));
        assert_eq!(
            suspended_now(&*fake).unwrap(),
            [kref("local", "yoke"), kref("local", "site")]
        );
        s.resume(&[kref("local", "site"), kref("local", "other")])
            .unwrap();
        until("the reopen ran", || {
            !fake.calls().is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(fake.calls(), ["reopen local site"]);
    }

    #[test]
    fn a_kitchen_found_running_is_saved_as_running_before_it_is_asked_to_suspend() {
        let mut fake = Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        );
        let gate = Arc::new(std::sync::Barrier::new(2));
        fake.gate = Some(Arc::clone(&gate));
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("the suspend started", || !fake.calls().is_empty());
        // Yoke quits now, mid-call (its saved stop copied as it was); the kitchen goes on to
        // suspend.
        let after = tempfile::tempdir().unwrap();
        std::fs::copy(d.path().join(FILE), after.path().join(FILE)).unwrap();
        let relaunched = Arc::new(Stop::load(after.path()));
        let k = &relaunched.state().kitchens[0];
        assert_eq!(
            (k.before, k.result),
            (Some(Before::Running), Outcome::Unreachable)
        );
        gate.wait();
        until("every kitchen answered", || s.state().settled);
        // Retry on the relaunched app finds it suspended, and Resume still reopens it.
        relaunched.set_kitchens(Arc::clone(&fake) as Arc<dyn Kitchens>);
        relaunched.stop("button");
        until("the retry answered", || relaunched.state().settled);
        assert_eq!(
            result_of(&relaunched, "yoke"),
            (Some(Before::Running), Outcome::Suspended)
        );
        fake.calls.lock().unwrap().clear();
        relaunched.resume(&[]).unwrap();
        until("the reopen ran", || {
            !fake.calls().is_empty() && relaunched.kitchen_turn_free()
        });
        assert_eq!(fake.calls(), ["reopen local k1"]);
    }

    #[test]
    fn the_bar_isnt_told_kitchens_stopped_until_a_pass_has_checked_them() {
        let mut fake = Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        );
        // Each pass waits here until the test lets it read the projects.
        let gate = Arc::new(std::sync::Barrier::new(2));
        fake.targets_gate = Some(Arc::clone(&gate));
        let fake = Arc::new(fake);
        *fake.no_projects.lock().unwrap() = Some("projects.json: permission denied".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        let st = s.stop("key");
        assert!(!st.settled && !st.checked, "not before the pass has run");
        gate.wait();
        until("the pass ended", || s.state().settled);
        let st = s.state();
        assert!(!st.checked);
        assert_eq!(
            st.kitchens_problem.as_deref(),
            Some("projects.json: permission denied")
        );
        *fake.no_projects.lock().unwrap() = None;
        s.stop("button");
        gate.wait();
        until("the retry ended", || s.state().settled);
        let st = s.state();
        assert!(st.checked && st.kitchens_problem.is_none());
        // A later retry that can't read the projects takes "checked" back.
        *fake.no_projects.lock().unwrap() = Some("gone".into());
        s.stop("button");
        gate.wait();
        until("the second retry ended", || s.state().settled);
        assert!(!s.state().checked);
        // An older stopped.json has checked nothing.
        std::fs::write(d.path().join(FILE), r#"{"at":5,"by":"menu"}"#).unwrap();
        assert!(!Stop::load(d.path()).state().checked);
    }

    #[test]
    fn a_target_list_that_may_be_incomplete_still_stops_the_known_kitchens_and_says_so() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let why = "Yoke couldn't read its swarm repair history, so a swarm a project used before a repair wasn't checked.";
        *fake.targets_warning.lock().unwrap() = Some(why.into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("the pass ended", || s.state().settled);
        let st = s.state();
        assert_eq!(result_of(&s, "yoke").1, Outcome::Suspended);
        assert!(st.checked, "the known kitchens were checked");
        assert_eq!(st.kitchens_problem.as_deref(), Some(why));
        *fake.targets_warning.lock().unwrap() = None;
        s.stop("button");
        until("the retry ended", || s.state().settled);
        assert!(s.state().kitchens_problem.is_none());
    }

    #[test]
    fn a_pass_that_panics_still_lets_resume_and_the_next_stop_run() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        *fake.panic.lock().unwrap() = true;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("the pass ended", || s.state().settled);
        assert_eq!(result_of(&s, "yoke").1, Outcome::Unreachable);
        *fake.panic.lock().unwrap() = false;
        s.stop("button");
        until("the retry ended", || {
            s.state().settled && s.kitchen_turn_free()
        });
        assert_eq!(
            result_of(&s, "yoke"),
            (Some(Before::Running), Outcome::Suspended)
        );
        assert!(s.state().checked);
        // A retry that breaks off before reaching any kitchen takes "checked" back.
        *fake.panic_targets.lock().unwrap() = true;
        s.stop("button");
        until("the broken retry ended", || {
            s.state().settled && s.kitchen_turn_free()
        });
        let st = s.state();
        assert!(!st.checked && st.kitchens_problem.is_some());
        *fake.panic_targets.lock().unwrap() = false;
        s.stop("button");
        until("the next retry ended", || {
            s.state().settled && s.kitchen_turn_free()
        });
        let st = s.state();
        assert!(st.checked && st.kitchens_problem.is_none());
        assert_eq!(result_of(&s, "yoke").1, Outcome::Suspended);
        assert!(!s.resume(&[]).unwrap().stopped);
    }

    #[test]
    fn a_ticked_kitchen_that_cant_be_checked_is_named_not_skipped_quietly() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", false)])],
        ));
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{ not json").unwrap();
        let s = stop_with(d.path(), &fake);
        *fake.no_projects.lock().unwrap() = Some("projects.json: permission denied".into());
        s.resume(&[kref("local", "yoke")]).unwrap();
        until("the reopen ran", || !s.state().not_reopened.is_empty());
        assert_eq!(
            s.state().not_reopened,
            ["yoke on local: couldn't check that a project uses it: projects.json: permission denied"]
        );
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn a_panic_while_the_saved_stop_is_held_doesnt_break_the_stop() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke"), ("local", "site")],
            &[(
                "local",
                vec![info("k1", "yoke", true), info("k2", "site", true)],
            )],
        ));
        // "site" refuses at first, so the retry under the poisoned lock has work to do.
        fake.refuse.lock().unwrap().push("k2".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "site"),
            (Some(Before::Running), Outcome::Running)
        );
        let held = Arc::clone(&s);
        let _ = std::thread::spawn(move || {
            let _g = held.saved();
            panic!("broken while held");
        })
        .join();
        assert!(s.saved.is_poisoned());
        assert!(s.state().stopped);
        assert!(s.suspended(&kref("local", "yoke")));
        // A pass under the poisoned lock still runs to the end and records its answer.
        fake.refuse.lock().unwrap().clear();
        s.stop("button");
        until("the retry answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "site"),
            (Some(Before::Running), Outcome::Suspended)
        );
        assert!(s.state().checked && s.state().kitchens_problem.is_none());
        assert!(!s.resume(&[]).unwrap().stopped);
        assert!(s.stop("key").stopped);
        until("the last pass ended", || s.state().settled);
    }

    #[test]
    fn a_kitchen_yoke_couldnt_find_is_unreachable_not_stopped() {
        let fake = Arc::new(Fake::with(
            &[("local", "")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(result_of(&s, ""), (None, Outcome::Unreachable));
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn of_two_kitchens_sharing_a_name_the_running_one_is_suspended() {
        let listed = [info("k1", "yoke", false), info("k2", "yoke", true)];
        assert_eq!(pick(&listed, "yoke").unwrap().id, "k2");
        assert_eq!(
            pick(&listed, "k1").unwrap().id,
            "k1",
            "an id names exactly one"
        );
        assert!(pick(&listed, "").is_none());
    }

    #[test]
    fn a_project_naming_its_kitchen_by_id_reads_stopped() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert!(s.suspended(&kref("local", "yoke")));
        assert!(s.suspended(&kref("local", "k1")));
        assert!(!s.suspended(&kref("box", "k1")));
        assert!(!s.suspended(&kref("local", "")));
    }

    #[test]
    fn a_kitchen_that_wont_reopen_is_named_after_resume() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || !s.state().not_reopened.is_empty());
        assert!(s.state().not_reopened[0].starts_with("yoke on local: "));
    }

    #[test]
    fn a_mac_that_cant_be_found_for_a_moment_is_reopened_without_a_word() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.unresolved_reopens.lock().unwrap() = 2;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_millis(300), Duration::from_millis(300)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        // Between attempts the bar has nothing to show.
        until("the first attempt failed", || fake.calls().len() == 1);
        assert!(s.state().not_reopened.is_empty());
        assert!(!s.kitchen_turn_free(), "still retrying");
        until("the reopen ran", || s.kitchen_turn_free());
        assert!(s.state().not_reopened.is_empty());
        assert_eq!(fake.calls().len(), 3, "two failed tries, then it opened");
        assert!(!d.path().join(REOPEN_FILE).exists());
    }

    #[test]
    fn a_mac_still_missing_after_every_retry_is_named() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.unresolved_reopens.lock().unwrap() = 99;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_millis(1), Duration::from_millis(1)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(fake.calls().len(), 3, "one try and two retries");
        assert!(s.state().not_reopened[0].contains("Could not resolve hostname"));
    }

    #[test]
    fn a_stop_while_waiting_to_retry_ends_the_wait_at_once() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.unresolved_reopens.lock().unwrap() = 99;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_secs(600)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the first attempt failed", || fake.calls().len() == 1);
        let pressed = std::time::Instant::now();
        s.stop("key");
        until("the stop's pass ran", || {
            s.state().settled && s.kitchen_turn_free()
        });
        assert!(pressed.elapsed() < Duration::from_secs(5));
        assert_eq!(fake.calls().len(), 1, "no retry after the stop");
    }

    #[test]
    fn an_unconfirmed_host_key_is_named_without_waiting() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.unconfirmed_key.lock().unwrap() = true;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_secs(600)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(fake.calls().len(), 1);
        assert!(s.state().not_reopened[0].contains("accept its key"));
    }

    #[test]
    fn a_kitchen_that_opened_before_the_connection_dropped_is_not_opened_again() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.dropped_reopens.lock().unwrap() = 1;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_millis(1)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            s.kitchen_turn_free() && !fake.calls().is_empty()
        });
        assert_eq!(fake.calls(), ["reopen imac k1"], "opened once");
        assert!(s.state().not_reopened.is_empty());
        assert!(!d.path().join(REOPEN_FILE).exists());
    }

    #[test]
    fn another_kitchen_of_the_same_name_running_is_not_taken_for_this_one() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.unresolved_reopens.lock().unwrap() = 1;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_millis(300)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the first attempt failed", || fake.calls().len() == 1);
        // Someone opened another kitchen called yoke on that Mac meanwhile.
        fake.hosts
            .lock()
            .unwrap()
            .get_mut("imac")
            .unwrap()
            .push(info("k9", "yoke", true));
        until("the reopen ran", || s.kitchen_turn_free());
        assert_eq!(fake.calls(), ["reopen imac k1", "reopen imac k1"]);
    }

    #[test]
    fn retry_by_hand_asks_once() {
        let fake = Arc::new(Fake::with(
            &[("imac", "yoke")],
            &[("imac", vec![info("k1", "yoke", true)])],
        ));
        *fake.unresolved_reopens.lock().unwrap() = 99;
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.set_reopen_waits(&[Duration::from_millis(1)]);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        fake.calls.lock().unwrap().clear();
        s.set_reopen_waits(&[Duration::from_secs(600)]);
        s.retry_reopen().unwrap();
        until("the retry ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(fake.calls().len(), 1);
    }

    #[test]
    fn a_kitchen_that_wont_reopen_is_still_named_after_a_relaunch() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || !s.state().not_reopened.is_empty());
        let again = stop_with(d.path(), &fake);
        assert!(!again.is_stopped());
        assert_eq!(again.state().not_reopened, s.state().not_reopened);
    }

    #[test]
    fn a_quit_while_a_kitchen_reopens_leaves_it_to_reopen() {
        let mut fake = Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        );
        let gate = Arc::new(std::sync::Barrier::new(2));
        fake.reopen_gate = Some(Arc::clone(&gate));
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen started", || {
            fake.calls().iter().any(|c| c.starts_with("reopen"))
        });
        // What a relaunch finds while the reopen hasn't answered.
        let relaunched = Stop::load(d.path());
        gate.wait();
        assert_eq!(
            relaunched.state().not_reopened,
            ["yoke on local: Yoke quit before it reopened"]
        );
        until("the reopen ran", || s.kitchen_turn_free());
    }

    #[test]
    fn retry_reopens_a_short_mac_name_a_failed_resume_saved_over_its_local_address() {
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::mdns_rig();
        bridge
            .store()
            .add_project(
                "Pool House iMac",
                "/work/chef",
                KitchenRef {
                    host: "box".into(),
                    name: "chef".into(),
                },
            )
            .unwrap();
        std::fs::write(dir.path().join("kitchen-hook"), r#"case "$1" in
  ls) echo '{"operations":["resume-only","start-delivery"],"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":false}]}' ;;
  resume-only) echo '{"code":"resumed","attempt":"a1"}' ;;
  status) echo '{"agents":[{"alive":true,"agent":{"name":"sous","ready":true}}]}' ;;
  start-delivery) echo '{"code":"released"}' ;;
  *) exit 99 ;;
esac"#).unwrap();
        let state = dir.path().join("stop");
        std::fs::create_dir_all(&state).unwrap();
        let failed = KitchenStop {
            host: "box".into(),
            name: "chef".into(),
            id: Some("i1".into()),
            before: Some(Before::Running),
            result: Outcome::Suspended,
            problem: Some("can't reach box: ssh: Could not resolve hostname box".into()),
            failed_at: None,
            called: None,
        };
        crate::store::write_json(&state.join(REOPEN_FILE), &vec![failed]).unwrap();
        let s = Arc::new(Stop::load(&state));
        s.set_kitchens(Arc::new(bridge));
        assert_eq!(s.state().not_reopened.len(), 1);
        s.retry_reopen().unwrap();
        until("the retry ran", || {
            s.kitchen_turn_free() && !state.join(REOPEN_FILE).exists()
        });
        assert!(s.state().not_reopened.is_empty());
        let log = std::fs::read_to_string(dir.path().join("kitchen.log")).unwrap();
        assert!(log.contains("resume-only\0--kitchen-id\0i1"), "{log:?}");
    }

    #[test]
    fn a_started_kitchen_is_asked_about_by_its_id_beside_a_namesake() {
        // The pass takes the namesake that runs, k2, for the project's kitchen.
        let fake = Arc::new(Fake::with(
            &[("local", "chef")],
            &[(
                "local",
                vec![info("k2", "chef", true), info("k1", "chef", false)],
            )],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("the pass ended", || s.state().settled);
        assert_eq!(fake.calls(), ["suspend local k2"]);
        // k1 comes up, and won't stop at first.
        fake.hosts.lock().unwrap().get_mut("local").unwrap()[1].running = true;
        fake.refuse.lock().unwrap().push("k1".into());
        fake.calls.lock().unwrap().clear();
        let chef = kref("local", "chef");
        assert_eq!(s.suspend_started(&chef, "k1"), Some(Outcome::Running));
        assert!(!s.suspended(&chef), "k1 still runs");
        fake.refuse.lock().unwrap().clear();
        s.stop("key");
        until("Retry ended", || s.state().settled);
        assert_eq!(fake.calls(), ["suspend local k1", "suspend local k1"]);
        for row in s.state().kitchens {
            let got = (row.name.as_str(), row.before, row.result);
            assert_eq!(got, ("chef", Some(Before::Running), Outcome::Suspended));
        }
        assert!(s.suspended(&chef));
        fake.calls.lock().unwrap().clear();
        fake.refuse_reopen.lock().unwrap().push("k1".into());
        s.resume(&[]).unwrap();
        until("both were asked", || {
            fake.calls().len() == 2 && s.kitchen_turn_free()
        });
        assert_eq!(fake.calls(), ["reopen local k1", "reopen local k2"]);
        // One that wouldn't reopen is still the project's, and Retry reopens it.
        let st = s.state();
        assert!(st.left_suspended.is_empty(), "{:?}", st.left_suspended);
        assert_eq!(st.not_reopened.len(), 1);
        assert!(st.not_reopened[0].starts_with("chef on local"));
        fake.refuse_reopen.lock().unwrap().clear();
        s.retry_reopen().unwrap();
        until("Retry reopened it", || s.state().not_reopened.is_empty());
    }

    #[test]
    fn retry_asks_about_the_kitchen_that_was_started_once_its_mac_answers() {
        let fake = Arc::new(Fake::with(&[("mini", "chef")], &[]));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("the pass ended", || s.state().settled);
        let chef = kref("mini", "chef");
        assert_eq!(s.suspend_started(&chef, "k1"), Some(Outcome::Unreachable));
        fake.hosts.lock().unwrap().insert(
            "mini".into(),
            vec![info("k2", "chef", true), info("k1", "chef", true)],
        );
        s.stop("key");
        until("Retry ended", || s.state().settled);
        assert_eq!(fake.calls(), ["suspend mini k1"]);
        assert_eq!(
            result_of(&s, "chef"),
            (Some(Before::Running), Outcome::Suspended)
        );
    }

    #[test]
    fn retry_leaves_a_namesake_alone_once_the_recorded_kitchen_is_gone() {
        for running in [true, false] {
            let fake = Arc::new(Fake::with(&[("mini", "chef")], &[]));
            let d = tempfile::tempdir().unwrap();
            let s = stop_with(d.path(), &fake);
            s.stop("key");
            until("the pass ended", || s.state().settled);
            let chef = kref("mini", "chef");
            assert_eq!(s.suspend_started(&chef, "k1"), Some(Outcome::Unreachable));
            let namesake = vec![info("k2", "chef", running)];
            fake.hosts.lock().unwrap().insert("mini".into(), namesake);
            s.stop("key");
            until("Retry ended", || s.state().settled);
            assert!(fake.calls().is_empty(), "{:?}", fake.calls());
            let row = s.state().kitchens.remove(0);
            assert_eq!(row.id.as_deref(), Some("k1"));
            // One that runs isn't called stopped.
            let expected = if running {
                Outcome::Running
            } else {
                Outcome::Suspended
            };
            assert_eq!(row.result, expected);
            assert!(!row.reopens());
            // Resume, then Stop, stops them, as the row says.
            s.resume(&[]).unwrap();
            s.stop("key");
            until("the new stop ended", || s.state().settled);
            let calls: &[&str] = if running { &["suspend mini k2"] } else { &[] };
            assert_eq!(fake.calls(), calls);
        }
    }

    #[test]
    fn retry_reopens_what_failed_and_forgets_it_once_reopened() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke"), ("local", "api")],
            &[(
                "local",
                vec![info("k1", "yoke", true), info("k2", "api", true)],
            )],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        fake.refuse_reopen.lock().unwrap().clear();
        fake.calls.lock().unwrap().clear();
        s.retry_reopen().unwrap();
        until("the retry ran", || {
            !fake.calls().is_empty() && s.kitchen_turn_free()
        });
        assert!(s.state().not_reopened.is_empty());
        assert_eq!(
            fake.calls(),
            ["reopen local k1"],
            "only the one that failed"
        );
        assert!(!d.path().join(REOPEN_FILE).exists());
        assert!(stop_with(d.path(), &fake).state().not_reopened.is_empty());
    }

    #[test]
    fn a_failed_reopen_keeps_when_it_failed_across_a_relaunch() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        let before = now();
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        let at = s.state().not_reopened_at.expect("a failure has a time");
        assert!(before <= at && at <= now());
        assert_eq!(Stop::load(d.path()).state().not_reopened_at, Some(at));
    }

    #[test]
    fn a_failure_saved_without_a_time_dates_from_the_saved_list() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join(REOPEN_FILE);
        std::fs::write(
            &path,
            r#"[{"host":"local","name":"yoke","result":"suspended","problem":"timed out"}]"#,
        )
        .unwrap();
        let day_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(day_ago)
            .unwrap();
        let expected = day_ago
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let st = Stop::load(d.path()).state();
        assert_eq!(st.not_reopened, ["yoke on local: timed out"]);
        assert_eq!(st.not_reopened_at, Some(expected));
    }

    #[test]
    fn retry_is_refused_while_stopped() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        fake.calls.lock().unwrap().clear();
        assert!(s.retry_reopen().is_err());
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn a_kitchen_left_to_reopen_is_reopened_by_the_next_resume() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        // Stopped again with the kitchen still suspended from the first stop.
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "yoke"),
            (Some(Before::Running), Outcome::Suspended),
            "Yoke suspended it, so Resume owes it a reopen"
        );
        fake.refuse_reopen.lock().unwrap().clear();
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !fake.calls().is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(fake.calls(), ["reopen local k1"]);
        assert!(s.state().not_reopened.is_empty());
        assert!(!d.path().join(REOPEN_FILE).exists());
    }

    #[test]
    fn a_kitchen_left_to_reopen_stays_listed_when_the_next_stop_cant_reach_it() {
        let fake = Arc::new(Fake::with(
            &[("studio", "api")],
            &[("studio", vec![info("s1", "api", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("api".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        fake.hosts.lock().unwrap().clear();
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        assert_eq!(result_of(&s, "api").1, Outcome::Unreachable);
        fake.calls.lock().unwrap().clear();
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !fake.calls().is_empty() && s.kitchen_turn_free()
        });
        assert_eq!(
            fake.calls(),
            ["reopen studio s1"],
            "still owed, so tried again"
        );
        assert!(s.state().not_reopened[0].starts_with("api on studio: "));
    }

    #[test]
    fn a_kitchen_no_project_uses_is_no_longer_kept_to_reopen() {
        for refuses_to_bring_back in [false, true] {
            no_longer_kept_to_reopen(refuses_to_bring_back);
        }
    }

    fn no_longer_kept_to_reopen(refuses_to_bring_back: bool) {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        // The project is removed; its kitchen still won't reopen.
        let mut gone = Fake::with(&[], &[("local", vec![info("k1", "yoke", false)])]);
        gone.refuse_reopen = Mutex::new(vec!["yoke".into()]);
        gone.refuses_to_bring_back = refuses_to_bring_back;
        let gone = Arc::new(gone);
        let s = stop_with(d.path(), &gone);
        s.retry_reopen().unwrap();
        until("the retry ran", || !s.state().left_suspended.is_empty());
        s.wait_for_reopens();
        assert_eq!(gone.calls().is_empty(), refuses_to_bring_back);
        assert!(s.state().not_reopened.is_empty());
        assert_eq!(s.state().left_suspended, ["yoke on local"]);
        assert!(!d.path().join(REOPEN_FILE).exists());
        assert!(Stop::load(d.path()).state().not_reopened.is_empty());
        s.stop("key");
        assert!(
            s.state().left_suspended.is_empty(),
            "a new stop starts over"
        );
        until("every kitchen answered", || s.state().settled);
    }

    #[test]
    fn a_kitchen_found_running_once_its_mac_answers_is_still_brought_back() {
        for slow in [false, true] {
            found_running_is_brought_back(slow);
        }
    }

    fn found_running_is_brought_back(slow: bool) {
        let mut fake = Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        );
        fake.slow = slow;
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        // Up again, by a start whose answer was lost: its work may still wait.
        fake.hosts.lock().unwrap().get_mut("local").unwrap()[0].running = true;
        *fake.away.lock().unwrap() = Some(1);
        s.set_reopen_waits(&[std::time::Duration::from_millis(1)]);
        s.resume(&[]).unwrap();
        s.wait_for_reopens();
        assert_eq!(fake.calls(), ["bring back yoke", "suspend local k1"]);
        assert!(s.state().not_reopened.is_empty());
    }

    #[test]
    fn a_mac_that_is_away_holds_up_no_other_macs_agents() {
        let mut fake = Fake::with(
            &[("local", "yoke"), ("box", "chef")],
            &[
                ("local", vec![info("k1", "yoke", true)]),
                ("box", vec![info("k2", "chef", true)]),
            ],
        );
        fake.gone = Some("box".into());
        *fake.away.lock().unwrap() = Some(0);
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.set_reopen_waits(&[std::time::Duration::from_secs(60)]);
        s.resume(&[]).unwrap();
        until("the Mac that answers has its agents back", || {
            fake.calls().contains(&"bring back yoke".to_string())
        });
        assert!(!s.kitchen_turn_free(), "the other Mac is still tried");
        s.stop("key");
    }

    #[test]
    fn a_resume_is_refused_at_once_while_a_kitchen_has_yet_to_answer_the_stop() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.saved().as_mut().unwrap().kitchens[0].result = Outcome::Pending;
        let turn = s.hold_kitchen_turn();
        let me = Arc::clone(&s);
        let resume = std::thread::spawn(move || me.resume(&[]));
        std::thread::sleep(std::time::Duration::from_millis(300));
        let answered = resume.is_finished();
        drop(turn);
        assert!(answered);
        assert!(resume.join().unwrap().is_err());
    }

    #[test]
    fn a_resume_waiting_its_turn_keeps_nobody_from_the_saved_stop() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        let turn = s.hold_kitchen_turn();
        let me = Arc::clone(&s);
        let resume = std::thread::spawn(move || me.resume(&[]));
        // Long enough for it to wait its turn. Whoever has the turn can still read the stop.
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!resume.is_finished());
        let free = s.saved.try_lock().is_ok();
        drop(turn);
        assert!(free);
        assert!(!resume.join().unwrap().unwrap().stopped);
        s.wait_for_reopens();
        assert!(fake.calls().contains(&"reopen local k1".to_string()));
        // With nothing stopped, another Resume has nothing to wait for.
        let turn = s.hold_kitchen_turn();
        let me = Arc::clone(&s);
        let again = std::thread::spawn(move || me.resume(&[]));
        std::thread::sleep(std::time::Duration::from_millis(300));
        let answered = again.is_finished();
        drop(turn);
        assert!(answered);
    }

    #[test]
    fn a_kitchen_a_project_now_names_by_id_is_kept_to_reopen() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        let mut by_id = Fake::with(
            &[("local", "k1")],
            &[("local", vec![info("k1", "yoke", false)])],
        );
        by_id.refuse_reopen = Mutex::new(vec!["yoke".into()]);
        let by_id = Arc::new(by_id);
        let s = stop_with(d.path(), &by_id);
        s.retry_reopen().unwrap();
        until("the retry ran", || {
            !by_id.calls().is_empty() && s.kitchen_turn_free()
        });
        assert!(s.state().left_suspended.is_empty());
        assert!(s.state().not_reopened[0].starts_with("yoke on local: "));
    }

    #[test]
    fn a_kitchen_is_kept_to_reopen_when_the_projects_cant_be_read() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        fake.refuse_reopen.lock().unwrap().push("yoke".into());
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        *fake.no_projects.lock().unwrap() = Some("projects.json: unreadable".into());
        s.resume(&[]).unwrap();
        until("the reopen ran", || {
            !s.state().not_reopened.is_empty() && s.kitchen_turn_free()
        });
        assert!(s.state().not_reopened[0].contains("no such folder"));
        assert!(d.path().join(REOPEN_FILE).exists());
    }

    #[test]
    fn resume_still_runs_when_the_list_to_reopen_cant_be_saved() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        // A folder where the list would go.
        std::fs::create_dir(d.path().join(REOPEN_FILE)).unwrap();
        assert!(!s.resume(&[]).unwrap().stopped);
        until("the reopen ran", || {
            fake.calls().iter().any(|c| c.starts_with("reopen")) && s.kitchen_turn_free()
        });
    }

    #[test]
    fn a_resume_that_cant_remove_the_stop_leaves_the_list_as_it_was() {
        let fake = Arc::new(Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        ));
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        // A folder where the saved stop was: removing it fails.
        std::fs::remove_file(d.path().join(FILE)).unwrap();
        std::fs::create_dir_all(d.path().join(FILE).join("inside")).unwrap();
        assert!(s.resume(&[]).is_err() && s.is_stopped());
        assert!(!d.path().join(REOPEN_FILE).exists());
        assert!(s.state().not_reopened.is_empty());
        assert!(Stop::load(d.path()).state().not_reopened.is_empty());
    }

    #[test]
    fn an_unreadable_list_to_reopen_is_kept_aside() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(REOPEN_FILE), "not json").unwrap();
        let s = Stop::load(d.path());
        assert!(s.state().not_reopened.is_empty());
        assert_eq!(
            std::fs::read_to_string(d.path().join(format!("{REOPEN_FILE}.unreadable"))).unwrap(),
            "not json"
        );
    }

    #[test]
    fn a_stop_pressed_while_kitchens_reopen_waits_for_them() {
        let mut fake = Fake::with(
            &[("local", "yoke")],
            &[("local", vec![info("k1", "yoke", true)])],
        );
        let gate = Arc::new(std::sync::Barrier::new(2));
        fake.reopen_gate = Some(Arc::clone(&gate));
        let fake = Arc::new(fake);
        let d = tempfile::tempdir().unwrap();
        let s = stop_with(d.path(), &fake);
        s.stop("key");
        until("every kitchen answered", || s.state().settled);
        s.resume(&[]).unwrap();
        until("the reopen started", || {
            fake.calls().iter().any(|c| c.starts_with("reopen"))
        });
        // Stopped again while the kitchen is still coming back; the pass gets time to list it.
        s.stop("key");
        std::thread::sleep(std::time::Duration::from_millis(100));
        gate.wait();
        until("the second stop answered", || s.state().settled);
        assert_eq!(
            result_of(&s, "yoke"),
            (Some(Before::Running), Outcome::Suspended),
            "the reopen finished first, so the next Resume reopens it"
        );
    }

    #[test]
    fn a_stop_is_saved_and_a_reload_is_still_stopped() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        assert!(!s.is_stopped());
        let st = s.stop("key");
        assert!(st.stopped && s.is_stopped());
        assert_eq!(st.by.as_deref(), Some("key"));
        let again = Stop::load(d.path());
        assert!(again.is_stopped());
        assert_eq!(again.state().at, st.at);
    }

    #[test]
    fn a_look_at_the_saved_stop_changes_no_file() {
        let d = tempfile::tempdir().unwrap();
        let put = |name: &str, text: &str| std::fs::write(d.path().join(name), text).unwrap();
        let kept = || {
            let mut files: Vec<_> = (std::fs::read_dir(d.path()).unwrap())
                .map(|f| f.unwrap())
                .map(|f| {
                    let text = std::fs::read_to_string(f.path()).unwrap();
                    (f.file_name().into_string().unwrap(), text)
                })
                .collect();
            files.sort();
            files
        };
        let file = |name: &str, text: &str| (name.to_string(), text.to_string());
        let list = file("reopening.json", "not json");
        put("reopening.json", "not json");
        assert!(!is_saved(d.path()).unwrap());
        assert_eq!(kept(), std::slice::from_ref(&list));

        put("stopped.json", "{ not json");
        assert!(is_saved(d.path()).is_err());
        assert_eq!(kept(), [list.clone(), file("stopped.json", "{ not json")]);

        let stopped = r#"{"at":1,"by":"key"}"#;
        put("stopped.json", stopped);
        assert!(is_saved(d.path()).unwrap());
        assert_eq!(kept(), [list, file("stopped.json", stopped)]);
    }

    #[test]
    fn a_second_stop_changes_nothing() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        let told = Arc::new(Mutex::new(Vec::new()));
        let t = Arc::clone(&told);
        s.subscribe(move |on| t.lock().unwrap().push(on));
        let first = s.stop("key");
        let before = std::fs::read(d.path().join(FILE)).unwrap();
        let second = s.stop("button");
        assert_eq!(first, second);
        assert_eq!(std::fs::read(d.path().join(FILE)).unwrap(), before);
        assert_eq!(*told.lock().unwrap(), vec![true]);
    }

    #[test]
    fn an_unreadable_file_counts_as_stopped_and_is_kept() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{ not json").unwrap();
        let s = Arc::new(Stop::load(d.path()));
        assert!(s.is_stopped());
        assert_eq!(s.state().by.as_deref(), Some("unreadable"));
        assert_eq!(
            std::fs::read_to_string(d.path().join("stopped.json.unreadable")).unwrap(),
            "{ not json"
        );
        // And after a relaunch, still stopped.
        assert!(Stop::load(d.path()).is_stopped());
    }

    #[test]
    fn resume_clears_the_state_and_the_file_and_tells_listeners() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        let told = Arc::new(Mutex::new(Vec::new()));
        let t = Arc::clone(&told);
        s.subscribe(move |on| t.lock().unwrap().push(on));
        s.stop("button");
        let st = s.resume(&[]).unwrap();
        assert!(!st.stopped && !s.is_stopped());
        assert!(!d.path().join(FILE).exists());
        assert!(!Stop::load(d.path()).is_stopped());
        // Resuming while running is a no-op.
        s.resume(&[]).unwrap();
        assert_eq!(*told.lock().unwrap(), vec![true, false]);
    }

    #[test]
    fn a_stop_pressed_before_a_resume_tells_anyone_is_the_last_they_hear() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        let told: [Arc<Mutex<Vec<bool>>>; 2] = Default::default();
        for t in &told {
            let t = Arc::clone(t);
            s.subscribe(move |on| t.lock().unwrap().push(on));
        }
        s.stop("key");
        let again = Arc::clone(&s);
        *s.before_resume_tells.lock().unwrap() = Some(Box::new(move || {
            assert!(!again.is_stopped(), "the Resume has cleared the stop");
            again.stop("key");
        }));
        assert!(s.resume(&[]).unwrap().stopped);
        for t in &told {
            assert_eq!(*t.lock().unwrap(), [true, true]);
        }
        // The next Resume is told as ever.
        assert!(!s.resume(&[]).unwrap().stopped);
        for t in &told {
            assert_eq!(*t.lock().unwrap(), [true, true, false]);
        }
    }

    #[test]
    fn a_stop_pressed_while_a_resume_tells_its_listeners_is_the_last_they_hear() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        let told: [Arc<Mutex<Vec<bool>>>; 2] = Default::default();
        let gate = Arc::new(std::sync::Barrier::new(2));
        let (t, g) = (Arc::clone(&told[0]), Arc::clone(&gate));
        s.subscribe(move |on| {
            if !on {
                g.wait();
                g.wait();
            }
            t.lock().unwrap().push(on);
        });
        let t = Arc::clone(&told[1]);
        s.subscribe(move |on| t.lock().unwrap().push(on));
        s.stop("key");
        let waited = std::thread::scope(|scope| {
            scope.spawn(|| s.resume(&[]).unwrap());
            gate.wait();
            // The first listener is hearing the Resume, the second hasn't been told.
            let stopping = scope.spawn(|| s.stop("key"));
            until("the second stop began", || s.is_stopped());
            // Time for a Stop that doesn't wait its turn to be heard first.
            std::thread::sleep(Duration::from_millis(100));
            let waited = !stopping.is_finished();
            gate.wait();
            waited
        });
        assert!(waited, "the Stop waits its turn with the first listener");
        assert_eq!(*told[0].lock().unwrap(), [true, false, true]);
        assert_eq!(*told[1].lock().unwrap(), [true, true]);
    }

    #[test]
    fn resume_is_refused_while_the_saved_stop_cant_be_removed() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        s.stop("key");
        // A folder where the file was: removing it fails, as root too.
        std::fs::remove_file(d.path().join(FILE)).unwrap();
        std::fs::create_dir_all(d.path().join(FILE).join("inside")).unwrap();
        let r = s.resume(&[]);
        assert!(r.unwrap_err().starts_with("Couldn't resume"));
        assert!(s.is_stopped());
    }

    #[test]
    fn a_stop_that_couldnt_be_saved_says_so() {
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(&d.path().join("missing").join("deeper")));
        std::fs::write(
            d.path().join("missing"),
            "a file where the folder should be",
        )
        .unwrap();
        let st = s.stop("key");
        assert!(st.stopped && !st.saved);
        assert!(s.resume(&[]).unwrap().saved);
    }

    #[test]
    fn a_second_unreadable_file_doesnt_replace_the_first() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "first").unwrap();
        Stop::load(d.path());
        std::fs::write(d.path().join(FILE), "second").unwrap();
        Stop::load(d.path());
        std::fs::write(d.path().join(FILE), "third").unwrap();
        Stop::load(d.path());
        let mut kept: Vec<String> = std::fs::read_dir(d.path())
            .unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
            .filter(|t| ["first", "second", "third"].contains(&t.as_str()))
            .collect();
        kept.sort();
        assert_eq!(kept, ["first", "second", "third"]);
    }

    #[test]
    fn the_state_names_what_keeps_running_terminals_always() {
        let d = tempfile::tempdir().unwrap();
        let st = Stop::load(d.path()).state();
        assert!(st.running.iter().any(|r| r == "Terminals"));
    }

    #[test]
    fn starting_work_is_refused_and_reading_is_not() {
        assert_eq!(refused("chat_send"), Some("send to an agent"));
        assert_eq!(refused("agent_hire"), Some("hire an agent"));
        assert_eq!(refused("guest_join"), Some("join a project"));
        assert_eq!(refused("voice_start"), Some("use voice"));
        for cmd in ["idea_create", "idea_reopen", "idea_set_aside", "idea_undo"] {
            assert!(refused(cmd).is_some(), "{cmd}");
        }
        for cmd in [
            "product_links",
            "product_link_close",
            "product_link_person_remove",
            "product_link_email",
            "product_link_make",
            "product_link_remove",
        ] {
            assert!(refused(cmd).is_some(), "{cmd}");
        }
        for cmd in [
            "chat_history",
            "beads_list",
            "ideas_list",
            "stop_state",
            "resume_all",
            "voice_stop",
            "guest_leave",
        ] {
            assert_eq!(refused(cmd), None, "{cmd}");
        }
    }
}
