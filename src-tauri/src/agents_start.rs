//! Start agents: brings a project's stopped kitchen back with the same agents, one attempt at a
//! time. Ordinary starts use `resume-only` and failed lead changes use `recover-change`.
//! Both preserve saved conversations or change nothing. `bring_back` alone uses `open --resume`
//! where Kitchen has no `resume-only` (`open_again`).
//!
//! The kitchen is the one Yoke recorded for the project. Its Mac's `kitchen ls` has to show the
//! same id and folder, or nothing is started.
//!
//! Kitchen's own lock, on the Mac that runs the kitchen, is what keeps two starts apart. Here,
//! presses in one Yoke share one attempt and its answer. A start from anywhere else, such as
//! another copy of Yoke or another Mac, gets `Busy`, with the attempt to follow (`progress`).
//!
//! When the connection to another Mac drops partway, nobody here knows how the attempt ended. The
//! next press asks that Mac first, with commands that start nothing, and tries again only once
//! that attempt is over.
//!
//! Agents that come back are handed no waiting work until `kitchen start-delivery` names their
//! attempt. `start` leaves that to its caller; `press`, the Start agents button, sends it. When it
//! never arrived, the kitchen's status still names the attempt, and `hand_out` releases it.
//!
//! Resume after a Stop, and the reopen after a Mac restart (`kitchen_revive`), come through
//! `bring_back`: the same start and release, for the kitchen that was suspended or ended.
//!
//! A start is also the only time a kitchen changes to a newer build of Kitchen (`moved`), and only
//! from a build of Yoke's own: one the person's own Kitchen runs stays on that. `resume-only` checks
//! everything before it saves anything, so the newer build is asked to do it. If it refuses, the
//! saved agents are as they were and the build they had goes on serving them. Once it has saved
//! them, the older one can't read them, and there is no way back.

use crate::bridge::{BridgeError, KitchenBridge, KitchenInfo, CALL_TIMEOUT};
use crate::kitchen_builds::{self, Saved, Served};
use crate::stop::{Outcome, Stop};
use crate::store::{KitchenRef, Project};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::repair_context::{Facts, Observation, Step};

/// How long Yoke waits for the answer: the 60 seconds the lead has to check in, with room for the
/// checks before it and a slow connection.
pub(crate) const START_TIMEOUT: Duration = Duration::from_secs(120);

/// How long an attempt whose answer was lost can hold back another. Kitchen gives up on one well
/// before this, so a supervisor that still runs without its lead isn't starting it any more.
const LOST_FOR: Duration = Duration::from_secs(300);

/// The Kitchen command this needs, as `kitchen ls` lists it. A build without it isn't asked: it
/// could only offer `open --resume`, which can replace a lead whose conversation it can't continue.
const RESUME_ONLY: &str = "resume-only";
const RECOVER_CHANGE: &str = "recover-change";

/// The Kitchen command that hands agents that came back the work that waited.
const START_DELIVERY: &str = "start-delivery";

/// What a start needs free on the disk that holds the home folder there, in KiB: 1 GiB. An agent
/// that can't write its conversation loses it.
pub(crate) const MIN_FREE_KIB: u64 = 1024 * 1024;

/// The wait before `bring_back` asks again.
const BUSY_AGAIN: Duration = Duration::from_secs(2);

/// How long a kitchen that `open_again` opened has to be listed as running.
const COMES_UP: Duration = Duration::from_secs(60);

/// Why Yoke itself refused a start, beside Kitchen's own codes.
const DISK_FULL: &str = "disk_full";

/// Kitchen's `version_unsupported` where its running supervisor is the older one.
const SUPERVISOR_OLDER: &str = "supervisor_older";

/// Kitchen's code for saved agents, or a running supervisor, of a build it can't work with.
const VERSION_UNSUPPORTED: &str = "version_unsupported";

/// How long a build that refused a start has to be gone from the kitchen before another is asked.
const REFUSED_GONE: Duration = Duration::from_secs(5);

/// The waits before each further try to release the waiting work.
const RELEASE_AGAIN: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];

/// How a press ended.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Started {
    /// The lead is up with its conversation. Waiting work goes out once `attempt` is released;
    /// none means nothing waits for a release.
    Up { attempt: Option<String> },
    /// Someone else is starting them, or is using the kitchen.
    Busy { attempt: Option<String> },
    /// Kitchen wouldn't, for the reason `code` names, and left the saved agents as they were.
    Refused { code: String, text: String },
    /// What Yoke recorded and what that Mac runs disagree, so nothing was started.
    Mismatch { problem: String },
    /// That Mac's Kitchen has no `resume-only`.
    Unsupported,
    /// Everything is stopped, or Stop suspended these agents: only Resume brings them back.
    Stopped,
    /// That Mac didn't answer, and nothing was started.
    Unreachable { problem: String },
    /// The connection dropped after the start was asked for: it may have gone through.
    Unknown { problem: String },
    /// Any other failure.
    Failed { problem: String },
}

/// Where the last attempt on a kitchen stands, read without changing anything.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Progress {
    Up {
        attempt: Option<String>,
    },
    Starting,
    /// The saved session checked in, but cannot take work until its hold is resolved.
    Waiting {
        code: String,
    },
    /// The kitchen isn't running, so no attempt is under way.
    Ended,
}

/// A project's kitchen in this app folder, as Yoke recorded it: (app folder, host, name).
type Key = (PathBuf, String, String);

/// The attempt under way for each kitchen. Whoever comes first runs it; the rest wait for its
/// answer.
static UNDER_WAY: Mutex<Option<HashMap<Key, Arc<OnceLock<Started>>>>> = Mutex::new(None);

/// How many `bring_back`s of each kitchen go on, the waits between their attempts included.
static COMING_BACK: Mutex<Option<HashMap<Key, usize>>> = Mutex::new(None);

/// Counts one of them until it is dropped, panic or not.
struct ComingBack(Key);

impl ComingBack {
    fn begin(key: Key) -> ComingBack {
        let mut all = COMING_BACK.lock().unwrap_or_else(|e| e.into_inner());
        *all.get_or_insert_with(HashMap::new)
            .entry(key.clone())
            .or_default() += 1;
        ComingBack(key)
    }
}

impl Drop for ComingBack {
    fn drop(&mut self) {
        let mut all = COMING_BACK.lock().unwrap_or_else(|e| e.into_inner());
        let all = all.get_or_insert_with(HashMap::new);
        if let Some(n) = all.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                all.remove(&self.0);
            }
        }
    }
}

/// Independent starts keep their claim through the request and remember when it ended:
/// worker setup may still be unwinding after the shared recovery result is gone.
#[derive(Default)]
struct StartClaim {
    active: usize,
    ended: Option<Instant>,
}
type Claim = Arc<Mutex<StartClaim>>;
static START_CLAIMS: Mutex<Option<HashMap<Key, Claim>>> = Mutex::new(None);

fn start_claim(b: &KitchenBridge, k: &KitchenRef) -> Claim {
    Arc::clone(
        START_CLAIMS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_with(HashMap::new)
            .entry((
                b.store().dir().to_path_buf(),
                k.host.clone(),
                recorded(b, k),
            ))
            .or_default(),
    )
}

struct IndependentStart(Claim);
impl IndependentStart {
    fn begin(b: &KitchenBridge, k: &KitchenRef) -> Self {
        let claim = start_claim(b, k);
        claim.lock().unwrap_or_else(|e| e.into_inner()).active += 1;
        Self(claim)
    }
}
impl Drop for IndependentStart {
    fn drop(&mut self) {
        let mut claim = self.0.lock().unwrap_or_else(|e| e.into_inner());
        claim.active -= 1;
        claim.ended = Some(Instant::now());
    }
}

/// Cleanup and an independent start take the same lock: either cleanup finishes first,
/// or that start takes ownership and worker cancellation leaves its supervisor alone.
pub(crate) fn cleanup_unclaimed(
    b: &KitchenBridge,
    k: &KitchenRef,
    since: Instant,
    cleanup: impl FnOnce(),
) {
    let claim = start_claim(b, k);
    let claim = claim.lock().unwrap_or_else(|e| e.into_inner());
    if claim.active == 0 && claim.ended.is_none_or(|ended| ended < since) {
        cleanup();
    }
}

/// How each kitchen's last attempt in this Yoke ended, for `facts`.
static LAST: Mutex<Option<HashMap<Key, Step>>> = Mutex::new(None);

fn tried(key: &Key, started: &Started, took: Duration) {
    let (name, code) = match started {
        Started::Up { .. } => ("start", "ok"),
        Started::Busy { .. } => ("start", "busy"),
        Started::Refused { code, .. } if code == DISK_FULL => ("disk", DISK_FULL),
        Started::Refused { code, .. } => ("start", code.as_str()),
        Started::Mismatch { .. } => ("identify", "mismatch"),
        Started::Unsupported => ("start", "unsupported"),
        Started::Stopped => ("start", "stopped"),
        Started::Unreachable { .. } => ("start", "unreachable"),
        Started::Unknown { .. } => ("start", "unknown"),
        Started::Failed { .. } => ("start", "failed"),
    };
    let step = Step {
        name: Observation::Text(name.into()),
        code: Observation::Text(code.into()),
        duration_ms: Observation::Number(took.as_millis() as u64),
    };
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    last.get_or_insert_with(HashMap::new)
        .insert(key.clone(), step);
}

/// When the answer of a kitchen's last attempt was lost.
static LOST: Mutex<Option<HashMap<Key, Instant>>> = Mutex::new(None);

fn key(b: &KitchenBridge, k: &KitchenRef) -> Key {
    (
        b.store().dir().to_path_buf(),
        k.host.clone(),
        k.name.clone(),
    )
}

/// Start project `id`'s agents, or join the start already under way in this Yoke. Blocks until it
/// is over, up to a few minutes.
pub fn start(b: &KitchenBridge, stop: &Arc<Stop>, id: &str) -> Started {
    start_only(b, stop, id, None)
}

/// `start`, for kitchen `only` alone when one is named.
fn start_only(b: &KitchenBridge, stop: &Arc<Stop>, id: &str, only: Option<&str>) -> Started {
    let project = match b.store().get_project(id) {
        Ok(project) => project,
        Err(e) => {
            return Started::Failed {
                problem: e.to_string(),
            }
        }
    };
    let k = &project.kitchen;
    let _claim = IndependentStart::begin(b, k);
    loop {
        let started = joined(b, k, |key| {
            run(
                b,
                stop,
                k,
                key,
                || find_only(b, &project, only),
                &|| false,
                RESUME_ONLY,
            )
        });
        if !matches!(&started, Started::Refused { code, .. } if code == "setup_cancelled") {
            return started;
        }
    }
}

/// Whether the Kitchen on `host` can bring agents back without replacing any, and then hand them
/// their work. Starts nothing.
pub fn can_bring_back(b: &KitchenBridge, host: &str) -> crate::bridge::Result<bool> {
    Ok(list(b, host)?.can_resume())
}

/// Whether this engine can undo a failed lead change without replacing its conversation.
pub(crate) fn can_recover_change(b: &KitchenBridge, k: &KitchenRef) -> crate::bridge::Result<bool> {
    let program = b.kitchen_program(k)?;
    let listed = list_by(b, &k.host, &program)?;
    if ![RESUME_ONLY, START_DELIVERY, RECOVER_CHANGE]
        .iter()
        .all(|needed| listed.operations.iter().any(|o| o == needed))
    {
        return Ok(false);
    }
    // Even that serving client can be newer than its running supervisor.
    let answer = match b.kitchen_call_by(
        &k.host,
        &program,
        &k.name,
        &[RECOVER_CHANGE, "--check"],
        CALL_TIMEOUT,
    ) {
        Ok(answer) => answer,
        // An older supervisor can accept model changes but not this newer client's probe.
        Err(BridgeError::Failed(said))
            if said.contains("UNSUPPORTED:")
                && said.contains(r#"doesn't know the request op "check-change-recovery""#) =>
        {
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    let answer: serde_json::Value = serde_json::from_str(&answer).map_err(|_| {
        BridgeError::Failed("The engine's recovery check could not be read.".into())
    })?;
    match answer["code"].as_str() {
        Some("supported") => Ok(true),
        Some("version_unsupported") => Ok(false),
        _ => Err(BridgeError::Failed(
            "The engine's recovery support could not be confirmed.".into(),
        )),
    }
}

/// Bring back kitchen `k`, which Yoke suspended or a Mac restart ended, by its `id` when known, and
/// hand out the work that waited. When only the handing out fails, the kitchen's status says it
/// still waits. `Busy`, `Unknown` and `Unreachable` only after `START_TIMEOUT` of asking. Call it
/// outside Stop's kitchen turn: a start takes up to a minute, and a Stop pressed meanwhile must not
/// wait for it. Where Kitchen has no `resume-only`, `open_again` does it.
pub fn bring_back(b: &KitchenBridge, stop: &Stop, k: &KitchenRef, id: Option<&str>) -> Started {
    let _claim = IndependentStart::begin(b, k);
    let _coming_back = ComingBack::begin(key(b, k));
    let unstopped = stop.unstopped_while_borrowed();
    match bring_back_within(b, stop, k, id, START_TIMEOUT, &|| false) {
        // Nothing was asked to start yet.
        Started::Unsupported => {
            let began = Instant::now();
            let started = open_again(b, stop, k, id, &unstopped);
            tried(&key(b, k), &started, began.elapsed());
            started
        }
        started => started,
    }
}

/// `bring_back` with `kitchen open --resume`, for a Kitchen without `resume-only`. It continues each
/// saved conversation, and starts an agent afresh only when its conversation can't be continued. One
/// that runs already stays as it is. It answers before the lead is ready, so `Up` here means asked
/// for, and the kitchen reads as starting until its lead checks in. As with `resume-only`, a Stop
/// pressed meanwhile doesn't wait for it, and what came up after that Stop is suspended.
fn open_again(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    id: Option<&str>,
    unstopped: &dyn Fn() -> bool,
) -> Started {
    let id = id.map_or_else(|| recorded(b, k), str::to_string);
    let (id, was_running) = match named(b, k, &id) {
        Ok(target) => (target.kitchen.id, target.kitchen.running),
        Err(why) => return why,
    };
    if !unstopped() || stop.suspended(k) {
        return Started::Stopped;
    }
    let mut started = match b.reopen_kitchen(k, Some(&id)) {
        Ok(()) => Started::Up { attempt: None },
        Err(e) => open_failed(&e),
    };
    // Until it is listed as running, a Stop finds it down and leaves it.
    let until = Instant::now() + COMES_UP;
    let running = loop {
        if named(b, k, &id).is_ok_and(|t| t.kitchen.running) {
            break true;
        }
        if matches!(started, Started::Failed { .. }) || Instant::now() >= until {
            break false;
        }
        std::thread::sleep(Duration::from_millis(500));
    };
    let lead_up = || {
        named(b, k, &id)
            .is_ok_and(|t| matches!(ask(b, &k.host, &t.kitchen), Ok(Progress::Up { .. })))
    };
    started = match started {
        Started::Failed { .. } | Started::Unknown { .. } if running && lead_up() => {
            Started::Up { attempt: None }
        }
        // Its supervisor came up all the same, and its agents may have too. Asking again is safe.
        Started::Failed { problem } if running && !was_running => Started::Unknown { problem },
        // The answer was lost, and it came up. One that ran before says nothing of its agents.
        Started::Unknown { .. } if running && !was_running => Started::Up { attempt: None },
        started => started,
    };
    eprintln!(
        "yoke: kitchen {} on {} has no {RESUME_ONLY}; open --resume: {started:?}",
        k.name, k.host
    );
    let started = ended(stop, k, &id, &key(b, k), started);
    if !matches!(started, Started::Up { .. }) {
        return started;
    }
    if !unstopped() {
        return Started::Stopped;
    }
    crate::kitchen_revive::opened(b.store().dir(), k);
    log_recovery(b, k, "Asked their Mac to bring this project's agents back with their saved conversations. Stop everything stops them.");
    started
}

/// Follow a pending attempt within the caller's recovery window.
pub(crate) fn bring_back_within(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    id: Option<&str>,
    wait: Duration,
    cancelled: &dyn Fn() -> bool,
) -> Started {
    bring_back_operation(b, stop, k, id, wait, cancelled, RESUME_ONLY)
}

/// Undo a failed lead change using the engine's advertised transaction and follow readiness.
pub(crate) fn recover_change_within(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    id: Option<&str>,
    wait: Duration,
) -> Started {
    let _claim = IndependentStart::begin(b, k);
    bring_back_operation(b, stop, k, id, wait, &|| false, RECOVER_CHANGE)
}

fn bring_back_operation(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    id: Option<&str>,
    wait: Duration,
    cancelled: &dyn Fn() -> bool,
    operation: &str,
) -> Started {
    let id = id.map_or_else(|| recorded(b, k), str::to_string);
    let _coming_back = ComingBack::begin(key(b, k));
    let found = std::cell::RefCell::new(id.clone());
    let find = || {
        let target = named(b, k, &id)?;
        found.replace(target.kitchen.id.clone());
        Ok(target)
    };
    let until = Instant::now() + wait;
    // Someone else's start, or a Mac that dropped the connection: `run` asks how an attempt whose
    // answer was lost stands before it tries another.
    let again = |s: &Started| {
        matches!(
            s,
            Started::Busy { .. } | Started::Unknown { .. } | Started::Unreachable { .. }
        ) || matches!(s, Started::Refused { code, .. } if matches!(code.as_str(), "still_exiting" | "lead_not_ready" | "setup_cancelled"))
    };
    let mut unstopped;
    let mut reached_start = false;
    let started = loop {
        if cancelled() {
            return setup_cancelled();
        }
        unstopped = stop.unstopped_while_borrowed();
        let started = joined(b, k, |key| run(b, stop, k, key, find, cancelled, operation));
        if cancelled() {
            return setup_cancelled();
        }
        reached_start |= matches!(
            started,
            Started::Up { .. } | Started::Busy { .. } | Started::Unknown { .. }
        ) || matches!(&started, Started::Refused { code, .. } if matches!(code.as_str(), "lead_not_ready" | "lead_blocked" | "lead_paused"));
        if !again(&started) || Instant::now() >= until {
            break started;
        }
        std::thread::sleep(BUSY_AGAIN.min(until.saturating_duration_since(Instant::now())));
    };
    let started = match started {
        Started::Unreachable { problem } | Started::Failed { problem } if reached_start => {
            Started::Unknown { problem }
        }
        started => started,
    };
    let id = found.borrow();
    if (matches!(started, Started::Up { .. })
        || matches!(&started, Started::Refused { code, .. } if code == "lead_not_ready"))
        && unstopped()
    {
        crate::kitchen_revive::opened(b.store().dir(), k);
    }
    let started = match &started {
        Started::Up { attempt: Some(a) }
            if release_while(b, stop, k, &id, a, cancelled).is_none() =>
        {
            if cancelled() {
                setup_cancelled()
            } else {
                Started::Stopped
            }
        }
        // Up no more: a Stop since then suspended them, and a Resume may be starting them again.
        Started::Up { .. } if !unstopped() => Started::Stopped,
        _ => started,
    };
    if cancelled() {
        return setup_cancelled();
    }
    if let Some(words) = recovered_words(&started) {
        log_recovery(b, k, words);
    }
    started
}

/// The audit log of each project that uses `k` says Yoke brought its agents back.
fn log_recovery(b: &KitchenBridge, k: &KitchenRef, words: &str) {
    if let Ok(Some(projects)) = b.store().load_projects() {
        for project in projects.into_iter().filter(|p| p.kitchen == *k) {
            let fact = crate::audit::Fact::new(
                crate::yoked::log::now_secs(),
                "resume_agents",
                words.into(),
                crate::audit::Actor {
                    name: "Yoke".into(),
                    kind: "yoke".into(),
                    id: None,
                },
            );
            if let Err(e) = crate::audit::record(b.store().dir(), &project.id, &[fact]) {
                crate::applog::write(&format!("audit log for {} not written: {e}", project.id));
            }
        }
    }
}

fn setup_cancelled() -> Started {
    Started::Refused {
        code: "setup_cancelled".into(),
        text: "Worker setup was cancelled.".into(),
    }
}

fn recovered_words(started: &Started) -> Option<&'static str> {
    match started {
        Started::Up { .. } => Some("Brought back this project's agents with their conversations. Stop everything stops them."),
        Started::Refused { code, .. } if code == "lead_blocked" => Some("Brought back this project's agents with their conversations. The Concierge is waiting for attention and waiting work is held."),
        Started::Refused { code, .. } if code == "lead_paused" => Some("Brought back this project's agents with their conversations. The Concierge is paused and waiting work is held."),
        _ => None,
    }
}

/// Whether this Yoke is starting kitchen `k` now.
pub fn under_way(b: &KitchenBridge, k: &KitchenRef) -> bool {
    let key = key(b, k);
    let under_way = UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
    if (under_way.as_ref()).is_some_and(|all| all.contains_key(&key)) {
        return true;
    }
    drop(under_way);
    let coming_back = COMING_BACK.lock().unwrap_or_else(|e| e.into_inner());
    (coming_back.as_ref()).is_some_and(|all| all.contains_key(&key))
}

#[cfg(test)]
pub(crate) fn participants(b: &KitchenBridge, k: &KitchenRef) -> usize {
    UNDER_WAY
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|all| all.get(&key(b, k)))
        .map_or(0, |slot| Arc::strong_count(slot).saturating_sub(1))
}

/// Run `attempt` on `k`, or join the one already under way in this Yoke.
fn joined(b: &KitchenBridge, k: &KitchenRef, attempt: impl FnOnce(&Key) -> Started) -> Started {
    let key = key(b, k);
    let slot = {
        let mut under_way = UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            under_way
                .get_or_insert_with(HashMap::new)
                .entry(key.clone())
                .or_default(),
        )
    };
    let started = slot
        .get_or_init(|| {
            let began = Instant::now();
            let started = attempt(&key);
            tried(&key, &started, began.elapsed());
            eprintln!(
                "yoke: starting the agents of kitchen {} on {}: {started:?}",
                k.name, k.host
            );
            started
        })
        .clone();
    let mut under_way = UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(all) = under_way.as_mut() {
        // Only this attempt: a later press may have begun another.
        if all.get(&key).is_some_and(|now| Arc::ptr_eq(now, &slot)) {
            all.remove(&key);
        }
    }
    started
}

/// Whether Start agents can be offered for project `id`. Starts nothing.
pub fn offered(b: &KitchenBridge, id: &str) -> crate::bridge::Result<bool> {
    can_bring_back(b, &b.store().get_project(id)?.kitchen.host)
}

/// A person's press of Start agents for project `id`: checks that its Mac has room, starts them,
/// and releases the work that waited once they are back. When that fails, the kitchen's status
/// says it still waits.
pub fn press(b: &KitchenBridge, stop: &Arc<Stop>, id: &str) -> Started {
    pressed(b, stop, id, None)
}

/// `press`, which starts nothing unless the project's kitchen is still `kitchen`.
pub(crate) fn press_only(b: &KitchenBridge, stop: &Arc<Stop>, id: &str, kitchen: &str) -> Started {
    pressed(b, stop, id, Some(kitchen))
}

fn pressed(b: &KitchenBridge, stop: &Arc<Stop>, id: &str, only: Option<&str>) -> Started {
    let Ok(project) = b.store().get_project(id) else {
        return start_only(b, stop, id, only);
    };
    let k = &project.kitchen;
    if !stop.is_stopped() && free_kib(b, &k.host).is_some_and(|free| free < MIN_FREE_KIB) {
        let full = Started::Refused {
            code: DISK_FULL.into(),
            text: String::new(),
        };
        tried(&key(b, k), &full, Duration::ZERO);
        return full;
    }
    let started = start_only(b, stop, id, only);
    if matches!(started, Started::Up { .. }) {
        log(b, id, "start_agents", "Started this project's agents again with their conversations; Stop everything stops them");
    } else if let Some(words) = recovered_words(&started) {
        log(b, id, "start_agents", words);
    }
    let Started::Up { attempt } = &started else {
        return started;
    };
    match (attempt.as_ref()).map(|a| release(b, stop, k, &recorded(b, k), a)) {
        Some(None) => Started::Stopped,
        _ => started,
    }
}

/// A person's press of Hand it out for project `id`: releases the work its running agents wait
/// for, whichever start left it, and says whether none waits any more. Starts nothing.
pub fn hand_out(b: &KitchenBridge, stop: &Stop, id: &str) -> crate::bridge::Result<bool> {
    if stop.is_stopped() {
        return Ok(false);
    }
    let project = b.store().get_project(id)?;
    let status = b.status(&project)?;
    if status.sous().is_none_or(|a| {
        !a.ready
            || a.blocked.is_some()
            || a.paused.is_some()
            || matches!(a.state.as_str(), "starting" | "paused" | "exited")
    }) {
        return Ok(false);
    }
    let Some(attempt) = status.awaiting_release else {
        return Ok(true);
    };
    let k = &project.kitchen;
    let released = release(b, stop, k, &recorded(b, k), &attempt) == Some(true);
    if released {
        log(
            b,
            id,
            "hand_out_work",
            "Handed this project's agents the work that was waiting; Stop everything stops them",
        );
    }
    Ok(released)
}

/// Hand out the work of kitchen `id` that waited for `attempt`, and whether that is done; None once
/// everything is stopped. Asking again for the same attempt changes nothing. It takes no kitchen
/// turn, which a Resume can hold for minutes: one still on its way when Stop is pressed reaches
/// agents that are about to be suspended, or a suspended kitchen, which hands nothing out.
fn release(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    id: &str,
    attempt: &str,
) -> Option<bool> {
    release_while(b, stop, k, id, attempt, &|| false)
}

fn release_while(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    id: &str,
    attempt: &str,
    cancelled: &dyn Fn() -> bool,
) -> Option<bool> {
    let args = [START_DELIVERY, attempt, "--kitchen-id", id];
    let mut waits = RELEASE_AGAIN.iter();
    loop {
        if cancelled() || stop.is_stopped() || stop.suspended(k) {
            return None;
        }
        match b.kitchen_call(&k.host, "", &args) {
            Ok(answer) => {
                let v: serde_json::Value = serde_json::from_str(&answer).unwrap_or_default();
                match v["code"].as_str() {
                    Some("released") => return Some(true),
                    // A hold, or another attempt since: asking again wouldn't change it.
                    Some(_) => return Some(false),
                    None => {}
                }
            }
            Err(e) => eprintln!("yoke: couldn't release the work of kitchen {}: {e}", k.name),
        }
        let Some(wait) = waits.next() else {
            return Some(false);
        };
        std::thread::sleep(*wait);
    }
}

/// The free space on `host`'s home disk, in KiB. None when it can't be read, which stops nothing.
pub(crate) fn free_kib(b: &KitchenBridge, host: &str) -> Option<u64> {
    let out = b.run_script(host, "df -Pk \"$HOME\"").ok()?;
    let fields: Vec<&str> = out.stdout.lines().last()?.split_whitespace().collect();
    let used = fields.iter().rposition(|f| {
        f.strip_suffix('%')
            .is_some_and(|n| n.parse::<u64>().is_ok())
    })?;
    fields.get(used.checked_sub(1)?)?.parse().ok()
}

/// How long the person waits for the facts of a failed start. Longer in tests: a busy Mac can take
/// over 5 s to start a stand-in it has just written.
const FACTS_WITHIN: Duration = Duration::from_secs(if cfg!(test) { 15 } else { 5 });

/// The version in the first line `program` printed, where `shape` says that program writes it. The
/// rest of the line, or a line of another shape, could be anyone's words or address.
fn version(printed: crate::bridge::Result<String>, shape: &str) -> Observation {
    let printed = printed.unwrap_or_default();
    let line = printed.lines().next().unwrap_or_default();
    if line.trim().is_empty() {
        return Observation::Unknown;
    }
    let shape = regex::Regex::new(&format!("^{shape}(?: |$)")).unwrap();
    // Without one, this reads "unexpected value".
    Observation::Text(shape.captures(line).map_or(String::new(), |c| c[1].into()))
}

/// What `repair_context` may say of project `id`'s agents: how the last attempt here ended, and what
/// their Mac answers now. Starts nothing. What can't be read, or not in time, stays unknown.
pub fn facts(b: &Arc<KitchenBridge>, id: &str, yoke: &str) -> Facts {
    fn number(n: Option<u64>) -> Observation {
        n.map_or(Observation::Unknown, Observation::Number)
    }
    fn asked(b: &KitchenBridge, p: &Project, command: &str, shape: &str) -> Observation {
        let script = format!("{command} </dev/null 2>/dev/null");
        let out = b.run_script(&p.kitchen.host, &script);
        version(out.map(|out| out.stdout), shape)
    }
    // Each is asked on its own, so one that hangs costs only its own facts. It has its answer
    // before it locks them.
    let reads: [fn(&KitchenBridge, &Project, &Mutex<Facts>); 7] = [
        |b, p, facts| {
            let v = asked(b, p, "sw_vers -productVersion", r"(\d\d?\.\d+(?:\.\d+)?)");
            facts.lock().unwrap().versions.macos = v;
        },
        |b, p, facts| {
            let v = asked(b, p, "claude --version", r"(\d\d?\.\d+\.\d+)");
            facts.lock().unwrap().versions.claude = v;
        },
        |b, p, facts| {
            let v = asked(b, p, "codex --version", r"codex-cli (\d\d?\.\d+\.\d+)");
            facts.lock().unwrap().versions.codex = v;
        },
        |b, p, facts| {
            let said = b.kitchen_call(&p.kitchen.host, "", &["--version"]);
            facts.lock().unwrap().versions.kitchen = version(said, r"kitchen \S+ \((\d+)\)");
        },
        |b, p, facts| {
            let free = number(free_kib(b, &p.kitchen.host).map(|kib| kib * 1024));
            facts.lock().unwrap().free_disk_bytes = free;
        },
        |b, p, facts| {
            if let Ok(ls) = b.kitchen_call(&p.kitchen.host, "", &["ls"]) {
                let ls: serde_json::Value = serde_json::from_str(&ls).unwrap_or_default();
                let id = recorded(b, &p.kitchen);
                let mut kitchens = ls["kitchens"].as_array().into_iter().flatten();
                let kitchen = kitchens.find(|x| x["id"] == *id);
                let mut facts = facts.lock().unwrap();
                facts.formats.reads_max = number(ls["formats"]["state"].as_u64());
                facts.formats.state = number(kitchen.and_then(|x| x["state_format"].as_u64()));
                if kitchen.is_some_and(|x| x["running"] == true) {
                    facts.lifecycle = Observation::Text("running".into());
                }
            }
        },
        |b, p, facts| {
            if let Ok(status) = b.status(p) {
                let mut facts = facts.lock().unwrap();
                facts.agents = Observation::Number(status.agents.len() as u64);
                facts.waiting_tickets = number(status.agents.iter().map(|a| a.queued).sum());
                if let Some(lead) = status.sous() {
                    facts.readiness.ready = Observation::Flag(lead.ready);
                    facts.readiness.blocked = Observation::Flag(lead.blocked.is_some());
                    facts.readiness.paused = Observation::Flag(lead.paused.is_some());
                }
            }
        },
    ];
    let mut facts = Facts::default();
    facts.versions.yoke = Observation::Text(yoke.into());
    let Ok(project) = b.store().get_project(id) else {
        return facts;
    };
    let k = &project.kitchen;
    let last = LAST.lock().unwrap_or_else(|e| e.into_inner()).clone();
    facts.steps = last
        .and_then(|mut all| all.remove(&key(b, k)))
        .into_iter()
        .collect();
    facts.kitchen_id = Observation::Text(recorded(b, k));
    facts.project_folder = Observation::Text(project.folder.clone());
    let all = Arc::new((project, Mutex::new(facts)));
    let (reading, ended) = std::sync::mpsc::channel::<()>();
    for read in reads {
        let (b, all, reading) = (Arc::clone(b), Arc::clone(&all), reading.clone());
        // one-shot: one read for the report; the bridge's own limit ends one that hangs
        std::thread::spawn(move || {
            let _reading = reading;
            read(&b, &all.0, &all.1);
        });
    }
    drop(reading);
    // Nothing is sent: the channel closes once every read has ended.
    let _ = ended.recv_timeout(FACTS_WITHIN);
    let facts = all.1.lock().unwrap().clone();
    facts
}

/// The project's audit log says who did it, and how to undo it.
pub(crate) fn log(b: &KitchenBridge, id: &str, action: &str, words: &str) {
    let dir = b.store().dir();
    let host = crate::audit::Actor::host(dir);
    let fact = crate::audit::Fact::now(action, words.to_string(), host);
    if let Err(e) = crate::audit::record(dir, id, &[fact]) {
        crate::applog::write(&format!("audit log for {id} not written: {e}"));
    }
}

/// Where the last attempt on project `id`'s kitchen stands. Starts nothing.
pub fn progress(b: &KitchenBridge, id: &str) -> Result<Progress, Started> {
    let project = b.store().get_project(id).map_err(|e| Started::Failed {
        problem: e.to_string(),
    })?;
    let target = find(b, &project)?;
    ask(b, &project.kitchen.host, &target.kitchen).map_err(unanswered)
}

fn run(
    b: &KitchenBridge,
    stop: &Stop,
    k: &KitchenRef,
    key: &Key,
    find: impl FnOnce() -> Result<Target, Started>,
    cancelled: &dyn Fn() -> bool,
    operation: &str,
) -> Started {
    if cancelled() {
        return setup_cancelled();
    }
    let unstopped = stop.unstopped_while_borrowed();
    if stop.is_stopped() || stop.suspended(k) {
        return Started::Stopped;
    }
    let lost = lost_since(key);
    let unknown = |started| match started {
        // An earlier attempt may still be going through there.
        Started::Unreachable { problem } if lost.is_some() => Started::Unknown { problem },
        other => other,
    };
    let target = match find() {
        Ok(target) => target,
        Err(why) => return unknown(why),
    };
    let build = match build_for(b, k, &target) {
        Ok(build) => build,
        Err(why) => return unknown(why),
    };
    if let Some(since) = lost {
        match ask(b, &k.host, &target.kitchen) {
            Err(e) => return unknown(unanswered(e)),
            Ok(Progress::Starting) if since.elapsed() < LOST_FOR => {
                return Started::Busy { attempt: None }
            }
            Ok(Progress::Waiting { code }) => {
                set_lost(key, false);
                if !unstopped() {
                    return ended(
                        stop,
                        k,
                        &target.kitchen.id,
                        key,
                        Started::Up { attempt: None },
                    );
                }
                return waiting(code);
            }
            Ok(Progress::Up { attempt }) => {
                return ended(stop, k, &target.kitchen.id, key, Started::Up { attempt });
            }
            Ok(Progress::Starting | Progress::Ended) => set_lost(key, false),
        }
    }
    // A Stop pressed during those reads, one already resumed included, takes this press back.
    if !unstopped() {
        return Started::Stopped;
    }
    if cancelled() {
        return setup_cancelled();
    }
    let go = || unstopped() && !cancelled();
    let asked = match &build {
        Build::Runs => resume_only(b, &k.host, "kitchen", &target.kitchen.id, operation, &go),
        Build::Other(path) => resume_only(b, &k.host, path, &target.kitchen.id, operation, &go),
        Build::Newer { from, to, back } => moved(b, k, &target, (from, to), *back, &go, operation),
    };
    let started = match asked {
        // Kitchen refuses a start that a Stop suspended while it was under way.
        Started::Refused { .. } | Started::Failed { .. } if !unstopped() => Started::Stopped,
        started => started,
    };
    let started = if let Started::Up { attempt } = started {
        let running = KitchenInfo {
            running: true,
            ..target.kitchen.clone()
        };
        let checked = match ask(b, &k.host, &running) {
            Ok(Progress::Up { .. }) => Started::Up {
                attempt: attempt.clone(),
            },
            Ok(Progress::Waiting { code }) => waiting(code),
            Ok(Progress::Starting) => Started::Refused {
                code: "lead_not_ready".into(),
                text: "The Concierge has not confirmed it can take work. Its saved conversation is kept. Try again when it is ready.".into(),
            },
            Ok(Progress::Ended) => Started::Refused {
                code: "start_timed_out".into(),
                text: "The lead stopped before it was ready.".into(),
            },
            Err(e) => Started::Unknown {
                problem: e.to_string(),
            },
        };
        if !unstopped() {
            return ended(stop, k, &target.kitchen.id, key, Started::Up { attempt });
        }
        checked
    } else {
        started
    };
    ended(stop, k, &target.kitchen.id, key, started)
}

/// How a press ends once its attempt has: a Stop pressed during the start found these agents down
/// and left them, so they are suspended now. Holding Stop's turn through the start would have made
/// Stop wait that long.
fn ended(stop: &Stop, k: &KitchenRef, id: &str, key: &Key, started: Started) -> Started {
    let unknown = matches!(started, Started::Unknown { .. });
    set_lost(key, unknown);
    if !unknown && !matches!(started, Started::Up { .. }) {
        return started;
    }
    match stop.suspend_started(k, id) {
        None => started,
        Some(Outcome::Suspended) => Started::Stopped,
        // Stop shows it as not stopped, and its Retry asks again.
        Some(_) => Started::Failed {
            problem: "Everything was stopped while these agents started, and their Mac hasn't confirmed that they stopped.".into(),
        },
    }
}

fn lost_since(key: &Key) -> Option<Instant> {
    let lost = LOST.lock().unwrap_or_else(|e| e.into_inner());
    lost.as_ref()?.get(key).copied()
}

fn set_lost(key: &Key, is: bool) {
    let mut lost = LOST.lock().unwrap_or_else(|e| e.into_inner());
    let lost = lost.get_or_insert_with(HashMap::new);
    if is {
        lost.insert(key.clone(), Instant::now());
    } else {
        lost.remove(key);
    }
}

/// A read that failed, which started nothing.
fn unanswered(e: BridgeError) -> Started {
    let problem = e.to_string();
    match e {
        BridgeError::Unreachable(_) | BridgeError::Timeout(_) => Started::Unreachable { problem },
        _ => Started::Failed { problem },
    }
}

/// Which build of Kitchen a start uses.
enum Build {
    /// The one Yoke runs on that Mac, or, while the kitchen runs, the one that serves it.
    Runs,
    /// The one at this path, which serves the kitchen.
    Other(String),
    /// The one at `to`, newer than `from`, which serves it, and which can take it `back`.
    Newer {
        from: String,
        to: String,
        back: bool,
    },
}

/// The build to start `target` with. An answer when none can.
fn build_for(b: &KitchenBridge, k: &KitchenRef, target: &Target) -> Result<Build, Started> {
    let id = &target.kitchen.id;
    let served = kitchen_builds::served(b, &k.host, id, &target.saved).map_err(unanswered)?;
    let too_new = |reads: Option<u64>| {
        match (target.saved.format, reads) {
        (Some(saved), Some(reads)) if saved > reads => Err(Started::Refused {
            code: VERSION_UNSUPPORTED.into(),
            text: format!("A newer kitchen saved these agents, in format {saved}, and this one reads up to {reads}."),
        }),
        _ => Ok(()),
    }
    };
    let Some(Served { by, newer }) = served else {
        too_new(target.reads)?;
        return if target.can_resume {
            Ok(Build::Runs)
        } else {
            Err(Started::Unsupported)
        };
    };
    // One that can't even list has nothing to offer here.
    let (can_resume, reads) = match list_by(b, &k.host, &by) {
        Ok(listed) => (listed.can_resume(), listed.reads),
        Err(e @ (BridgeError::Unreachable(_) | BridgeError::Timeout(_))) => {
            return Err(unanswered(e))
        }
        Err(_) => (false, None),
    };
    too_new(target.reads.max(reads))?;
    // Both formats are known, or it stays: "don't know" isn't "can read it".
    let readable = target.saved.format.is_some() && target.reads.is_some();
    match newer {
        Some(to) if !target.kitchen.running && target.can_resume && readable => Ok(Build::Newer {
            from: by,
            to,
            back: can_resume,
        }),
        _ if !can_resume => Err(Started::Unsupported),
        _ if target.kitchen.running => Ok(Build::Runs),
        _ => Ok(Build::Other(by)),
    }
}

/// Start `target` with the newer build `to`. When that won't have it, and nothing of its attempt is
/// left, `from` starts it as before if it can.
fn moved(
    b: &KitchenBridge,
    k: &KitchenRef,
    target: &Target,
    builds: (&str, &str),
    back: bool,
    go: &dyn Fn() -> bool,
    operation: &str,
) -> Started {
    let (from, to) = builds;
    let id = &target.kitchen.id;
    let with_from = || {
        if back {
            resume_only(b, &k.host, from, id, operation, go)
        } else {
            Started::Unsupported
        }
    };
    if let Err(e) = kitchen_builds::keep(b.store().dir(), &k.host, id, from, &target.saved) {
        eprintln!("yoke: couldn't note which build serves kitchen {id}, so it keeps it: {e}");
        return with_from();
    }
    let started = resume_only(b, &k.host, to, id, operation, go);
    let refused = match &started {
        Started::Failed { .. } => true,
        Started::Refused { code, .. } => builds_own(code),
        _ => false,
    };
    if !refused {
        return started;
    }
    eprintln!("yoke: kitchen {id} stays on {from}: {to} wouldn't start it");
    if back && untouched(b, &k.host, target) && go() {
        with_from()
    } else {
        started
    }
}

/// Whether refusal `code` can be the asked build's own, so that the one before it may still start
/// the kitchen. The rest say what holds for every build: that something of the kitchen still runs,
/// that it is to stay down, or that the person has to settle which account it is on.
fn builds_own(code: &str) -> bool {
    matches!(
        code,
        VERSION_UNSUPPORTED
            | "conversation_missing"
            | "conversation_unreadable"
            | "runtime_missing"
            | "folder_missing"
            | "start_timed_out"
    )
}

/// Whether nothing runs `target` and exactly what was saved of it still is.
fn untouched(b: &KitchenBridge, host: &str, target: &Target) -> bool {
    let until = Instant::now() + REFUSED_GONE;
    loop {
        let Ok(mut listed) = list(b, host) else {
            return false;
        };
        let id = &target.kitchen.id;
        let Some(now) = listed.kitchens.iter().find(|k| k.id == *id) else {
            return false;
        };
        if !now.running {
            return listed.saved.remove(id).unwrap_or_default() == target.saved;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

struct Target {
    kitchen: KitchenInfo,
    /// What is saved of it, and the newest format the Kitchen Yoke runs there reads.
    saved: Saved,
    reads: Option<u64>,
    /// That Mac's Kitchen has `resume-only`.
    can_resume: bool,
}

/// `kitchen ls`: the kitchens there, and what that build can do.
#[derive(Deserialize)]
struct Ls {
    kitchens: Vec<KitchenInfo>,
    #[serde(default)]
    operations: Vec<String>,
    /// What is saved of each, by id, and the newest format that build reads.
    #[serde(skip)]
    saved: HashMap<String, Saved>,
    #[serde(skip)]
    reads: Option<u64>,
}

impl Ls {
    fn can_resume(&self) -> bool {
        [RESUME_ONLY, START_DELIVERY]
            .iter()
            .all(|needed| self.operations.iter().any(|o| o == needed))
    }

    fn target(mut self, kitchen: KitchenInfo) -> Target {
        Target {
            can_resume: self.can_resume(),
            saved: self.saved.remove(&kitchen.id).unwrap_or_default(),
            reads: self.reads,
            kitchen,
        }
    }
}

fn list(b: &KitchenBridge, host: &str) -> crate::bridge::Result<Ls> {
    list_by(b, host, "kitchen")
}

/// `kitchen ls` by the build at `program`.
fn list_by(b: &KitchenBridge, host: &str, program: &str) -> crate::bridge::Result<Ls> {
    let printed = b.kitchen_call_by(host, program, "", &["ls"], CALL_TIMEOUT)?;
    let failed = |e| BridgeError::Failed(format!("kitchen ls: {e}"));
    let mut ls: Ls = serde_json::from_str(&printed).map_err(failed)?;
    let all: serde_json::Value = serde_json::from_str(&printed).map_err(failed)?;
    ls.reads = all["formats"]["state"].as_u64();
    for k in all["kitchens"].as_array().into_iter().flatten() {
        let saved = Saved {
            format: k["state_format"].as_u64(),
            supervisor: text(&k["supervisor"]["id"]),
            build: text(&k["supervisor"]["build"]),
        };
        ls.saved.insert(text(&k["id"]).unwrap_or_default(), saved);
    }
    Ok(ls)
}

/// The kitchen Yoke recorded for `project`, as its Mac lists it now.
fn find(b: &KitchenBridge, project: &Project) -> Result<Target, Started> {
    let k = &project.kitchen;
    if k.name.is_empty() || project.folder.is_empty() {
        return Err(Started::Mismatch {
            problem: "Yoke has no agents recorded for this project.".into(),
        });
    }
    let mut listed = list(b, &k.host).map_err(unanswered)?;
    let id = crate::kitchen_revive::last_id(b.store().dir(), k);
    let kitchen = choose(std::mem::take(&mut listed.kitchens), project, id.as_deref())
        .map_err(|problem| Started::Mismatch { problem })?;
    Ok(listed.target(kitchen))
}

/// `find`, which refuses any kitchen but `only` when one is named.
fn find_only(b: &KitchenBridge, project: &Project, only: Option<&str>) -> Result<Target, Started> {
    let target = find(b, project)?;
    if only.is_some_and(|only| only != target.kitchen.id) {
        return Err(Started::Mismatch {
            problem: "This project's agents aren't the ones this was asked for.".into(),
        });
    }
    Ok(target)
}

/// The id of the kitchen Yoke recorded for `project`, once its Mac lists it with the same folder.
/// Starts nothing.
pub(crate) fn bound(b: &KitchenBridge, project: &Project) -> Result<String, Started> {
    Ok(find(b, project)?.kitchen.id)
}

/// The id Yoke has for `k`, else the name its project has for it.
fn recorded(b: &KitchenBridge, k: &KitchenRef) -> String {
    crate::kitchen_revive::last_id(b.store().dir(), k).unwrap_or_else(|| k.name.clone())
}

/// Kitchen `id` as `k`'s Mac lists it now, or the one of that name when `id` is only a name. A name
/// that two share is neither.
fn named(b: &KitchenBridge, k: &KitchenRef, id: &str) -> Result<Target, Started> {
    let mut listed = list(b, &k.host).map_err(unanswered)?;
    let mut these = std::mem::take(&mut listed.kitchens)
        .into_iter()
        .filter(|i| i.id == id || (id == k.name && i.name == id));
    let (Some(kitchen), None) = (these.next(), these.next()) else {
        return Err(Started::Mismatch {
            problem: "Yoke couldn't tell which agents on that Mac are this project's.".into(),
        });
    };
    Ok(listed.target(kitchen))
}

/// The one listed kitchen with the project's recorded id and its folder. With no id saved, only a
/// project that names its kitchen by the id has one: another kitchen can take a name and a folder.
/// Anything else is an answer in words.
fn choose(
    listed: Vec<KitchenInfo>,
    project: &Project,
    id: Option<&str>,
) -> Result<KitchenInfo, String> {
    let name = &project.kitchen.name;
    if id.is_none() && !listed.iter().any(|k| k.id == *name) {
        return Err("Yoke hasn't saved which agents are this project's, so it can't tell whether the ones on that Mac are.".into());
    }
    let id = id.unwrap_or(name);
    let named: Vec<_> = listed.into_iter().filter(|k| k.id == id).collect();
    if named.is_empty() {
        return Err("The agents Yoke recorded for this project aren't on that Mac.".into());
    }
    let mut here = named.into_iter().filter(|k| {
        k.cwd
            .as_deref()
            .is_some_and(|cwd| same_folder(project, cwd))
    });
    match (here.next(), here.next()) {
        (Some(kitchen), None) => Ok(kitchen),
        (None, _) => {
            Err("The agents Yoke recorded for this project work in another folder.".into())
        }
        (Some(_), Some(_)) => {
            Err("That Mac has more than one set of agents for this project.".into())
        }
    }
}

fn same_folder(project: &Project, cwd: &str) -> bool {
    if project.is_local() {
        let real = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
        real(cwd) == real(&project.folder)
    } else {
        Path::new(cwd) == Path::new(&project.folder)
    }
}

/// How `kitchen`, as just listed, stands. Asks its supervisor only when one runs.
fn ask(b: &KitchenBridge, host: &str, kitchen: &KitchenInfo) -> crate::bridge::Result<Progress> {
    if !kitchen.running {
        return Ok(Progress::Ended);
    }
    let args = ["status", "--kitchen-id", &kitchen.id, "--full"];
    match b.kitchen_call_within(host, "", &args, CALL_TIMEOUT) {
        Ok(status) => Ok(standing(&status)),
        // It ended since it was listed.
        Err(e) if crate::kitchen_revive::not_open(&e).is_some() => Ok(Progress::Ended),
        Err(e) => Err(e),
    }
}

/// Whether the lead in a `kitchen status --full` is up. While an attempt runs, Kitchen shows the
/// saved lead, whose process is gone.
fn standing(status: &str) -> Progress {
    let status: serde_json::Value = serde_json::from_str(status).unwrap_or_default();
    let lead = status["agents"].as_array().and_then(|agents| {
        agents.iter().find(|a| {
            let agent = if a["agent"].is_object() {
                &a["agent"]
            } else {
                a
            };
            (agent["name"] == "sous" || agent["role"] == "sous")
                && agent["ready"] == true
                && a["alive"] == true
        })
    });
    let Some(lead) = lead else {
        return Progress::Starting;
    };
    let agent = if lead["agent"].is_object() {
        &lead["agent"]
    } else {
        lead
    };
    if !agent["paused"].is_null() || !lead["paused"].is_null() {
        return Progress::Waiting {
            code: "lead_paused".into(),
        };
    }
    if !agent["blocked"].is_null() || !lead["blocked"].is_null() {
        return Progress::Waiting {
            code: "lead_blocked".into(),
        };
    }
    Progress::Up {
        attempt: text(&status["delivery"]["awaiting_release"]),
    }
}

fn waiting(code: String) -> Started {
    let text = if code == "lead_paused" {
        "The Concierge is back but paused. Resolve its pause in Agents, then try again to hand out waiting work."
    } else {
        "The Concierge is back and waiting for attention. Answer its prompt in Agents, then try again to hand out waiting work."
    };
    Started::Refused {
        code,
        text: text.into(),
    }
}

fn text(v: &serde_json::Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn resume_only(
    b: &KitchenBridge,
    host: &str,
    program: &str,
    id: &str,
    operation: &str,
    go: &dyn Fn() -> bool,
) -> Started {
    let serving;
    let program = if operation == RECOVER_CHANGE && program == "kitchen" {
        serving = match b.kitchen_program(&KitchenRef {
            host: host.into(),
            name: id.into(),
        }) {
            Ok(program) => program,
            Err(e) => return unanswered(e),
        };
        serving.as_str()
    } else {
        program
    };
    if operation == RECOVER_CHANGE {
        match list_by(b, host, program) {
            Ok(listed)
                if listed.can_resume() && listed.operations.iter().any(|o| o == RECOVER_CHANGE) => {
            }
            Ok(_) => return Started::Unsupported,
            Err(e) => return unanswered(e),
        }
    }
    if !go() {
        return setup_cancelled();
    }
    let args = [operation, "--kitchen-id", id];
    match b.kitchen_call_by(host, program, "", &args, START_TIMEOUT) {
        Ok(answer) => {
            let started = read_answer(&answer);
            if operation == RESUME_ONLY
                && matches!(&started, Started::Refused { code, .. } if code == "binding_unknown")
                && go()
            {
                // Recovery uses the same build that refused this start, never another build's
                // capability advertisement or a legacy open that could replace the conversation.
                let recovered = resume_only(b, host, program, id, RECOVER_CHANGE, go);
                if !matches!(&recovered, Started::Unsupported) {
                    return recovered;
                }
            }
            if operation == RECOVER_CHANGE
                && matches!(&started, Started::Refused { code, .. } if code == "version_unsupported")
            {
                Started::Unsupported
            } else {
                started
            }
        }
        Err(e) => unconfirmed(&e),
    }
}

/// A failed `open` in Kitchen's own words, or Yoke's: the project's `on-open.sh` prints there too, and
/// that can hold anything. Words that name a `kitchen` command are left out: nobody runs it here.
fn open_failed(e: &BridgeError) -> Started {
    let BridgeError::Failed(said) = e else {
        return unconfirmed(e);
    };
    if said.contains(crate::bridge::MAY_STILL_FINISH) {
        return Started::Unknown {
            problem: "Starting its agents again took too long and may still finish.".into(),
        };
    }
    let own = said.lines().rev().find_map(|line| {
        let why = line.split_once("ERR_KITCHEN ").map(|(_, why)| why);
        why.or_else(|| line.find(NO_DESKTOP).map(|at| &line[at..]))
    });
    let shown = own.filter(|why| !why.contains("kitchen "));
    Started::Failed {
        problem: shown
            .unwrap_or("Its agents couldn't be started again.")
            .into(),
    }
}

/// How `remote_resume_script` says that Mac's account has no desktop session.
const NO_DESKTOP: &str = "Starting agents requires a logged-in desktop session";

/// A start that Kitchen didn't confirm: `Unknown` when it may have gone through.
fn unconfirmed(e: &BridgeError) -> Started {
    let problem = e.to_string();
    let may_have = match e {
        BridgeError::Unreachable(_) | BridgeError::Timeout(_) => true,
        BridgeError::Failed(m) => m.contains(crate::bridge::MAY_STILL_FINISH),
        _ => false,
    };
    if may_have {
        Started::Unknown { problem }
    } else {
        Started::Failed { problem }
    }
}

/// `kitchen resume-only`'s answer, by its code; only `supervisor_is_older` goes by its wording.
fn read_answer(answer: &str) -> Started {
    let v: serde_json::Value = serde_json::from_str(answer).unwrap_or_default();
    let attempt = text(&v["attempt"]);
    match v["code"].as_str() {
        Some("resumed" | "already_running") => Started::Up { attempt },
        Some("starting" | "busy") => Started::Busy { attempt },
        Some(code) => {
            let text = text(&v["text"]).unwrap_or_default();
            let older = crate::kitchen_revive::supervisor_is_older(&text);
            let code = if older { SUPERVISOR_OLDER } else { code }.into();
            Started::Refused { code, text }
        }
        // It ran, and didn't say how it ended.
        None => Started::Unknown {
            problem: "Kitchen's answer couldn't be read.".into(),
        },
    }
}

#[cfg(test)]
mod builds_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    /// A fake Kitchen with one stopped kitchen, `chef` (id i1). As the real one does, it lets one
    /// `resume-only` at a time start a lead, and tells the others which attempt is under way. Files
    /// in its folder steer it: `block` keeps a start from ending, `fails` makes it roll back,
    /// `old-kitchen` takes `resume-only` away, `namesake` lists another running `chef` (id i2, in
    /// /work/other) first, and `up` is a lead that is up. `says` holds a code to refuse with, and
    /// `no-release` makes `start-delivery` fail.
    const KITCHEN: &str = r#"  --version) echo "kitchen 0.1.0 (39)"; exit 0 ;;
  ls)
    root=$(dirname "$0"); running=false
    if [ -e "$root/slow-ls" ] && [ ! -e "$root/listing" ]; then : > "$root/listing"; while [ -e "$root/slow-ls" ]; do sleep 0.05; done; fi
    { [ -e "$root/up" ] || [ -d "$root/lock" ]; } && running=true
    ops=',"operations":["open","resume-only","start-delivery","recover-change"]'; [ -e "$root/no-recover-change" ] && ops=',"operations":["open","resume-only","start-delivery"]'; [ -e "$root/old-kitchen" ] && ops=$(cat "$root/old-kitchen")
    other=; [ -e "$root/namesake" ] && other='{"id":"i2","name":"chef","cwd":"/work/other","running":true},'
    echo "{\"kitchens\":[$other{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$running,\"state_format\":16}],\"formats\":{\"state\":17}$ops}"; exit 0 ;;
  status)
    root=$(dirname "$0"); alive=false; waits=null; ready=true; if [ -e "$root/unready" ]; then ready=false; : > "$root/unready-seen"; fi
    blocked=null; [ -e "$root/lead-blocked" ] && blocked='{"reason":"needs attention"}'
    paused=null; [ -e "$root/lead-paused" ] && paused='"usage limit"'
    state=exited; [ -e "$root/up" ] && state=idle
    if [ -e "$root/up" ]; then alive=true; [ -e "$root/releases" ] || waits='"a1"'
    elif [ ! -d "$root/lock" ]; then echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; fi
    if [ -r "$root/plain-status" ]; then cat "$root/plain-status"; exit 0; fi
    echo "{\"kitchen_id\":\"i1\",\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"$state\",\"ready\":$ready,\"blocked\":$blocked,\"paused\":$paused,\"agent\":{\"name\":\"sous\",\"ready\":$ready,\"blocked\":$blocked,\"paused\":$paused},\"alive\":$alive}],\"delivery\":{\"awaiting_release\":$waits}}"; exit 0 ;;
  resume-only|recover-change)
    root=$(dirname "$0")
    case " $* " in *" --check "*) if [ -e "$root/old-supervisor" ]; then echo "UNSUPPORTED: this kitchen doesn't know the request op \"check-change-recovery\"." >&2; exit 1; else echo '{"code":"supported"}'; fi; exit 0 ;; esac
    if [ -e "$root/unfinished-change" ] && [ "$1" = resume-only ]; then echo '{"code":"binding_unknown","text":"An unfinished model or account change."}'; exit 0; fi
    if [ -e "$root/old-supervisor" ] && [ "$1" = recover-change ]; then echo '{"code":"version_unsupported"}'; exit 0; fi
    if [ -e "$root/elsewhere" ]; then rm "$root/elsewhere"; : > "$root/up"; echo '{"code":"busy","text":"t"}'; exit 0; fi
    if [ -e "$root/says" ]; then code=$(cat "$root/says"); : > "$root/refused"; text="Kitchen's words."; [ -e "$root/words" ] && text=$(cat "$root/words"); echo "{\"code\":\"$code\",\"text\":\"$text\"}"; exit 0; fi
    if ! mkdir "$root/lock" 2>/dev/null; then echo '{"code":"starting","text":"t","attempt":"a1"}'; exit 0; fi
    if [ -e "$root/up" ]; then rmdir "$root/lock"; echo '{"code":"already_running","text":"t","attempt":"a1"}'; exit 0; fi
    echo lead >> "$root/leads"
    while [ -e "$root/block" ]; do sleep 0.05; done
    if [ -e "$root/paused" ]; then rm "$root/paused"; rmdir "$root/lock"; echo '{"code":"suspended","text":"Suspended."}'; exit 0; fi
    if [ -e "$root/fails" ]; then rmdir "$root/lock"; echo '{"code":"start_timed_out","text":"No check-in."}'; exit 0; fi
    : > "$root/up"; rm -f "$root/unfinished-change"; rmdir "$root/lock"
    echo '{"code":"resumed","text":"t","attempt":"a1"}'; exit 0 ;;
  open) root=$(dirname "$0"); rm -f "$root/says"
    while [ -e "$root/open-block" ]; do : > "$root/opening"; sleep 0.05; done
    [ -e "$root/open-slow" ] && { echo "zqxv; it may still finish" >&2; exit 1; }
    [ -e "$root/open-fails" ] && { echo "zqxv from on-open.sh" >&2; echo "ERR_KITCHEN Claude is not logged in" >&2; echo "zqxv again" >&2; exit 1; }
    if [ -e "$root/open-lags" ]; then (while [ -e "$root/open-lags" ]; do sleep 0.05; done; : > "$root/up") >/dev/null 2>&1 & : > "$root/answered"; exit 0; fi
    : > "$root/up"; [ -e "$root/open-late" ] && exit 1; exit 0 ;;
  start-delivery)
    root=$(dirname "$0"); [ -e "$root/no-release" ] && exit 1
    while [ -e "$root/slow-release" ]; do : > "$root/releasing"; sleep 0.05; done
    echo "$*" >> "$root/releases"; echo '{"released":true,"code":"released"}'; exit 0 ;;
  suspend)
    root=$(dirname "$0"); echo "$*" >> "$root/suspends"
    case "$*" in *i1*) rm -f "$root/up" ;; esac; exit 0 ;;"#;
    // `slow-release` keeps `start-delivery` from ending; `releasing` says it has begun.
    // `elsewhere` is a start of someone else's, which has them up right after one caller is told so.
    // `words` holds the text that goes with `says`. `paused` makes one start end as one that a suspend ended.
    // `slow-ls` keeps the first listing from ending; `listing` says it has begun.
    // `open-block` does that to `open`, which `opening` says has begun; `open-slow` says it may still finish, `open-fails` makes it start
    // nothing, `open-late` fail after it started them, and `open-lags` keep them from being up after it `answered`.

    /// ssh that loses the connection once a start sent while `cut` exists is under way there (the
    /// start goes on; `cut-late` delays the loss), and reaches nothing while `offline` exists.
    const SSH: &str = r#"#!/bin/sh
root=$(dirname "$0")
if [ -e "$root/offline" ]; then : > "$root/offline-seen"; echo "ssh: connect to host box: timed out" >&2; exit 255; fi
[ -e "$root/cut" ] || exec "$root/ssh-real" "$@"
script=$(mktemp "$root/script.XXXXXX"); cat > "$script"
grep -q resume-only "$script" || exec "$root/ssh-real" "$@" < "$script"
rm "$root/cut"
"$root/ssh-real" "$@" < "$script" >/dev/null 2>&1 &
while [ ! -e "$root/leads" ] || [ -e "$root/cut-late" ]; do sleep 0.05; done
echo "Connection to box closed by remote host." >&2; exit 255
"#;

    struct Fake {
        dir: tempfile::TempDir,
        b: Arc<KitchenBridge>,
        /// A second copy of Yoke.
        other: KitchenBridge,
        /// Finds and suspends kitchens through `b`, as the app's does.
        stop: Arc<Stop>,
        id: String,
    }

    impl Fake {
        /// A project Yoke has seen running as kitchen i1.
        fn on(host: &str) -> Fake {
            let f = Fake::never_seen(host);
            let k = f.b.store().get_project(&f.id).unwrap().kitchen;
            crate::kitchen_revive::seen_running(&f.b, &k, "i1");
            f
        }
        fn never_seen(host: &str) -> Fake {
            let rig = Rig::new();
            rig.kitchen_cases(KITCHEN);
            let d = rig.dir.path();
            fs::rename(d.join("ssh"), d.join("ssh-real")).unwrap();
            // Not a Mac, so a start needs no desktop session here (bridge.rs tests that part).
            for (name, body) in [("ssh", SSH), ("uname", "#!/bin/sh\necho Linux\n")] {
                fs::write(d.join(name), body).unwrap();
                fs::set_permissions(d.join(name), fs::Permissions::from_mode(0o755)).unwrap();
            }
            let id = rig.project(host, "chef", "/work/chef").id;
            let stop = Arc::new(Stop::load(&d.join("stop")));
            let other = rig.another_yoke();
            let Rig { dir, bridge } = rig;
            let b = Arc::new(bridge);
            stop.set_kitchens(Arc::clone(&b) as Arc<dyn crate::stop::Kitchens>);
            Fake {
                dir,
                b,
                other,
                stop,
                id,
            }
        }
        fn set(&self, file: &str) {
            fs::write(self.dir.path().join(file), "").unwrap();
        }
        fn unset(&self, file: &str) {
            fs::remove_file(self.dir.path().join(file)).unwrap();
        }
        fn has(&self, file: &str) -> bool {
            self.dir.path().join(file).exists()
        }
        fn press(&self) -> Started {
            start(&self.b, &self.stop, &self.id)
        }
        fn asked(&self, command: &str) -> usize {
            fs::read_to_string(self.dir.path().join("kitchen.log"))
                .unwrap_or_default()
                .split('\x1e')
                .filter(|call| call.split('\0').next() == Some(command))
                .count()
        }
        /// Every kitchen command so far, with its arguments.
        fn calls(&self) -> Vec<String> {
            fs::read_to_string(self.dir.path().join("kitchen.log"))
                .unwrap_or_default()
                .split('\x1e')
                .filter(|call| !call.is_empty())
                .map(|call| {
                    call.split('\0')
                        .filter(|a| !a.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .collect()
        }
        /// Lead processes started so far.
        fn leads(&self) -> usize {
            fs::read_to_string(self.dir.path().join("leads"))
                .unwrap_or_default()
                .lines()
                .count()
        }
    }

    fn until(what: &str, f: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !f() {
            assert!(Instant::now() < end, "timed out waiting until {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn up() -> Started {
        Started::Up {
            attempt: Some("a1".into()),
        }
    }

    #[test]
    fn start_recovers_an_interrupted_change_only_when_the_engine_supports_it() {
        for limitation in [None, Some("no-recover-change"), Some("old-supervisor")] {
            let f = Fake::on("local");
            f.set("unfinished-change");
            if let Some(limitation) = limitation {
                f.set(limitation);
            }
            let started = press(&f.b, &f.stop, &f.id);
            if limitation.is_none() {
                assert_eq!(started, up());
                assert_eq!(f.leads(), 1);
                assert_eq!(f.asked("start-delivery"), 1);
                assert!(!f.has("unfinished-change"));
            } else {
                assert!(
                    matches!(started, Started::Refused { code, .. } if code == "binding_unknown")
                );
                assert_eq!(f.leads(), 0);
                assert_eq!(f.asked("start-delivery"), 0);
            }
            assert_eq!(f.asked("open"), 0);
        }
    }

    #[test]
    fn change_recovery_uses_the_shared_wire_contract_and_capability_gate() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/recover-change.json")).unwrap();
        assert_eq!(fixture["operation"], RECOVER_CHANGE);
        assert_eq!(read_answer(&fixture["success"].to_string()), up());
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        f.set("no-recover-change");
        assert!(!can_recover_change(&f.b, &k).unwrap());
        assert_eq!(
            recover_change_within(&f.b, &f.stop, &k, Some("i1"), Duration::from_secs(2)),
            Started::Unsupported
        );
        assert_eq!(f.asked("recover-change") + f.asked("resume-only"), 0);
        f.unset("no-recover-change");
        f.set("old-supervisor");
        assert!(!can_recover_change(&f.b, &k).unwrap());
        assert_eq!(
            recover_change_within(&f.b, &f.stop, &k, Some("i1"), Duration::from_secs(2)),
            Started::Unsupported
        );
        assert_eq!(f.leads(), 0, "capability probes must never start a lead");
        f.unset("old-supervisor");
        assert!(can_recover_change(&f.b, &k).unwrap());
        assert_eq!(
            recover_change_within(&f.b, &f.stop, &k, Some("i1"), Duration::from_secs(2)),
            up()
        );
        assert_eq!(f.asked("recover-change"), 4);
        assert_eq!(f.asked("resume-only"), 0);
        assert_eq!(f.asked("start-delivery"), 1);
    }

    #[test]
    fn ten_presses_at_once_start_one_lead_and_all_get_its_answer() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            f.set("block");
            let answers: Vec<Started> = std::thread::scope(|s| {
                let presses: Vec<_> = (0..10).map(|_| s.spawn(|| f.press())).collect();
                until("a lead starts", || f.leads() > 0);
                let key = key(
                    &f.b,
                    &KitchenRef {
                        host: host.into(),
                        name: "chef".into(),
                    },
                );
                until("all ten have joined", || {
                    let under_way = UNDER_WAY.lock().unwrap();
                    // The map's own, and one for each press.
                    under_way.as_ref().unwrap().get(&key).map(Arc::strong_count) == Some(11)
                });
                // A second copy of Yoke isn't part of that, and is told which attempt to follow.
                let project = f
                    .other
                    .store()
                    .add_project(
                        "P",
                        "/work/chef",
                        KitchenRef {
                            host: host.into(),
                            name: "chef".into(),
                        },
                    )
                    .unwrap();
                crate::kitchen_revive::seen_running(&f.other, &project.kitchen, "i1");
                assert_eq!(
                    start(&f.other, &f.stop, &project.id),
                    Started::Busy {
                        attempt: Some("a1".into())
                    }
                );
                assert_eq!(progress(&f.other, &project.id), Ok(Progress::Starting));
                f.unset("block");
                presses.into_iter().map(|p| p.join().unwrap()).collect()
            });
            assert_eq!(answers, vec![up(); 10], "{host}");
            assert_eq!(f.leads(), 1, "{host}");
            assert_eq!(f.asked("resume-only"), 2, "{host}: one for each Yoke");
            assert_eq!(f.press(), up());
            assert_eq!(f.leads(), 1, "{host}: they already run");
            assert_eq!(f.asked("open"), 0);
        }
    }

    /// Every file under `dir`, with its bytes.
    fn files(dir: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
        let mut out = std::collections::BTreeMap::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                out.extend(files(&path));
            } else {
                out.insert(path.clone(), fs::read(&path).unwrap());
            }
        }
        out
    }

    fn free(f: &Fake, kib: u64) {
        let df = format!("#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted on'\necho '/dev/disk3s5 1 1 {kib} 84% /My Disk'\n");
        fs::write(f.dir.path().join("df"), df).unwrap();
        fs::set_permissions(f.dir.path().join("df"), fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// The codes a start can be refused with, which the window's own test has words for.
    fn refusals() -> Vec<String> {
        let json = include_str!("../../test-fixtures/start-agents-refusals.json");
        let all: Vec<String> = serde_json::from_str(json).unwrap();
        assert!(all.len() > 10);
        // lead_* are client outcomes after checking a started lead, not engine refusals.
        all.into_iter()
            .filter(|code| !code.starts_with("lead_"))
            .collect()
    }

    #[test]
    fn a_refused_press_leaves_everything_saved_byte_for_byte() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            free(&f, 41_943_040);
            // What Kitchen saved, which only its own commands may touch.
            let saved = f.dir.path().join("saved");
            fs::create_dir(&saved).unwrap();
            fs::write(
                saved.join("state.json"),
                r#"{"agents":{"sous":{"session":"s1"}}}"#,
            )
            .unwrap();
            let (store, before) = (f.b.store().dir().to_path_buf(), files(&saved));
            let yoke = files(&store);
            for code in refusals() {
                let calls = f.calls().len();
                let wanted: Vec<String> = if code == DISK_FULL {
                    free(&f, 1_048_575);
                    vec![]
                } else {
                    fs::write(f.dir.path().join("says"), &code).unwrap();
                    let mut calls = vec!["ls".into(), "resume-only --kitchen-id i1".into()];
                    if code == "binding_unknown" {
                        calls.push("ls".into());
                        calls.push("recover-change --kitchen-id i1".into());
                    }
                    calls
                };
                let Started::Refused { code: said, .. } = press(&f.b, &f.stop, &f.id) else {
                    panic!("{code} on {host}");
                };
                assert_eq!(said, code);
                assert_eq!(files(&saved), before, "{code} on {host}");
                let now: Vec<_> = files(&store)
                    .into_iter()
                    .filter(|(p, bytes)| yoke.get(p) != Some(bytes))
                    .map(|(p, _)| p)
                    .collect();
                assert!(ours(&f, &now), "{code} on {host}: {now:?}");
                // An unfinished binding permits only the advertised recovery, which also refused.
                assert_eq!(f.calls()[calls..], wanted[..], "{code} on {host}");
                free(&f, 41_943_040);
            }
            assert_eq!(f.leads(), 0, "{host}");
        }
    }

    #[test]
    fn a_failed_starts_facts_say_how_it_ended_and_carry_nothing_private() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            free(&f, 41_943_040);
            let key = ["sk", "-ant-", "zqxvkey0123456789"].concat();
            let private = format!("Zqana Zqlee zqana@example.invalid {key} zqwords");
            for (tool, version) in [
                ("sw_vers", "27.3.0"),
                ("claude", "2.1.358"),
                ("codex", "codex-cli 0.77.0"),
            ] {
                let body = format!("echo '{version} ({private})'\necho 1.2.3");
                stand_in(&f, tool, &body);
            }
            fs::write(f.dir.path().join("words"), &private).unwrap();
            let told = |code: &str| {
                fs::write(f.dir.path().join("says"), code).unwrap();
                press(&f.b, &f.stop, &f.id);
                let calls = f.calls().len();
                let facts = facts(&f.b, &f.id, "0.1.56");
                // Reading them starts nothing.
                let mut asked = f.calls()[calls..].to_vec();
                asked.sort();
                assert_eq!(asked.join("|"), "--version|ls|status --kitchen chef");
                let report = crate::repair_context::report(&facts);
                let problem = crate::repair_context::problem(&facts);
                assert!(problem.contains("- Project folder: /work/chef\n"));
                for hidden in ["zq", "Zq", "example", "sk-", "chef", "/work", "i1", "box"] {
                    assert!(!report.contains(hidden), "{hidden} on {host}: {report}");
                }
                report
            };
            let report = told("not_signed_in");
            let expected = "- Yoke: 0.1.56|- Kitchen: 39|- Claude: 2.1.358|- Codex: 0.77.0|- macOS: 27.3.0|- State: 16|- Reads maximum: 17|- start: not_signed_in; duration_ms: |- Free disk bytes: 42949672960|- Agents: unknown";
            for line in expected.split('|') {
                assert!(report.contains(line), "{line} on {host}: {report}");
            }
            // A code Yoke doesn't know could be anything.
            assert!(told("zqcode").contains("- start: unexpected value; duration_ms: "));
            free(&f, 1);
            let full = told("not_signed_in");
            assert!(full.contains("- disk: disk_full; duration_ms: 0\n"));
            assert!(!full.contains("- start: "), "only the last attempt");
        }
    }

    /// Puts a stand-in for `tool` first on both Macs' paths.
    fn stand_in(f: &Fake, tool: &str, body: &str) {
        let path = f.dir.path().join(tool);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn a_version_is_shown_only_where_its_program_writes_it() {
        let f = Fake::on("local");
        let tools = ["sw_vers", "claude", "codex", "kitchen"];
        for tool in tools {
            stand_in(&f, tool, "cat \"$0.says\"");
        }
        let (odd, none) = (["unexpected value"; 4], ["unknown"; 4]);
        #[rustfmt::skip]
        let cases = [
            (["27.3.1", "2.1.358 (Claude Code)", "codex-cli 0.180.0", "kitchen 0.1.0 (39)"], ["27.3.1", "2.1.358", "0.180.0", "39"]),
            (["27.4-beta", "2.2.0-beta.1 (Claude Code)", "codex-cli 0.181.0-alpha.3", "kitchen 0.1.0 (40-dev)"], odd),
            (["10.20.30.40", "Update from 10.20.30.40", "codex-cli 10.20.30.40", "kitchen at 10.20.30.40"], odd),
            (["Ana Lee, 12 Elm Street 94110", "12 Elm Street 94110", "ana@example.invalid 415.555.0123", "kitchen 0.1.0 (sk-ant-1) 94110"], odd),
            ([""; 4], none),
        ];
        let shown = cases.map(|(says, _)| {
            for (tool, line) in tools.iter().zip(says) {
                fs::write(f.dir.path().join(format!("{tool}.says")), line).unwrap();
            }
            let v = facts(&f.b, &f.id, "0.1.56").versions;
            [&v.macos, &v.claude, &v.codex, &v.kitchen]
                .map(|v| crate::repair_context::version(v).to_string())
        });
        assert_eq!(shown, cases.map(|(_, want)| want.map(String::from)));
    }

    #[test]
    fn programs_that_hang_hold_a_report_up_for_seconds_and_cost_only_their_own_facts() {
        let f = Fake::on("local");
        free(&f, 41_943_040);
        stand_in(&f, "claude", "echo '2.1.358 (Claude Code)'");
        // They end with the test's folder.
        for tool in ["codex", "kitchen"] {
            stand_in(&f, tool, "while [ -e \"$0\" ]; do sleep 0.1; done");
        }
        let began = Instant::now();
        let report = crate::repair_context::report(&facts(&f.b, &f.id, "0.1.56"));
        let took = began.elapsed();
        assert!(took < Duration::from_secs(25), "{took:?}: {report}");
        let lines = "Claude: 2.1.358|Free disk bytes: 42949672960|Codex: unknown|Kitchen: unknown|State: unknown";
        for line in lines.split('|') {
            assert!(report.contains(line), "no {line} in {report}");
        }
    }

    /// Whether every changed file is one the stand-ins write, not Yoke.
    fn ours(f: &Fake, changed: &[PathBuf]) -> bool {
        changed.iter().all(|p| {
            ["says", "df", "kitchen.log", "refused"]
                .iter()
                .any(|n| *p == f.dir.path().join(n))
        })
    }

    #[test]
    fn a_press_that_works_hands_out_the_waiting_work_and_is_logged() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            free(&f, 1_048_576);
            assert!(offered(&f.b, &f.id).unwrap());
            assert_eq!(press(&f.b, &f.stop, &f.id), up(), "{host}");
            assert_eq!(
                f.calls().last().unwrap(),
                "start-delivery a1 --kitchen-id i1"
            );
            let log = crate::audit::read(f.b.store().dir(), &f.id).unwrap();
            assert_eq!(
                log.entries.iter().map(|e| e.action.as_str()).collect::<Vec<_>>(),
                ["Started this project's agents again with their conversations; Stop everything stops them"]
            );
        }
    }

    #[test]
    fn a_start_and_handing_out_its_work_are_logged_in_milliseconds() {
        let f = Fake::on("local");
        f.set("no-release");
        assert_eq!(press(&f.b, &f.stop, &f.id), up());
        f.unset("no-release");
        assert!(hand_out(&f.b, &f.stop, &f.id).unwrap());
        let log = crate::audit::read(f.b.store().dir(), &f.id).unwrap();
        let times: Vec<_> = log.entries.iter().map(|e| (&*e.kind, e.at)).collect();
        assert!(
            matches!(times[..], [("start_agents", a), ("hand_out_work", b)]
                if a > 1_700_000_000_000 && b > 1_700_000_000_000),
            "{times:?}"
        );
    }

    /// The status names the attempt until its work is handed out, once, whatever kept it from
    /// going out: a release that failed, a lost answer, a quit before it, or a Stop before it.
    #[test]
    fn work_left_waiting_by_any_start_is_handed_out_once_by_the_next_press() {
        for left_by in ["failed", "lost", "quit", "stop"] {
            let f = Fake::on(if left_by == "lost" { "box" } else { "local" });
            let project = f.b.store().get_project(&f.id).unwrap();
            let waits = || f.b.status(&project).unwrap().awaiting_release;
            match left_by {
                "failed" => {
                    f.set("no-release");
                    assert_eq!(press(&f.b, &f.stop, &f.id), up());
                    assert!(!hand_out(&f.b, &f.stop, &f.id).unwrap());
                    f.unset("no-release");
                }
                "lost" => {
                    f.set("cut");
                    let lost = press(&f.b, &f.stop, &f.id);
                    assert!(matches!(lost, Started::Unknown { .. }));
                    until("it came back", || f.has("up"));
                }
                // The start ends, and nothing after it runs.
                _ => assert_eq!(f.press(), up()),
            }
            if left_by == "stop" {
                f.stop.stop("button");
                until("Stop's pass ends", || f.stop.state().settled);
                assert!(!hand_out(&f.b, &f.stop, &f.id).unwrap());
                assert_eq!(f.asked("start-delivery"), 0);
                f.set("no-release");
                f.stop.resume(&[]).unwrap();
                f.stop.wait_for_reopens();
                f.unset("no-release");
            }
            assert_eq!(waits().as_deref(), Some("a1"), "{left_by}");
            let before = f.asked("start-delivery");
            for _ in 0..2 {
                assert!(hand_out(&f.b, &f.stop, &f.id).unwrap(), "{left_by}");
            }
            assert_eq!(f.asked("start-delivery"), before + 1, "{left_by}");
            let leads = if left_by == "stop" { 2 } else { 1 };
            assert_eq!((waits(), f.leads()), (None, leads), "{left_by}");
        }
    }

    /// Stop everything, and wait until the agents are suspended.
    fn stopped(f: &Fake) {
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        assert!(!f.has("up"));
    }

    #[test]
    fn resume_brings_the_same_agents_back_and_hands_out_their_work() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            f.set("up");
            stopped(&f);
            f.stop.resume(&[]).unwrap();
            // What waits for a Resume's reopens waits for these too.
            f.stop.wait_for_reopens();
            assert!(f.has("up"), "{host}");
            assert_eq!(
                f.calls()
                    .into_iter()
                    .filter(|c| c.starts_with("resume-only") || c.starts_with("start-delivery"))
                    .collect::<Vec<_>>(),
                [
                    "resume-only --kitchen-id i1",
                    "start-delivery a1 --kitchen-id i1"
                ],
                "{host}"
            );
            assert_eq!((f.leads(), f.asked("open")), (1, 0), "{host}");
            assert!(f.stop.state().not_reopened.is_empty(), "{host}");
            let audit = crate::audit::read(f.b.store().dir(), &f.id).unwrap();
            assert!(audit
                .entries
                .iter()
                .any(|e| e.action.contains("Brought back")));
        }
    }

    const REOPENED: &str = "open --kitchen-id i1 --resume --detach --no-wait";

    fn starts(f: &Fake) -> Vec<String> {
        let starting = ["open", "resume-only", "start-delivery"];
        let mut calls = f.calls();
        calls.retain(|c| starting.iter().any(|s| c.starts_with(s)));
        calls
    }

    #[test]
    fn resume_opens_a_kitchen_without_resume_only_again() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            f.set("old-kitchen");
            f.set("up");
            stopped(&f);
            f.stop.resume(&[]).unwrap();
            f.stop.wait_for_reopens();
            assert!(f.has("up"), "{host}");
            assert_eq!(starts(&f), [REOPENED], "{host}");
            assert!(f.stop.state().not_reopened.is_empty(), "{host}");
            let audit = crate::audit::read(f.b.store().dir(), &f.id).unwrap();
            assert!(audit
                .entries
                .iter()
                .any(|e| e.action.contains("Asked their Mac to bring")));
        }
    }

    #[test]
    fn resume_brings_agents_back_with_what_the_kitchen_yoke_installs_has() {
        let has = crate::setup::KITCHEN_OPERATIONS;
        for host in ["local", "box"] {
            let f = Fake::on(host);
            let lists = match has {
                [] => String::new(),
                has => format!(",\"operations\":{}", serde_json::json!(has)),
            };
            fs::write(f.dir.path().join("old-kitchen"), lists).unwrap();
            f.set("up");
            stopped(&f);
            assert!(!f.has("up"));
            f.stop.resume(&[]).unwrap();
            f.stop.wait_for_reopens();
            assert!(f.has("up"), "{host}");
            assert!(f.stop.state().not_reopened.is_empty(), "{host}");
            for newer in [RESUME_ONLY, START_DELIVERY] {
                assert!(has.contains(&newer) || f.asked(newer) == 0, "{newer}");
            }
        }
    }

    #[test]
    fn a_resume_an_older_kitchen_refuses_says_why_and_keeps_it_to_retry() {
        let f = Fake::on("local");
        f.set("old-kitchen");
        f.set("up");
        stopped(&f);
        f.set("open-fails");
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        let left = f.stop.state().not_reopened;
        let why = &left[0];
        assert!(why.contains("Claude is not logged in"), "{why}");
        assert!(!why.contains("Yoke") && !why.contains("zqxv"), "{why}");
        assert!(!f.has("up"));
        // A report of the failed start says how the open ended.
        let step = || format!("{:?}", facts(&f.b, &f.id, "0").steps[0].code);
        assert_eq!(step(), r#"Text("failed")"#);
        f.unset("open-fails");
        f.stop.retry_reopen().unwrap();
        until("Retry brings them back", || f.has("up"));
        f.stop.wait_for_reopens();
        assert_eq!(step(), r#"Text("ok")"#);
    }

    #[test]
    fn a_failed_open_is_told_in_kitchens_words_or_yokes_alone() {
        let told = |said: &str| match open_failed(&BridgeError::Failed(said.into())) {
            Started::Failed { problem } => problem,
            other => panic!("{other:?}"),
        };
        let general = "Its agents couldn't be started again.";
        assert_eq!(told("kitchen open on local: zqxv"), general);
        assert_eq!(
            told("kitchen open on local: zqxv\nERR_KITCHEN no such folder; run kitchen list"),
            general
        );
        assert_eq!(
            told("kitchen open on local: ERR_KITCHEN Claude is signed out\nzqxv"),
            "Claude is signed out"
        );
        assert_eq!(
            told("kitchen open on box: Starting agents requires a logged-in desktop session on the remote Mac.\n"),
            "Starting agents requires a logged-in desktop session on the remote Mac."
        );
        let slow = BridgeError::Failed("zqxv\nit may still finish".into());
        assert_eq!(
            open_failed(&slow),
            Started::Unknown {
                problem: "Starting its agents again took too long and may still finish.".into()
            }
        );
    }

    #[test]
    fn an_open_that_failed_with_the_kitchen_up_may_be_asked_again() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        f.set("old-kitchen");
        f.set("open-late");
        f.set("unready");
        let asked = || bring_back(&f.b, &f.stop, &k, Some("i1"));
        assert!(matches!(asked(), Started::Unknown { .. }));
        // One that ran before says nothing of what the open did.
        f.set("open-fails");
        assert!(matches!(asked(), Started::Failed { .. }));
        f.set("open-slow");
        assert!(matches!(asked(), Started::Unknown { .. }));
        let logged = || {
            let audit = crate::audit::read(f.b.store().dir(), &f.id).unwrap();
            let mut entries = audit.entries.into_iter();
            entries.any(|e| e.action.contains("Asked their Mac to bring"))
        };
        assert!(!logged());
        // Its lead is up, so it started whatever the open said.
        f.unset("unready");
        assert_eq!(asked(), Started::Up { attempt: None });
        assert!(logged());
    }

    #[test]
    fn a_mac_that_was_away_has_its_older_kitchen_opened_once_and_reads_as_starting() {
        let f = Fake::on("box");
        f.set("up");
        stopped(&f);
        f.set("old-kitchen");
        f.set("unready");
        f.set("offline");
        f.stop.set_reopen_waits(&[Duration::from_millis(500)]);
        f.stop.resume(&[]).unwrap();
        until("the first capability read fails", || f.has("offline-seen"));
        f.unset("offline");
        f.stop.wait_for_reopens();
        assert!(f.stop.state().not_reopened.is_empty());
        assert_eq!(starts(&f), [REOPENED]);
        let project = f.b.store().get_project(&f.id).unwrap();
        let read = || crate::kitchen_revive::status(&f.b, &f.stop, &project);
        assert!(matches!(read(), Err(crate::kitchen_revive::Down::Starting)));
        f.unset("unready");
        assert!(read().is_ok());
    }

    #[test]
    fn a_stop_while_an_older_kitchen_opens_does_not_wait_and_suspends_what_came_up() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            f.set("old-kitchen");
            f.set("up");
            stopped(&f);
            let before = f.asked("suspend");
            f.set("open-block");
            f.stop.resume(&[]).unwrap();
            until("the open is under way", || f.has("opening"));
            f.stop.stop("button");
            until("Stop settles", || f.stop.state().settled);
            assert!(!f.has("up"), "{host}: the open is still under way");
            f.unset("open-block");
            f.stop.wait_for_reopens();
            assert!(!f.has("up"), "{host}");
            assert_eq!(f.asked("suspend"), before + 1, "{host}");
            let asked = || {
                let audit = crate::audit::read(f.b.store().dir(), &f.id).unwrap();
                let entries = audit.entries.into_iter();
                entries
                    .filter(|e| e.action.contains("Asked their Mac to bring"))
                    .count()
            };
            assert_eq!(asked(), 0, "{host}");
            f.stop.resume(&[]).unwrap();
            f.stop.wait_for_reopens();
            assert!(f.has("up"), "{host}");
            assert_eq!(starts(&f), [REOPENED, REOPENED], "{host}");
            assert_eq!(asked(), 1, "{host}");
        }
    }

    #[test]
    fn a_stop_suspends_agents_an_older_kitchen_brings_up_after_its_answer() {
        for stop_first in [true, false] {
            let f = Fake::on("local");
            f.set("old-kitchen");
            f.set("up");
            stopped(&f);
            let before = f.asked("suspend");
            f.set("open-block");
            f.set("open-lags");
            f.stop.resume(&[]).unwrap();
            until("the open is under way", || f.has("opening"));
            if !stop_first {
                f.unset("open-block");
                until("the open answers", || f.has("answered"));
                // Past the first look, which finds it down.
                let looked = f.asked("ls");
                until("it is looked for", || f.asked("ls") > looked);
            }
            f.stop.stop("button");
            until("Stop settles", || f.stop.state().settled);
            if stop_first {
                f.unset("open-block");
                until("the open answers", || f.has("answered"));
            }
            f.unset("open-lags");
            f.stop.wait_for_reopens();
            assert_eq!(f.asked("suspend"), before + 1, "{stop_first}");
            assert!(!f.has("up"), "{stop_first}");
        }
    }

    #[test]
    fn a_stop_before_an_older_kitchen_is_opened_opens_nothing() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        f.set("old-kitchen");
        f.set("slow-ls");
        std::thread::scope(|s| {
            let back = s.spawn(|| bring_back(&f.b, &f.stop, &k, Some("i1")));
            until("the Mac is asked what it can do", || f.has("listing"));
            f.stop.stop("button");
            until("Stop settles", || f.stop.state().settled);
            // Resumed since: that Resume decides what comes back, not this start.
            f.stop.resume(&[]).unwrap();
            f.unset("slow-ls");
            assert_eq!(back.join().unwrap(), Started::Stopped);
        });
        assert!(starts(&f).is_empty(), "{:?}", starts(&f));
    }

    #[test]
    fn a_stop_during_a_resumes_start_does_not_wait_for_it_and_the_next_resume_brings_them_back() {
        let f = Fake::on("local");
        f.set("up");
        stopped(&f);
        f.set("block");
        f.stop.resume(&[]).unwrap();
        until("a lead starts", || f.leads() > 0);
        // The start goes on until `block` goes, and Stop is over before that.
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        assert!(f.has("lock"), "the start is still under way");
        f.unset("block");
        f.stop.wait_for_reopens();
        assert!(!f.has("up"), "it came up after Stop, and was suspended");
        assert_eq!(f.asked("start-delivery"), 0);
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(f.has("up"));
        assert_eq!(f.asked("start-delivery"), 1);
        assert!(f.stop.state().not_reopened.is_empty());
    }

    #[test]
    fn a_start_and_its_work_dont_wait_for_whoever_has_the_kitchen_turn() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        std::thread::scope(|s| {
            // As a Resume has it while it tries a Mac that is away.
            let turn = f.stop.hold_kitchen_turn();
            let start = s.spawn(|| bring_back(&f.b, &f.stop, &k, Some("i1")));
            until("the work is handed out", || f.has("releases"));
            until("the start is over", || start.is_finished());
            drop(turn);
            assert_eq!(start.join().unwrap(), up());
        });
    }

    #[test]
    fn a_resume_that_joins_a_start_the_stop_ended_starts_them_again() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        f.set("slow-ls");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("the listing begins", || f.has("listing"));
            f.stop.stop("button");
            until("Stop settles", || f.stop.state().settled);
            f.stop.resume(std::slice::from_ref(&k)).unwrap();
            until("the Resume has joined the press", || {
                let under_way = UNDER_WAY.lock().unwrap();
                let slot = under_way.as_ref().unwrap().get(&key(&f.b, &k));
                slot.map(Arc::strong_count) == Some(3)
            });
            f.unset("slow-ls");
            assert_eq!(press.join().unwrap(), Started::Stopped);
        });
        f.stop.wait_for_reopens();
        assert!(f.has("up"));
        assert_eq!((f.leads(), f.asked("start-delivery")), (1, 1));
        assert!(f.stop.state().not_reopened.is_empty());
    }

    #[test]
    fn a_resume_that_joins_a_start_kitchen_ended_for_the_stop_starts_them_again() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        f.set("up");
        stopped(&f);
        f.set("block");
        f.set("paused");
        f.stop.resume(&[]).unwrap();
        until("a lead starts", || f.leads() > 0);
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        f.stop.resume(&[]).unwrap();
        until("the second Resume has joined the start", || {
            let under_way = UNDER_WAY.lock().unwrap();
            let slot = under_way.as_ref().unwrap().get(&key(&f.b, &k));
            slot.map(Arc::strong_count) == Some(3)
        });
        f.unset("block");
        f.stop.wait_for_reopens();
        assert!(f.has("up"));
        assert_eq!((f.leads(), f.has("paused")), (2, false));
        assert!(f.stop.state().not_reopened.is_empty());
    }

    #[test]
    fn retry_brings_back_agents_whose_start_failed() {
        let f = Fake::on("local");
        f.set("up");
        stopped(&f);
        f.set("fails");
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert_eq!(f.stop.state().not_reopened.len(), 1);
        f.unset("fails");
        f.stop.retry_reopen().unwrap();
        until("Retry brings them back", || f.has("releases"));
        f.stop.wait_for_reopens();
        assert!(f.has("up"));
        assert!(f.stop.state().not_reopened.is_empty());
    }

    #[test]
    fn a_ticket_waits_for_resumes_safe_start_even_when_the_mac_drops() {
        let f = Fake::on("box");
        f.set("up");
        stopped(&f);
        f.set("block");
        f.set("cut");
        f.stop.resume(&[]).unwrap();
        until("the safe start is under way", || f.leads() == 1);
        let project = f.b.store().get_project(&f.id).unwrap();
        until("Resume has released its kitchen turn", || {
            !f.stop.is_reopening(&project.kitchen)
        });
        f.set("offline");
        std::thread::scope(|scope| {
            let wait =
                scope.spawn(|| crate::kitchen_revive::wait_until_up(&f.b, &f.stop, &project));
            std::thread::sleep(Duration::from_millis(1200));
            let sent_early = wait.is_finished();
            f.unset("offline");
            f.unset("block");
            f.stop.wait_for_reopens();
            assert!(wait.join().unwrap());
            assert!(
                !sent_early,
                "a ticket must wait while the safe start is still being followed"
            );
        });
        assert_eq!(f.asked("open"), 0);
        assert_eq!(f.asked("start-delivery"), 1);
    }

    #[test]
    fn a_checked_in_lead_at_a_prompt_or_pause_is_not_busy_and_keeps_work_held() {
        for (marker, code) in [
            ("lead-blocked", "lead_blocked"),
            ("lead-paused", "lead_paused"),
        ] {
            let f = Fake::on("local");
            f.set(marker);
            let k = f.b.store().get_project(&f.id).unwrap().kitchen;
            assert!(
                matches!(bring_back(&f.b, &f.stop, &k, Some("i1")), Started::Refused { code: actual, .. } if actual == code)
            );
            assert_eq!(f.asked("resume-only"), 1);
            assert_eq!(f.asked("start-delivery"), 0);
            assert!(crate::audit::read(f.b.store().dir(), &f.id)
                .unwrap()
                .entries
                .iter()
                .any(|e| e.kind == "resume_agents" && e.action.contains("waiting work is held")));
            assert!(
                matches!(press(&f.b, &f.stop, &f.id), Started::Refused { code: actual, .. } if actual == code)
            );
            assert!(crate::audit::read(f.b.store().dir(), &f.id)
                .unwrap()
                .entries
                .iter()
                .any(|e| e.kind == "start_agents" && e.action.contains("waiting work is held")));
            assert!(!hand_out(&f.b, &f.stop, &f.id).unwrap());
            f.unset(marker);
            assert!(hand_out(&f.b, &f.stop, &f.id).unwrap());
            assert_eq!(f.leads(), 1);
            assert_eq!(f.asked("start-delivery"), 1);
        }
    }

    #[test]
    fn handing_out_waits_for_a_plain_pause_to_clear() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            f.set("up");
            fs::write(f.dir.path().join("plain-status"), r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"paused","ready":true}],"delivery":{"awaiting_release":"a1"}}"#).unwrap();
            assert!(!hand_out(&f.b, &f.stop, &f.id).unwrap(), "{host}");
            assert_eq!(f.asked("start-delivery"), 0, "{host}");
            f.unset("plain-status");
            assert!(hand_out(&f.b, &f.stop, &f.id).unwrap(), "{host}");
            assert_eq!(f.asked("start-delivery"), 1, "{host}");
            assert_eq!(f.asked("resume-only"), 0, "{host}");
            assert_eq!(f.leads(), 0, "{host}");
        }
    }

    #[test]
    fn cancelling_one_recovery_does_not_cancel_another_that_joined_it() {
        let f = Fake::on("local");
        f.set("slow-ls");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        let cancelled = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                bring_back_within(
                    &f.b,
                    &f.stop,
                    &k,
                    Some("i1"),
                    Duration::from_secs(10),
                    &|| cancelled.load(std::sync::atomic::Ordering::SeqCst),
                )
            });
            until("the first recovery is listing", || f.has("listing"));
            let second = scope.spawn(|| press(&f.b, &f.stop, &f.id));
            until("both recoveries have joined", || {
                UNDER_WAY
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(|all| all.get(&key(&f.b, &k)))
                    .is_some_and(|slot| Arc::strong_count(slot) >= 3)
            });
            cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
            f.unset("slow-ls");
            assert!(
                matches!(first.join().unwrap(), Started::Refused { code, .. } if code == "setup_cancelled")
            );
            assert_eq!(second.join().unwrap(), up());
        });
        assert_eq!(f.leads(), 1);
        assert_eq!(f.asked("start-delivery"), 1);
    }

    #[test]
    fn bring_back_follows_a_committed_lead_until_it_is_ready_then_releases_once() {
        let f = Fake::on("local");
        f.set("unready");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        std::thread::scope(|scope| {
            let start = scope.spawn(|| {
                bring_back_within(
                    &f.b,
                    &f.stop,
                    &k,
                    Some("i1"),
                    Duration::from_secs(10),
                    &|| false,
                )
            });
            until("the first unready check", || f.has("unready-seen"));
            assert_eq!(f.asked("start-delivery"), 0);
            f.unset("unready");
            assert_eq!(start.join().unwrap(), up());
        });
        assert_eq!(f.leads(), 1);
        assert_eq!(f.asked("start-delivery"), 1);
    }

    #[test]
    fn a_started_lead_that_goes_offline_is_not_reported_as_never_asked() {
        let f = Fake::on("box");
        f.set("unready");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        std::thread::scope(|scope| {
            let recovery = scope.spawn(|| {
                bring_back_within(
                    &f.b,
                    &f.stop,
                    &k,
                    Some("i1"),
                    Duration::from_secs(5),
                    &|| false,
                )
            });
            until("the lead is seen unready", || f.has("unready-seen"));
            f.set("offline");
            assert!(matches!(recovery.join().unwrap(), Started::Unknown { .. }));
        });
        assert_eq!(f.leads(), 1);
        assert_eq!(f.asked("start-delivery"), 0);
    }

    #[test]
    fn a_success_reply_does_not_count_an_unready_lead_as_started() {
        let f = Fake::on("local");
        f.set("unready");
        assert!(matches!(f.press(), Started::Refused { code, .. } if code == "lead_not_ready"));
        assert_eq!(f.asked("start-delivery"), 0);
        f.unset("unready");
        assert_eq!(press(&f.b, &f.stop, &f.id), up());
        assert_eq!(f.leads(), 1);
        assert_eq!(f.asked("start-delivery"), 1);
    }

    #[test]
    fn an_old_process_still_exiting_is_retried_by_code_without_opening() {
        let f = Fake::on("local");
        fs::write(f.dir.path().join("says"), "still_exiting").unwrap();
        fs::write(f.dir.path().join("words"), "Words are not an instruction.").unwrap();
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        std::thread::scope(|scope| {
            let start = scope.spawn(|| bring_back(&f.b, &f.stop, &k, Some("i1")));
            until("the refusal is read", || f.has("refused"));
            f.unset("says");
            assert_eq!(start.join().unwrap(), up());
        });
        assert_eq!(f.asked("open"), 0);
        assert_eq!(f.asked("resume-only"), 2);
        assert_eq!(f.asked("start-delivery"), 1);
    }

    #[test]
    fn a_live_lead_that_is_unready_blocked_or_paused_is_not_up() {
        for (ready, alive, blocked, paused) in [
            (
                false,
                true,
                serde_json::Value::Null,
                serde_json::Value::Null,
            ),
            (
                true,
                false,
                serde_json::Value::Null,
                serde_json::Value::Null,
            ),
            (
                true,
                true,
                serde_json::json!({"reason":"sign in"}),
                serde_json::Value::Null,
            ),
            (
                true,
                true,
                serde_json::Value::Null,
                serde_json::json!("stopped"),
            ),
        ] {
            let status = serde_json::json!({"agents":[{"agent":{"name":"sous", "ready":ready, "blocked":blocked, "paused":paused},"alive":alive}]});
            let expected = if !ready || !alive {
                Progress::Starting
            } else {
                Progress::Waiting {
                    code: if !status["agents"][0]["agent"]["paused"].is_null() {
                        "lead_paused".into()
                    } else {
                        "lead_blocked".into()
                    },
                }
            };
            assert_eq!(standing(&status.to_string()), expected);
        }
    }

    #[test]
    fn only_the_older_way_back_runs_the_legacy_resume_command() {
        let bridge = include_str!("bridge.rs")
            .split("mod tests {")
            .next()
            .unwrap();
        assert_eq!(bridge.matches("\"--resume\"").count(), 1);
        for (name, source) in [
            ("setup", include_str!("setup.rs")),
            ("worker", include_str!("worker.rs")),
            ("concierge_model", include_str!("concierge_model.rs")),
            ("agents_start", include_str!("agents_start.rs")),
            ("kitchen_revive", include_str!("kitchen_revive.rs")),
            ("lead", include_str!("limit_move/lead.rs")),
        ] {
            let production = source.split("mod tests {").next().unwrap();
            assert!(
                !production.contains("\"--resume\""),
                "legacy command in {name}"
            );
            assert!(
                !production.contains("kitchen open --resume --"),
                "legacy shell command in {name}"
            );
        }
    }

    #[test]
    fn a_binding_refusal_never_runs_the_command_named_in_its_words() {
        let f = Fake::on("local");
        f.set("up");
        stopped(&f);
        fs::write(f.dir.path().join("says"), "binding_unknown").unwrap();
        fs::write(
            f.dir.path().join("words"),
            "kitchen open --resume finishes it.",
        )
        .unwrap();
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(!f.has("up"));
        assert_eq!((f.asked("open"), f.asked("start-delivery")), (0, 0));
        assert_eq!(f.stop.state().not_reopened.len(), 1);
    }

    #[test]
    fn a_resume_follows_a_start_from_elsewhere_and_hands_out_its_work() {
        let f = Fake::on("local");
        f.set("up");
        stopped(&f);
        f.set("elsewhere");
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert!(!f.has("elsewhere"));
        assert_eq!((f.leads(), f.asked("start-delivery")), (0, 1));
        assert!(f.stop.state().not_reopened.is_empty());
    }

    #[test]
    fn an_earlier_resumes_start_doesnt_hide_that_a_later_ones_failed() {
        let f = Fake::on("local");
        f.set("up");
        stopped(&f);
        f.set("slow-release");
        f.stop.resume(&[]).unwrap();
        until("its work is being handed out", || f.has("releasing"));
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        f.set("fails");
        f.stop.resume(&[]).unwrap();
        until("the second start fails", || {
            !f.stop.state().not_reopened.is_empty()
        });
        f.unset("slow-release");
        f.stop.wait_for_reopens();
        assert_eq!(f.stop.state().not_reopened.len(), 1);
    }

    #[test]
    fn a_resume_whose_answer_is_lost_follows_that_start_and_hands_out_its_work() {
        let f = Fake::on("box");
        f.set("up");
        stopped(&f);
        f.set("block");
        f.set("cut");
        f.stop.resume(&[]).unwrap();
        until("a lead starts", || f.leads() > 0);
        let asked = f.asked("status");
        until("Resume asks how that start stands", || {
            f.asked("status") > asked
        });
        // Between two of its questions too, which are `BUSY_AGAIN` apart.
        let project = f.b.store().get_project(&f.id).unwrap();
        let end = Instant::now() + BUSY_AGAIN + Duration::from_secs(1);
        while Instant::now() < end {
            let read = crate::kitchen_revive::status(&f.b, &f.stop, &project);
            assert!(
                matches!(read, Err(crate::kitchen_revive::Down::Starting)),
                "{read:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        f.unset("block");
        f.stop.wait_for_reopens();
        assert_eq!((f.leads(), f.asked("start-delivery")), (1, 1));
        assert!(f.stop.state().not_reopened.is_empty());
    }

    #[test]
    fn agents_yoke_has_no_id_for_are_handed_their_work_by_the_id_their_mac_lists() {
        let f = Fake::never_seen("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        assert_eq!(bring_back(&f.b, &f.stop, &k, None), up());
        let calls = f.calls();
        assert_eq!(calls.last().unwrap(), "start-delivery a1 --kitchen-id i1");
    }

    #[test]
    fn a_resume_kitchen_refuses_says_where_the_reason_is_and_opens_nothing() {
        let f = Fake::on("local");
        f.set("up");
        stopped(&f);
        fs::write(f.dir.path().join("says"), "not_signed_in").unwrap();
        f.stop.resume(&[]).unwrap();
        f.stop.wait_for_reopens();
        assert_eq!(
            f.stop.state().not_reopened,
            ["chef on local: its agents couldn't start (Start agents, in the project, says why)"]
        );
        assert_eq!(f.asked("open") + f.asked("start-delivery"), 0);
    }

    #[test]
    fn agents_read_as_starting_until_their_concierge_is_up() {
        use crate::kitchen_revive::{status, Down};
        let f = Fake::on("local");
        let project = f.b.store().get_project(&f.id).unwrap();
        let read = || status(&f.b, &f.stop, &project);
        f.set("slow-ls");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            // Before Kitchen is even asked to start them, and once its supervisor answers alone.
            until("the listing begins", || f.has("listing"));
            assert!(matches!(read(), Err(Down::Starting)));
            f.set("block");
            f.unset("slow-ls");
            until("a lead starts", || f.leads() > 0);
            assert!(f.b.status(&project).is_ok(), "the supervisor answers");
            assert!(matches!(read(), Err(Down::Starting)));
            f.unset("block");
            assert_eq!(press.join().unwrap(), up());
        });
        assert_eq!(read().unwrap().sous().unwrap().state, "idle");
        // With no start under way, a Concierge that is gone shows as it is.
        f.unset("up");
        fs::create_dir(f.dir.path().join("lock")).unwrap();
        assert_eq!(read().unwrap().sous().unwrap().state, "exited");
    }

    #[test]
    fn a_press_while_everything_is_stopped_asks_nothing() {
        let f = Fake::on("local");
        f.stop.stop("button");
        assert_eq!(press(&f.b, &f.stop, &f.id), Started::Stopped);
        assert_eq!(f.asked("resume-only") + f.asked("start-delivery"), 0);
    }

    #[test]
    fn a_kitchen_without_a_safe_start_is_not_offered_one() {
        let f = Fake::on("local");
        f.set("old-kitchen");
        assert!(!offered(&f.b, &f.id).unwrap());
    }

    #[test]
    fn a_disk_that_cannot_be_read_stops_nothing() {
        let f = Fake::on("local");
        fs::write(f.dir.path().join("df"), "#!/bin/sh\necho nonsense\n").unwrap();
        fs::set_permissions(f.dir.path().join("df"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(press(&f.b, &f.stop, &f.id), up());
    }

    #[test]
    fn a_lost_connection_asks_about_the_attempt_before_another_try() {
        let f = Fake::on("box");
        f.set("block");
        f.set("cut");
        assert!(matches!(f.press(), Started::Unknown { .. }));
        // Still out of reach, it isn't known yet, and nothing more is sent.
        f.set("offline");
        assert!(matches!(f.press(), Started::Unknown { .. }));
        f.unset("offline");
        assert_eq!(f.press(), Started::Busy { attempt: None });
        assert_eq!(f.asked("resume-only"), 1);
        f.unset("block");
        until("it came back", || f.has("up"));
        assert_eq!(f.press(), up());
        assert_eq!(f.asked("resume-only"), 1, "it was only asked about");
        assert_eq!(f.leads(), 1);
    }

    #[test]
    fn a_lost_attempt_that_is_over_allows_another() {
        let f = Fake::on("box");
        f.set("block");
        f.set("cut");
        f.set("fails");
        assert!(matches!(f.press(), Started::Unknown { .. }));
        f.unset("block");
        until("it rolled back", || !f.has("lock"));
        assert_eq!(progress(&f.b, &f.id), Ok(Progress::Ended));
        f.unset("fails");
        assert_eq!(f.press(), up());
        assert_eq!(f.asked("resume-only"), 2);
    }

    #[test]
    fn a_mac_that_never_answered_was_sent_nothing() {
        let f = Fake::on("box");
        f.set("offline");
        assert!(matches!(f.press(), Started::Unreachable { .. }));
        f.unset("offline");
        assert_eq!(f.press(), up());
    }

    #[test]
    fn only_the_recorded_kitchen_in_the_recorded_folder_is_started() {
        let f = Fake::on("local");
        let store = f.b.store();
        store
            .modify_project(&f.id, |p| p.folder = "/work/other".into())
            .unwrap();
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        store
            .modify_project(&f.id, |p| p.folder = "/work/chef".into())
            .unwrap();
        // Yoke saw this project run as another kitchen, which now has its name.
        let k = store.get_project(&f.id).unwrap().kitchen;
        crate::kitchen_revive::seen_running(&f.b, &k, "i9");
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        // It still knows once that kitchen is down, by its own suspend or by a failed read.
        f.b.suspend_kitchen("local", "i9").unwrap();
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        crate::kitchen_revive::seen_running(&f.b, &k, "i9");
        let project = store.get_project(&f.id).unwrap();
        assert!(crate::kitchen_revive::status(&f.b, &f.stop, &project).is_err());
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        assert_eq!(f.asked("resume-only"), 0);
        crate::kitchen_revive::seen_running(&f.b, &k, "i1");
        assert_eq!(f.press(), up());
    }

    #[test]
    fn without_a_recorded_id_a_matching_name_and_folder_start_nothing() {
        for unreadable in [false, true] {
            let f = Fake::never_seen("local");
            let store = f.b.store();
            if unreadable {
                fs::create_dir_all(store.dir()).unwrap();
                fs::write(store.dir().join("kitchen-ids.json"), "{").unwrap();
            }
            assert!(matches!(f.press(), Started::Mismatch { .. }));
            assert_eq!(f.asked("resume-only"), 0);
            // A project can name its kitchen by the id itself.
            store
                .modify_project(&f.id, |p| p.kitchen.name = "i1".into())
                .unwrap();
            assert_eq!(f.press(), up());
        }
    }

    #[test]
    fn an_id_seen_before_ids_were_kept_apart_counts() {
        for (id, starts) in [("i1", true), ("i9", false)] {
            let f = Fake::never_seen("local");
            let dir = f.b.store().dir();
            fs::create_dir_all(dir).unwrap();
            let seen = format!(
                r#"[{{"host":"local","name":"chef","id":"{id}","boot":null,"phase":"running"}}]"#
            );
            fs::write(dir.join("kitchens-seen.json"), seen).unwrap();
            assert_eq!(f.press() == up(), starts, "{id}");
        }
    }

    #[test]
    fn a_late_stop_suspends_the_kitchen_that_was_started_not_its_namesake() {
        let f = Fake::on("box");
        f.set("block");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("a lead starts", || f.leads() > 0);
            f.set("offline");
            f.stop.stop("button");
            until("Stop's pass ends", || f.stop.state().settled);
            f.unset("offline");
            f.set("namesake");
            f.unset("block");
            assert_eq!(press.join().unwrap(), Started::Stopped);
        });
        assert!(!f.has("up"));
        let suspends = fs::read_to_string(f.dir.path().join("suspends")).unwrap();
        assert!(!suspends.contains("i2"), "{suspends}");
    }

    #[test]
    fn a_name_two_kitchens_share_goes_by_the_recorded_id() {
        let f = Fake::on("local");
        let project = f.b.store().get_project(&f.id).unwrap();
        let kitchen = |id: &str, cwd: &str| KitchenInfo {
            id: id.into(),
            name: "chef".into(),
            cwd: Some(cwd.into()),
            running: false,
        };
        let (here, there) = (kitchen("i1", "/work/chef"), kitchen("i2", "/work/other"));
        let chosen = choose(vec![there.clone(), here.clone()], &project, Some("i1"));
        assert_eq!(chosen.unwrap().id, "i1");
        assert!(choose(vec![here.clone()], &project, None).is_err());
        assert!(choose(vec![here], &project, Some("i2")).is_err());
        assert!(choose(vec![there], &project, Some("i2")).is_err());
    }

    #[test]
    fn a_press_never_opens_a_kitchen_without_resume_only_another_way() {
        let f = Fake::on("local");
        f.set("old-kitchen");
        assert_eq!(f.press(), Started::Unsupported);
        assert_eq!(f.asked("resume-only") + f.asked("open"), 0);
    }

    #[test]
    fn a_stop_pressed_during_the_start_ends_with_those_agents_suspended() {
        let f = Fake::on("local");
        f.set("block");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("a lead starts", || f.leads() > 0);
            f.stop.stop("button");
            until("Stop's pass ends", || f.stop.state().settled);
            f.unset("block");
            assert_eq!(press.join().unwrap(), Started::Stopped);
        });
        assert_eq!(f.asked("suspend"), 2, "by Stop's pass, and once it came up");
        assert!(!f.has("up"));
        assert_eq!(f.press(), Started::Stopped);
        assert_eq!(f.leads(), 1);
    }

    #[test]
    fn a_stop_pressed_during_the_checks_starts_nothing_even_once_resumed() {
        for resumed in [false, true] {
            let f = Fake::on("local");
            f.set("slow-ls");
            std::thread::scope(|s| {
                let press = s.spawn(|| f.press());
                until("the listing begins", || f.has("listing"));
                f.stop.stop("button");
                until("Stop settles", || f.stop.state().settled);
                if resumed {
                    f.stop.resume(&[]).unwrap();
                }
                f.unset("slow-ls");
                assert_eq!(press.join().unwrap(), Started::Stopped);
            });
            assert_eq!(f.asked("resume-only"), 0);
        }
    }

    #[test]
    fn a_start_whose_answer_was_lost_is_suspended_after_a_stop_too() {
        let f = Fake::on("box");
        f.set("block");
        f.set("cut");
        f.set("cut-late");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("a lead starts", || f.leads() > 0);
            f.stop.stop("button");
            until("Stop's pass ends", || f.stop.state().settled);
            f.unset("block");
            until("it came up", || f.has("up"));
            f.set("offline");
            f.unset("cut-late");
            assert!(matches!(press.join().unwrap(), Started::Failed { .. }));
        });
        // Its Mac couldn't be asked, so Stop doesn't call it stopped, and Retry asks again.
        let left = || f.stop.state().kitchens[0].result;
        assert_eq!(left(), Outcome::Unreachable);
        f.unset("offline");
        f.stop.stop("button");
        until("Retry's pass ends", || f.stop.state().settled);
        assert_eq!(left(), Outcome::Suspended);
        assert!(
            f.stop.state().kitchens[0].reopens(),
            "Resume brings it back"
        );
        assert!(!f.has("up"));
    }

    #[test]
    fn resume_brings_back_agents_that_came_up_after_stop_found_them_down() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        assert_eq!(f.stop.suspend_started(&k, "i1"), None, "nothing is stopped");
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        assert!(!f.stop.state().kitchens[0].reopens(), "it was down");
        f.set("up");
        assert_eq!(f.stop.suspend_started(&k, "i1"), Some(Outcome::Suspended));
        assert!(!f.has("up"));
        assert!(f.stop.state().kitchens[0].reopens());
    }

    #[test]
    fn an_older_supervisor_is_not_called_a_newer_version() {
        for (text, code) in [
            ("A newer kitchen saved this one: its state.json uses format 17, and this build reads up to 16.", "version_unsupported"),
            ("UNSUPPORTED: this kitchen's supervisor (pid 7) runs an older build, kitchen 0.1.0 (39)", SUPERVISOR_OLDER),
            ("UNSUPPORTED: this kitchen doesn't know the request op \"resume-only\".", SUPERVISOR_OLDER),
        ] {
            let answer = serde_json::json!({"code": "version_unsupported", "text": text});
            let (code, text) = (code.into(), text.into());
            assert_eq!(read_answer(&answer.to_string()), Started::Refused { code, text });
        }
    }

    #[test]
    fn kitchens_answer_is_read_by_its_code() {
        let read = |code: &str| {
            read_answer(&format!(
                r#"{{"code":"{code}","text":"Why.","attempt":"a1"}}"#
            ))
        };
        let attempt = || Some("a1".to_string());
        assert_eq!(read("resumed"), up());
        assert_eq!(read("already_running"), up());
        assert_eq!(read("starting"), Started::Busy { attempt: attempt() });
        assert_eq!(read("busy"), Started::Busy { attempt: attempt() });
        assert_eq!(
            read("not_signed_in"),
            Started::Refused {
                code: "not_signed_in".into(),
                text: "Why.".into()
            }
        );
        assert!(matches!(read_answer("not json"), Started::Unknown { .. }));
    }
}
